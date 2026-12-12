// Stage 2 Three-tier Pet Markdown Memory & Two-stage Compaction service:
// - L1 Hot (`MEMORY.md`, <= 4096 bytes), L2 Warm (`memory/<topic>.md`, <= 16384 bytes), L3 Cold (`memory/.archive/YYYY-MM.md`)
// - Secret scanner + Jaccard >= 0.72 supersede + realpath symlink containment
// - Stage 1 deterministic sweep (expired ephemeral + >90d zero-hit normal)
// - Stage 2 Worker-assisted semantic compaction (`scratch/compact-<id>/`) with fileDiffs + rollback snapshots
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommandOf, PetCompactionProposal, PetInstanceConfig, PetMemoryEntry, PetTurn } from "@ramulus/core";
import {
  formatMemoryEntryLine,
  memorySimilarity,
  memoryTitleFromContent,
  normalizeMemoryFilePath,
  normalizeMemoryPath,
  PET_HOT_MEMORY_MAX_BYTES,
  PET_WARM_MEMORY_MAX_BYTES,
  parseMemoryMarkdown,
  renderMemoryMarkdown,
  runDeterministicMemorySweep,
  scanMemorySecrets,
  upsertMemoryEntry,
  utf8ByteLength,
} from "@ramulus/pet";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { PetDispatcher } from "./dispatcher.ts";
import type { PetRegistryService } from "./registry.ts";
import {
  assertPetPathContained,
  atomicWriteText,
  type PetWorkspaceSyncService,
  petCompactionSnapshotDir,
} from "./workspace-sync.ts";

interface SnapshotFileManifestEntry {
  filePath: string;
  existed: boolean;
  backupRelPath: string;
}

interface SnapshotManifest {
  snapshotId: string;
  proposalId: string;
  petId: string;
  createdAt: number;
  files: SnapshotFileManifestEntry[];
}

function isoDateFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function renderArchiveMonth(existingText: string, addedEntries: readonly PetMemoryEntry[], month: string): string {
  const existingEntries = existingText
    ? parseMemoryMarkdown(`memory/.archive/${month}.md`, existingText, "archive")
    : [];
  const byId = new Map(existingEntries.map((e) => [e.id, e]));
  for (const entry of addedEntries) {
    byId.set(entry.id, { ...entry, tier: "archive", filePath: `memory/.archive/${month}.md` });
  }
  return renderMemoryMarkdown([...byId.values()], `Memory Archive (${month})`);
}

function mergeTwoEntries(a: PetMemoryEntry, b: PetMemoryEntry, today: string): PetMemoryEntry {
  const rank: Record<PetMemoryEntry["importance"], number> = {
    critical: 3,
    high: 2,
    normal: 1,
    ephemeral: 0,
  };
  const primary = rank[a.importance] >= rank[b.importance] && a.hits >= b.hits ? a : b;
  const secondary = primary === a ? b : a;
  const createdDate = a.createdDate <= b.createdDate ? a.createdDate : b.createdDate;
  const usedDate = a.usedDate >= b.usedDate ? a.usedDate : b.usedDate;
  return {
    ...primary,
    createdDate,
    usedDate: usedDate || today,
    hits: a.hits + b.hits,
    pinned: a.pinned || b.pinned,
    text: primary.text.length >= secondary.text.length ? primary.text : secondary.text,
  };
}

export class PetMemoryService {
  private readonly repo: CommandStore;
  private readonly registry: PetRegistryService;
  private readonly sync: PetWorkspaceSyncService;
  private readonly dispatcher: PetDispatcher;
  private readonly dataDir: string;
  private readonly now: () => number;

  constructor(options: {
    repo: CommandStore;
    registry: PetRegistryService;
    sync: PetWorkspaceSyncService;
    dispatcher: PetDispatcher;
    dataDir: string;
    now?: () => number;
  }) {
    this.repo = options.repo;
    this.registry = options.registry;
    this.sync = options.sync;
    this.dispatcher = options.dispatcher;
    this.dataDir = options.dataDir;
    this.now = options.now ?? Date.now;
  }

  private refreshWorkspaceRevision(pet: PetInstanceConfig): PetInstanceConfig {
    const defaults = this.registry.getDefaults();
    const synced = this.sync.syncWorkspace(pet, defaults);
    if (synced.workspaceRevision !== pet.workspaceRevision) {
      const updated: PetInstanceConfig = {
        ...pet,
        workspaceRevision: synced.workspaceRevision,
        updatedAt: this.now(),
      };
      this.repo.write(() => this.repo.savePet(updated));
      this.sync.writeManifest(updated);
      return updated;
    }
    return pet;
  }

  private readAllMemoryFiles(
    petDir: string,
    onlyTier?: PetMemoryEntry["tier"],
  ): Array<{
    filePath: string;
    tier: PetMemoryEntry["tier"];
    rawText: string;
    entries: PetMemoryEntry[];
  }> {
    const results: Array<{
      filePath: string;
      tier: PetMemoryEntry["tier"];
      rawText: string;
      entries: PetMemoryEntry[];
    }> = [];

    // 1. L1 Hot: MEMORY.md
    if (!onlyTier || onlyTier === "hot") {
      try {
        const memCheck = assertPetPathContained(petDir, "MEMORY.md", { allowMissing: true });
        if (existsSync(memCheck.absPath) && statSync(memCheck.absPath).isFile()) {
          const rawText = readFileSync(memCheck.absPath, "utf8");
          results.push({
            filePath: "MEMORY.md",
            tier: "hot",
            rawText,
            entries: parseMemoryMarkdown("MEMORY.md", rawText, "hot"),
          });
        }
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    }

    // 2. L2 Warm: memory/*.md
    if (!onlyTier || onlyTier === "warm") {
      try {
        const warmDirCheck = assertPetPathContained(petDir, "memory", { allowMissing: true });
        if (existsSync(warmDirCheck.absPath) && statSync(warmDirCheck.absPath).isDirectory()) {
          const names = readdirSync(warmDirCheck.absPath)
            .filter((n) => !n.startsWith(".") && n.endsWith(".md"))
            .sort();
          for (const name of names) {
            const rel = `memory/${name}`;
            const fCheck = assertPetPathContained(petDir, rel, { allowMissing: true });
            if (existsSync(fCheck.absPath) && statSync(fCheck.absPath).isFile()) {
              const rawText = readFileSync(fCheck.absPath, "utf8");
              results.push({
                filePath: rel,
                tier: "warm",
                rawText,
                entries: parseMemoryMarkdown(rel, rawText, "warm"),
              });
            }
          }
        }
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    }

    // 3. L3 Cold: memory/.archive/*.md (skip cold archive disk I/O unless querying archive or all tiers)
    if (!onlyTier || onlyTier === "archive") {
      try {
        const archDirCheck = assertPetPathContained(petDir, "memory/.archive", { allowMissing: true });
        if (existsSync(archDirCheck.absPath) && statSync(archDirCheck.absPath).isDirectory()) {
          const names = readdirSync(archDirCheck.absPath)
            .filter((n) => n.endsWith(".md"))
            .sort();
          for (const name of names) {
            const rel = `memory/.archive/${name}`;
            const fCheck = assertPetPathContained(petDir, rel, { allowMissing: true });
            if (existsSync(fCheck.absPath) && statSync(fCheck.absPath).isFile()) {
              const rawText = readFileSync(fCheck.absPath, "utf8");
              results.push({
                filePath: rel,
                tier: "archive",
                rawText,
                entries: parseMemoryMarkdown(rel, rawText, "archive"),
              });
            }
          }
        }
      } catch (err) {
        if (err instanceof CommandError && err.code === "invalid_path") throw err;
      }
    }

    return results;
  }

  list(petId: string, query: { q?: string; tier?: string } = {}): PetMemoryEntry[] {
    const pet = this.registry.checkAvailability(petId, { throwIfUnavailable: true });
    const onlyTier = query.tier === "hot" || query.tier === "warm" || query.tier === "archive" ? query.tier : undefined;
    const files = this.readAllMemoryFiles(pet.workspacePath, onlyTier);
    let entries = files.flatMap((f) => f.entries);
    const q = query.q?.trim().toLowerCase();
    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean);
      entries = entries.filter((e) => {
        const hay = `${e.id} ${e.topic} ${e.text} ${e.filePath}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
    }
    const tierOrder: Record<PetMemoryEntry["tier"], number> = { hot: 0, warm: 1, archive: 2 };
    return entries.sort((a, b) => {
      const td = tierOrder[a.tier] - tierOrder[b.tier];
      if (td !== 0) return td;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.usedDate !== b.usedDate) return b.usedDate.localeCompare(a.usedDate);
      return b.hits - a.hits;
    });
  }

  upsert(cmd: CommandOf<"pet.memory.upsert">): Record<string, string> {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    if (pet.status === "archived") {
      throw new CommandError("archived", "Pet is archived");
    }

    const scan = scanMemorySecrets(cmd.text);
    if (!scan.ok) {
      throw new CommandError("secret_rejected", scan.reason);
    }

    if (cmd.tier === "archive") {
      throw new CommandError("invalid", "Cannot upsert directly into archive tier");
    }

    const targetRelPath = cmd.tier === "hot" ? "MEMORY.md" : normalizeMemoryPath(cmd.topic);
    if (!targetRelPath) {
      throw new CommandError("invalid_path", `Invalid memory topic: ${cmd.topic}`);
    }
    const normalizedPath = normalizeMemoryFilePath(targetRelPath);
    if (!normalizedPath) {
      throw new CommandError("invalid_path", `Invalid memory file path: ${targetRelPath}`);
    }

    const targetCheck = assertPetPathContained(pet.workspacePath, normalizedPath, { allowMissing: true });
    const existingRaw = existsSync(targetCheck.absPath) ? readFileSync(targetCheck.absPath, "utf8") : "";
    const existingEntries = existingRaw ? parseMemoryMarkdown(normalizedPath, existingRaw, cmd.tier) : [];

    // If superseding an entry located in another file, remove it from that file when committed
    let crossFileRemoval: { absPath: string; relPath: string; remaining: PetMemoryEntry[]; heading: string } | null =
      null;
    let supersedesFromOther: PetMemoryEntry | null = null;
    if (cmd.supersedes && !existingEntries.some((e) => e.id === cmd.supersedes)) {
      for (const file of this.readAllMemoryFiles(pet.workspacePath)) {
        if (file.filePath === normalizedPath) continue;
        const found = file.entries.find((e) => e.id === cmd.supersedes);
        if (found) {
          supersedesFromOther = found;
          const otherCheck = assertPetPathContained(pet.workspacePath, file.filePath);
          crossFileRemoval = {
            absPath: otherCheck.absPath,
            relPath: file.filePath,
            remaining: file.entries.filter((e) => e.id !== cmd.supersedes),
            heading: memoryTitleFromContent(file.filePath, file.rawText),
          };
          break;
        }
      }
    }

    const today = isoDateFromMs(this.now());
    const newIdValue = `mem_${newId("m").replace(/^m_/, "")}`.slice(0, 32);
    const seedEntries = supersedesFromOther ? [...existingEntries, supersedesFromOther] : existingEntries;
    const newEntry: PetMemoryEntry = {
      id: newIdValue,
      tier: cmd.tier,
      filePath: normalizedPath,
      topic: cmd.topic.trim(),
      text: cmd.text.trim(),
      importance: cmd.importance,
      confidence: cmd.confidence,
      createdDate: today,
      usedDate: today,
      hits: 1,
      ...(cmd.expiresDate !== undefined ? { expiresDate: cmd.expiresDate } : {}),
      pinned: cmd.pinned ?? false,
    };

    const res = upsertMemoryEntry({
      existing: seedEntries,
      newEntry,
      ...(cmd.supersedes !== undefined ? { supersedes: cmd.supersedes } : {}),
      today,
      hotMaxBytes: PET_HOT_MEMORY_MAX_BYTES,
    });
    if (!res.ok) {
      throw new CommandError(res.code, res.reason);
    }

    const heading =
      cmd.tier === "hot"
        ? "Memory"
        : existingRaw
          ? memoryTitleFromContent(normalizedPath, existingRaw)
          : cmd.topic.trim();
    const rendered = renderMemoryMarkdown(res.entries, heading);

    if (cmd.tier === "warm" && utf8ByteLength(rendered) > PET_WARM_MEMORY_MAX_BYTES) {
      throw new CommandError(
        "warm_budget_exceeded",
        `Warm memory file ${normalizedPath} exceeds ${PET_WARM_MEMORY_MAX_BYTES} bytes (${utf8ByteLength(rendered)} bytes).`,
      );
    }

    atomicWriteText(targetCheck.absPath, rendered);
    if (crossFileRemoval) {
      atomicWriteText(
        crossFileRemoval.absPath,
        renderMemoryMarkdown(crossFileRemoval.remaining, crossFileRemoval.heading),
      );
    }

    this.refreshWorkspaceRevision(pet);

    return {
      memoryId: res.upserted.id,
      tier: res.upserted.tier,
      filePath: normalizedPath,
      ...(res.supersededId ? { supersededId: res.supersededId } : {}),
    };
  }

  pin(cmd: CommandOf<"pet.memory.pin">): { memoryId: string; pinned: string; filePath: string } {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const files = this.readAllMemoryFiles(pet.workspacePath);
    for (const file of files) {
      const idx = file.entries.findIndex((e) => e.id === cmd.memoryId);
      if (idx === -1) continue;
      const updated = file.entries.map((e, i) => (i === idx ? { ...e, pinned: cmd.pinned } : e));
      const check = assertPetPathContained(pet.workspacePath, file.filePath);
      const heading = memoryTitleFromContent(file.filePath, file.rawText);
      atomicWriteText(check.absPath, renderMemoryMarkdown(updated, heading));
      this.refreshWorkspaceRevision(pet);
      return { memoryId: cmd.memoryId, pinned: String(cmd.pinned), filePath: file.filePath };
    }
    throw new CommandError("not_found", `Memory entry not found: ${cmd.memoryId}`);
  }

  forget(cmd: CommandOf<"pet.memory.forget">): { memoryId: string; filePath: string; forgotten: string } {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const files = this.readAllMemoryFiles(pet.workspacePath);
    for (const file of files) {
      const idx = file.entries.findIndex((e) => e.id === cmd.memoryId);
      if (idx === -1) continue;
      const remaining = file.entries.filter((e) => e.id !== cmd.memoryId);
      const check = assertPetPathContained(pet.workspacePath, file.filePath);
      const heading = memoryTitleFromContent(file.filePath, file.rawText);
      atomicWriteText(check.absPath, renderMemoryMarkdown(remaining, heading));
      this.refreshWorkspaceRevision(pet);
      return { memoryId: cmd.memoryId, filePath: file.filePath, forgotten: "true" };
    }
    throw new CommandError("not_found", `Memory entry not found: ${cmd.memoryId}`);
  }

  // ── Two-Stage Compaction (Deterministic Sweep + Worker Semantic Proposal + Rollback) ──

  private buildCompactionProposal(pet: PetInstanceConfig, proposalId: string, today: string): PetCompactionProposal {
    const files = this.readAllMemoryFiles(pet.workspacePath);
    const activeFiles = files.filter((f) => f.tier === "hot" || f.tier === "warm");
    const allActiveEntries = activeFiles.flatMap((f) => f.entries);

    // Stage 1: Deterministic sweep
    const sweep = runDeterministicMemorySweep(allActiveEntries, today);
    const archivedIds = new Set(sweep.archived.map((e) => e.id));

    // Stage 2: Similarity merging & conflict detection per topic
    const keptByFile = new Map<string, PetMemoryEntry[]>();
    for (const f of activeFiles) {
      keptByFile.set(f.filePath, []);
    }
    for (const entry of sweep.kept) {
      const arr = keptByFile.get(entry.filePath) ?? [];
      arr.push(entry);
      keptByFile.set(entry.filePath, arr);
    }

    let mergedCount = 0;
    const conflicts: PetCompactionProposal["conflicts"] = [];
    const seenPairs = new Set<string>();

    for (const [filePath, list] of keptByFile.entries()) {
      const nextList: PetMemoryEntry[] = [];
      for (const candidate of list) {
        let merged = false;
        for (let i = 0; i < nextList.length; i++) {
          const existing = nextList[i];
          if (!existing) continue;
          if (existing.topic.toLowerCase() !== candidate.topic.toLowerCase()) continue;
          const sim = memorySimilarity(existing.text, candidate.text);
          if (sim >= 0.72) {
            nextList[i] = mergeTwoEntries(existing, candidate, today);
            mergedCount += 1;
            merged = true;
            break;
          }
          if (sim >= 0.45) {
            const pairKey = [existing.id, candidate.id].sort().join("\0");
            if (!seenPairs.has(pairKey)) {
              seenPairs.add(pairKey);
              conflicts.push({
                conflictId: newId("cnf"),
                existing,
                incoming: candidate,
                reason: `Similar ${candidate.topic} entries (${Math.round(sim * 100)}% overlap) may be redundant or contradictory`,
              });
            }
          }
        }
        if (!merged) nextList.push(candidate);
      }
      keptByFile.set(filePath, nextList);
    }

    // Hot L1 overflow demotion (if MEMORY.md > 3584 bytes, demote oldest unpinned normal/ephemeral entries to warm)
    const hotList = keptByFile.get("MEMORY.md") ?? [];
    while (utf8ByteLength(renderMemoryMarkdown(hotList, "Memory")) > Math.floor(PET_HOT_MEMORY_MAX_BYTES * 0.875)) {
      const demoteIdx = hotList.findIndex(
        (e) => !e.pinned && (e.importance === "normal" || e.importance === "ephemeral"),
      );
      if (demoteIdx === -1) break;
      const [demoted] = hotList.splice(demoteIdx, 1);
      if (!demoted) break;
      const warmPath = normalizeMemoryPath(demoted.topic) ?? "memory/general.md";
      const warmList = keptByFile.get(warmPath) ?? [];
      warmList.push({ ...demoted, tier: "warm", filePath: warmPath });
      keptByFile.set(warmPath, warmList);
    }
    keptByFile.set("MEMORY.md", hotList);

    const fileDiffs: PetCompactionProposal["fileDiffs"] = [];
    const oldByPath = new Map(files.map((f) => [f.filePath, f]));

    for (const [filePath, nextEntries] of keptByFile.entries()) {
      const oldFile = oldByPath.get(filePath);
      const oldText = oldFile?.rawText ?? "";
      const heading = oldFile
        ? memoryTitleFromContent(filePath, oldText)
        : filePath === "MEMORY.md"
          ? "Memory"
          : (nextEntries[0]?.topic ?? "Memory");
      const newText = renderMemoryMarkdown(nextEntries, heading);
      if (oldText !== newText) {
        fileDiffs.push({ filePath, oldText, newText });
      }
    }

    if (sweep.archived.length > 0) {
      const month = /^\d{4}-\d{2}/.exec(today)?.[0] ?? "1970-01";
      const oldArchive = oldByPath.get(sweep.archiveRelPath);
      const oldText = oldArchive?.rawText ?? "";
      const newText = renderArchiveMonth(oldText, sweep.archived, month);
      if (oldText !== newText) {
        fileDiffs.push({ filePath: sweep.archiveRelPath, oldText, newText });
      }
    }

    return {
      proposalId,
      petId: pet.petId,
      createdAt: this.now(),
      status: "pending",
      snapshotId: null,
      deterministicArchivedIds: [...archivedIds],
      mergedCount,
      conflicts,
      fileDiffs,
    };
  }

  listCompactions(petId: string): PetCompactionProposal[] {
    this.registry.requirePet(petId);
    return this.repo.petCompactions(petId);
  }

  compactRun(cmd: CommandOf<"pet.memory.compact.run">): Record<string, string> {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const proposalId = newId("cmp");
    const today = isoDateFromMs(this.now());
    const proposal = this.buildCompactionProposal(pet, proposalId, today);

    this.repo.write(() => {
      this.repo.savePetCompaction(proposal);
    });

    let workerId: string | null = null;
    if (!cmd.dryRun) {
      const scratchRelDir = `scratch/compact-${proposalId}/`;
      const scratchCheck = assertPetPathContained(pet.workspacePath, scratchRelDir.replace(/\/+$/, ""), {
        allowMissing: true,
      });
      mkdirSync(scratchCheck.absPath, { recursive: true });
      atomicWriteText(
        join(scratchCheck.absPath, "input.json"),
        `${JSON.stringify({ proposalId, deterministicArchivedIds: proposal.deterministicArchivedIds, conflicts: proposal.conflicts }, null, 2)}\n`,
      );

      try {
        const worker = this.dispatcher.startWorker(
          {
            type: "pet.worker.start",
            commandId: `compact-${proposalId}`,
            petId: pet.petId,
            title: `Memory compaction (${proposalId})`,
            brief: [
              `Review Pet memory compaction proposal ${proposalId} in ${scratchRelDir}input.json.`,
              `Optionally write semantic merge refinements to ${scratchRelDir}proposal.json (JSON with optional fileDiffs/mergedCount/conflicts) and call \`ramulus pet worker report\`.`,
            ].join(" "),
          },
          {
            scratchRelDir,
            grantCap: "readonly_triage",
            priority: "P4",
            onTurnDone: (status) => {
              this.applyWorkerCompactionOutput(pet.petId, proposalId, scratchCheck.absPath, status);
            },
          },
        );
        workerId = worker.workerId;
      } catch {
        // If worker slots are full or executor unavailable, deterministic+similarity proposal remains valid
      }
    }

    return {
      proposalId,
      status: proposal.status,
      archivedCount: String(proposal.deterministicArchivedIds.length),
      mergedCount: String(proposal.mergedCount),
      conflictCount: String(proposal.conflicts.length),
      diffCount: String(proposal.fileDiffs.length),
      dryRun: String(cmd.dryRun),
      ...(workerId ? { workerId } : {}),
    };
  }

  private applyWorkerCompactionOutput(
    petId: string,
    proposalId: string,
    scratchAbsDir: string,
    _status: PetTurn["status"],
  ): void {
    const existing = this.repo.petCompaction(proposalId);
    if (!existing || existing.petId !== petId || existing.status !== "pending") return;
    const proposalJsonPath = join(scratchAbsDir, "proposal.json");
    if (!existsSync(proposalJsonPath)) return;
    try {
      const raw = JSON.parse(readFileSync(proposalJsonPath, "utf8")) as {
        mergedCount?: number;
        fileDiffs?: Array<{ filePath: string; oldText: string; newText: string }>;
      };
      const validDiffs: PetCompactionProposal["fileDiffs"] = [];
      for (const d of raw.fileDiffs ?? []) {
        const norm = normalizeMemoryFilePath(d.filePath);
        if (!norm) continue;
        if (!scanMemorySecrets(d.newText).ok) continue;
        validDiffs.push({ filePath: norm, oldText: d.oldText, newText: d.newText });
      }
      if (validDiffs.length === 0 && typeof raw.mergedCount !== "number") return;
      const updated: PetCompactionProposal = {
        ...existing,
        ...(typeof raw.mergedCount === "number" ? { mergedCount: raw.mergedCount } : {}),
        ...(validDiffs.length > 0 ? { fileDiffs: validDiffs } : {}),
      };
      this.repo.write(() => this.repo.savePetCompaction(updated));
    } catch {
      // ignore malformed worker proposal output
    }
  }

  compactApply(cmd: CommandOf<"pet.memory.compact.apply">): Record<string, string> {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const proposal = this.repo.petCompaction(cmd.proposalId);
    if (!proposal || proposal.petId !== pet.petId) {
      throw new CommandError("not_found", `Compaction proposal not found: ${cmd.proposalId}`);
    }
    if (proposal.status !== "pending") {
      throw new CommandError("invalid_state", `Compaction proposal is already ${proposal.status}`);
    }

    // Apply conflict resolutions onto fileDiffs if provided
    const diffs = [...proposal.fileDiffs];
    if (cmd.conflictResolutions && proposal.conflicts.length > 0) {
      const filesByPath = new Map<string, string>();
      for (const d of diffs) filesByPath.set(d.filePath, d.newText);
      for (const conflict of proposal.conflicts) {
        const resolution = cmd.conflictResolutions[conflict.conflictId];
        if (!resolution || resolution === "keep_both") continue;
        const removeTarget = resolution === "keep_existing" ? conflict.incoming : conflict.existing;
        const curText = filesByPath.get(removeTarget.filePath);
        const targetCheck = assertPetPathContained(pet.workspacePath, removeTarget.filePath, { allowMissing: true });
        const baseText = curText ?? (existsSync(targetCheck.absPath) ? readFileSync(targetCheck.absPath, "utf8") : "");
        const lineToRemove = formatMemoryEntryLine(removeTarget);
        const filteredLines = baseText
          .split("\n")
          .filter((l) => !l.includes(`id: ${removeTarget.id} `) && l.trim() !== lineToRemove.trim());
        const nextText = `${filteredLines
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trimEnd()}\n`;
        filesByPath.set(removeTarget.filePath, nextText);
        const oldText =
          diffs.find((d) => d.filePath === removeTarget.filePath)?.oldText ??
          (existsSync(targetCheck.absPath) ? readFileSync(targetCheck.absPath, "utf8") : "");
        const idx = diffs.findIndex((d) => d.filePath === removeTarget.filePath);
        if (idx >= 0) diffs[idx] = { filePath: removeTarget.filePath, oldText, newText: nextText };
        else diffs.push({ filePath: removeTarget.filePath, oldText, newText: nextText });
      }
    }

    // Verify secrets & path containment before touching disk
    const validatedDiffs: Array<{ diff: (typeof diffs)[number]; norm: string }> = [];
    for (const diff of diffs) {
      const norm = normalizeMemoryFilePath(diff.filePath);
      if (!norm) throw new CommandError("invalid_path", `Invalid memory path in proposal: ${diff.filePath}`);
      assertPetPathContained(pet.workspacePath, norm, { allowMissing: true });
      const scan = scanMemorySecrets(diff.newText);
      if (!scan.ok) throw new CommandError("secret_rejected", scan.reason);
      validatedDiffs.push({ diff, norm });
    }

    // Capture rollback snapshot in state/pets/<petId>/compaction-snapshots/<snapshotId>/
    const snapshotId = newId("snap");
    const snapDir = petCompactionSnapshotDir(this.dataDir, pet.petId, snapshotId);
    mkdirSync(snapDir, { recursive: true, mode: 0o700 });

    const manifestFiles: SnapshotFileManifestEntry[] = [];
    for (const [i, { norm }] of validatedDiffs.entries()) {
      const targetCheck = assertPetPathContained(pet.workspacePath, norm, { allowMissing: true });
      const existed = existsSync(targetCheck.absPath) && statSync(targetCheck.absPath).isFile();
      const backupRelPath = `file-${i}.bak`;
      if (existed) {
        const currentContent = readFileSync(targetCheck.absPath, "utf8");
        atomicWriteText(join(snapDir, backupRelPath), currentContent, 0o600);
      }
      manifestFiles.push({ filePath: norm, existed, backupRelPath });
    }
    const manifest: SnapshotManifest = {
      snapshotId,
      proposalId: proposal.proposalId,
      petId: pet.petId,
      createdAt: this.now(),
      files: manifestFiles,
    };
    atomicWriteText(join(snapDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

    // Apply file diffs atomically
    for (const { diff, norm } of validatedDiffs) {
      const targetCheck = assertPetPathContained(pet.workspacePath, norm, { allowMissing: true });
      mkdirSync(dirname(targetCheck.absPath), { recursive: true });
      atomicWriteText(targetCheck.absPath, diff.newText);
    }

    const appliedProposal: PetCompactionProposal = {
      ...proposal,
      status: "applied",
      snapshotId,
      fileDiffs: diffs,
    };
    this.repo.write(() => this.repo.savePetCompaction(appliedProposal));
    this.refreshWorkspaceRevision(pet);

    // Clean up compaction scratch directory if present
    try {
      const scratchDir = assertPetPathContained(pet.workspacePath, `scratch/compact-${proposal.proposalId}`, {
        allowMissing: true,
      });
      if (existsSync(scratchDir.absPath)) {
        rmSync(scratchDir.absPath, { recursive: true, force: true });
      }
    } catch {
      // ignore scratch cleanup failure
    }

    return {
      proposalId: proposal.proposalId,
      snapshotId,
      status: "applied",
    };
  }

  compactRollback(cmd: CommandOf<"pet.memory.compact.rollback">): Record<string, string> {
    const pet = this.registry.checkAvailability(cmd.petId, { throwIfUnavailable: true });
    const proposal = this.repo.petCompaction(cmd.proposalId);
    if (!proposal || proposal.petId !== pet.petId) {
      throw new CommandError("not_found", `Compaction proposal not found: ${cmd.proposalId}`);
    }
    if (proposal.status !== "applied" || !proposal.snapshotId) {
      throw new CommandError("invalid_state", "Only an applied compaction proposal with a snapshot can be rolled back");
    }

    const snapDir = petCompactionSnapshotDir(this.dataDir, pet.petId, proposal.snapshotId);
    const manifestPath = join(snapDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new CommandError("not_found", `Compaction rollback snapshot missing: ${proposal.snapshotId}`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as SnapshotManifest;
    for (const item of manifest.files) {
      const targetCheck = assertPetPathContained(pet.workspacePath, item.filePath, { allowMissing: true });
      if (item.existed) {
        const backupPath = join(snapDir, item.backupRelPath);
        if (!existsSync(backupPath)) {
          throw new CommandError("not_found", `Snapshot backup file missing for ${item.filePath}`);
        }
        const orig = readFileSync(backupPath, "utf8");
        atomicWriteText(targetCheck.absPath, orig);
      } else if (existsSync(targetCheck.absPath)) {
        unlinkSync(targetCheck.absPath);
      }
    }

    const rolledBack: PetCompactionProposal = {
      ...proposal,
      status: "rolled_back",
    };
    this.repo.write(() => this.repo.savePetCompaction(rolledBack));
    this.refreshWorkspaceRevision(pet);

    return {
      proposalId: proposal.proposalId,
      snapshotId: proposal.snapshotId,
      status: "rolled_back",
    };
  }
}
