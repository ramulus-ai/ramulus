// File-backed Companion workspace (<companionDir>) sync, runtime realpath symlink containment,
// atomic AGENTS.md managed-block & SOUL.md preservation, native per-executor skill roots
// with skill-ledger.json collision protection, ino:size:mtimeNs stat cache, workspaceRevision
// SHA-256, and 32 KiB instruction byte budget guardrails.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getNativeSyncSpec } from "@ramulus/agents";
import {
  type ExecutorId,
  type FileContent,
  type FileEntry,
  type HostCompanionDefaults,
  normalizeRelativePath,
  type CompanionCapabilityStatus,
  type CompanionInstanceConfig,
  type CompanionSkillDiscoveryLevel,
  type SkillDiscoveryEntry,
  type SkillPackage,
} from "@ramulus/core";
import {
  CODEX_INSTRUCTION_LIMIT_BYTES,
  computeInstructionBudget,
  COMPANION_WORKSPACE_SUBDIRS,
  renderManagedAgentsSection,
  renderSoulMd,
  scanMemorySecrets,
  upsertManagedAgentsBlock,
  utf8ByteLength,
} from "@ramulus/companion";
import type { ProfileCatalog } from "@ramulus/profile";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import { resolveInstructionText, resolveCompanionLibraryAdoption } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import { resolveCompanionExecution } from "./defaults.ts";

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STAT_CACHE_ENTRIES = 512;

export interface SkillLedgerEntry {
  skillName: string;
  rootRelPath: string;
  sha256: string;
  source: "builtin" | "library";
}

export interface SkillConflictEntry {
  name: string;
  source: "builtin" | "library";
  nativePath: string;
  conflictReason: string;
}

export interface CompanionWorkspaceSyncResult {
  workspaceRevision: string;
  instructionBudget: CompanionCapabilityStatus["instructionBudget"];
  skillRoots: string[];
  skillConflicts: SkillConflictEntry[];
}

export function nativeSkillRootRelForExecutor(executor: ExecutorId): string {
  return getNativeSyncSpec(executor)?.project?.skillsDir ?? ".agents/skills";
}

export function companionStateDir(dataDir: string, companionId: string): string {
  return resolve(dataDir, "state", "companions", companionId);
}

export function companionTurnOutputDir(dataDir: string, companionId: string, turnId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "turns", `out-${turnId}`);
}

export function companionTurnAttachmentsDir(dataDir: string, companionId: string, turnId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "attachments", turnId);
}

export function companionTracesDir(dataDir: string, companionId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "traces");
}

export function companionArtifactsDir(dataDir: string, companionId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "artifacts");
}

export function companionDelegationDir(dataDir: string, companionId: string, delegationId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "delegations", delegationId);
}

export function companionCompactionSnapshotDir(dataDir: string, companionId: string, snapshotId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "compaction-snapshots", snapshotId);
}

export function isPathInside(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolves a path inside `baseDir` and verifies via `realpathSync` that neither the target
 * nor any existing ancestor symlink escapes `realpathSync(baseDir)`.
 */
export function assertCompanionPathContained(
  baseDir: string,
  relOrAbsPath: string,
  opts: { allowMissing?: boolean; allowRoot?: boolean } = {},
): { realRoot: string; absPath: string; relPath: string } {
  if (!existsSync(baseDir)) {
    throw new CommandError("workspace_unavailable", "Companion workspace directory does not exist");
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(baseDir);
    if (!statSync(realRoot).isDirectory()) {
      throw new CommandError("workspace_unavailable", "Companion workspace path is not a directory");
    }
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError("workspace_unavailable", "Companion workspace directory is unavailable");
  }

  let candidateRel: string;
  if (isAbsolute(relOrAbsPath)) {
    const resolvedInput = resolve(relOrAbsPath);
    const back = relative(realRoot, resolvedInput);
    const backRaw = relative(resolve(baseDir), resolvedInput);
    const picked = !back.startsWith("..") && !isAbsolute(back) ? back : backRaw;
    if (picked.startsWith("..") || isAbsolute(picked)) {
      throw new CommandError("invalid_path", "Path escapes Companion workspace boundary");
    }
    candidateRel = picked.replace(/\\/g, "/");
  } else {
    const norm = normalizeRelativePath(relOrAbsPath);
    if (norm === null) {
      throw new CommandError("invalid_path", "Path escapes Companion workspace boundary");
    }
    candidateRel = norm;
  }

  if (candidateRel === "" || candidateRel === ".") {
    if (!opts.allowRoot) {
      throw new CommandError("invalid_path", "Path cannot target workspace root directly");
    }
    return { realRoot, absPath: realRoot, relPath: "" };
  }

  const segments = candidateRel.split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === ".." || s.includes("\0"))) {
    throw new CommandError("invalid_path", "Path contains invalid segments");
  }

  // Walk segments checking existing symlinks at every ancestor.
  let cur = realRoot;
  for (const segment of segments) {
    cur = join(cur, segment);
    let lst: ReturnType<typeof lstatSync> | null = null;
    try {
      lst = lstatSync(cur);
    } catch {
      lst = null;
    }
    if (!lst) {
      if (!opts.allowMissing) {
        throw new CommandError("not_found", `Path not found: ${candidateRel}`);
      }
      // Verify all remaining segments stay lexically inside realRoot.
      const finalAbs = resolve(realRoot, ...segments);
      if (!isPathInside(realRoot, finalAbs)) {
        throw new CommandError("invalid_path", "Path escapes Companion workspace boundary");
      }
      return { realRoot, absPath: finalAbs, relPath: segments.join("/") };
    }
    if (lst.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(cur);
      } catch {
        throw new CommandError("invalid_path", "Broken or escaping symlink inside Companion workspace");
      }
      if (!isPathInside(realRoot, realTarget)) {
        throw new CommandError("invalid_path", "Symlink escapes Companion workspace boundary");
      }
    }
  }

  let finalReal: string;
  try {
    finalReal = realpathSync(cur);
  } catch {
    if (!opts.allowMissing) {
      throw new CommandError("not_found", `Path not found: ${candidateRel}`);
    }
    finalReal = resolve(realRoot, ...segments);
  }
  if (!isPathInside(realRoot, finalReal)) {
    throw new CommandError("invalid_path", "Path escapes Companion workspace boundary");
  }
  return { realRoot, absPath: finalReal, relPath: segments.join("/") };
}

export function atomicWriteText(targetPath: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmp, mode);
      } catch {
        // ignore chmod error
      }
    }
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup
    }
    throw err;
  }
}

interface StatCachedText {
  sig: string;
  text: string;
  bytes: number;
  mtimeMs: number;
}

export class CompanionWorkspaceSyncService {
  private readonly repo: Pick<CommandStore, "library" | "libraryEntryRevision">;
  private readonly dataDir: string;
  private readonly profileCatalog: ProfileCatalog;
  private readonly executors: Pick<Executors, "list" | "info">;
  private readonly statCache = new Map<string, StatCachedText>();
  /** Live discovered skills reported by adapters, keyed by `${companionId}:${executor}`. */
  private readonly liveDiscoveredSkills = new Map<string, SkillDiscoveryEntry[]>();
  /** Recently used skill names per companionId (`skillName -> turnId`). */
  private readonly recentlyUsedSkills = new Map<string, Map<string, string>>();
  /** Last known skill conflicts per companionId. */
  private readonly skillConflictsByCompanion = new Map<string, SkillConflictEntry[]>();

  constructor(options: {
    repo: Pick<CommandStore, "library" | "libraryEntryRevision">;
    dataDir: string;
    profileCatalog: ProfileCatalog;
    executors: Pick<Executors, "list" | "info">;
  }) {
    this.repo = options.repo;
    this.dataDir = options.dataDir;
    this.profileCatalog = options.profileCatalog;
    this.executors = options.executors;
  }

  recordLiveDiscoveredSkills(companionId: string, executor: ExecutorId, entries: readonly SkillDiscoveryEntry[]): void {
    this.liveDiscoveredSkills.set(`${companionId}:${executor}`, [...entries]);
  }

  recordSkillUsed(companionId: string, skillName: string, turnId: string): void {
    let map = this.recentlyUsedSkills.get(companionId);
    if (!map) {
      map = new Map();
      this.recentlyUsedSkills.set(companionId, map);
    }
    map.set(skillName, turnId);
  }

  clearCompanionRuntimeCaches(companionId: string): void {
    for (const key of this.liveDiscoveredSkills.keys()) {
      if (key.startsWith(`${companionId}:`)) this.liveDiscoveredSkills.delete(key);
    }
    this.recentlyUsedSkills.delete(companionId);
    this.skillConflictsByCompanion.delete(companionId);
    const prefix = `${companionStateDir(this.dataDir, companionId)}${sep}`;
    for (const key of this.statCache.keys()) {
      if (key.startsWith(prefix)) this.statCache.delete(key);
    }
  }

  private readCachedText(absPath: string): StatCachedText | null {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(absPath, { bigint: true });
    } catch {
      this.statCache.delete(absPath);
      return null;
    }
    if (!st.isFile()) return null;
    const sig = `${st.ino}:${st.size}:${st.mtimeNs}`;
    const hit = this.statCache.get(absPath);
    if (hit && hit.sig === sig) {
      this.statCache.delete(absPath);
      this.statCache.set(absPath, hit);
      return hit;
    }
    if (st.size > BigInt(MAX_READ_FILE_BYTES)) return null;
    const text = readFileSync(absPath, "utf8");
    const entry: StatCachedText = {
      sig,
      text,
      bytes: utf8ByteLength(text),
      mtimeMs: Math.round(Number(st.mtimeNs / 1_000_000n)),
    };
    this.statCache.delete(absPath);
    this.statCache.set(absPath, entry);
    while (this.statCache.size > MAX_STAT_CACHE_ENTRIES) {
      const oldest = this.statCache.keys().next().value;
      if (oldest === undefined) break;
      this.statCache.delete(oldest);
    }
    return entry;
  }

  ensureStateDirectories(companionId: string): string {
    const stateRoot = companionStateDir(this.dataDir, companionId);
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    for (const sub of ["artifacts", "attachments", "turns", "delegations", "traces", "compaction-snapshots"]) {
      mkdirSync(join(stateRoot, sub), { recursive: true, mode: 0o700 });
    }
    return stateRoot;
  }

  writeManifest(companion: CompanionInstanceConfig): void {
    const stateRoot = this.ensureStateDirectories(companion.companionId);
    atomicWriteText(
      join(stateRoot, "companion.manifest.json"),
      `${JSON.stringify(
        {
          companionId: companion.companionId,
          hostId: companion.hostId,
          dataEpoch: companion.dataEpoch,
          slug: companion.slug,
          isPrimary: companion.isPrimary,
          status: companion.status,
          workspacePath: companion.workspacePath,
          isCustomDirectory: companion.isCustomDirectory,
          workspaceRevision: companion.workspaceRevision,
          updatedAt: companion.updatedAt,
        },
        null,
        2,
      )}\n`,
      0o600,
    );
  }

  private readSkillLedger(companionId: string): SkillLedgerEntry[] {
    const file = join(companionStateDir(this.dataDir, companionId), "skill-ledger.json");
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (e): e is SkillLedgerEntry =>
          Boolean(e) &&
          typeof e === "object" &&
          typeof (e as SkillLedgerEntry).skillName === "string" &&
          typeof (e as SkillLedgerEntry).rootRelPath === "string" &&
          typeof (e as SkillLedgerEntry).sha256 === "string",
      );
    } catch {
      return [];
    }
  }

  private writeSkillLedger(companionId: string, entries: readonly SkillLedgerEntry[]): void {
    const stateRoot = this.ensureStateDirectories(companionId);
    atomicWriteText(join(stateRoot, "skill-ledger.json"), `${JSON.stringify(entries, null, 2)}\n`, 0o600);
  }

  private resolveTargetSkills(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
  ): Array<{
    pkg: SkillPackage;
    source: "builtin" | "library";
  }> {
    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors }).executor;
    const adopted = resolveCompanionLibraryAdoption({
      repo: this.repo,
      builtins: this.profileCatalog,
      defaults,
      companion,
      executor: mainExec,
    });
    return adopted.skills.map(({ pkg, source }) => ({ pkg, source }));
  }

  private activeInstructionParts(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
    executor: ExecutorId,
  ): Array<{
    label: string;
    textOrBytes: string | number;
  }> {
    const parts: Array<{ label: string; textOrBytes: string | number }> = [];
    const agentsRes = assertCompanionPathContained(companion.workspacePath, "AGENTS.md", { allowMissing: true });
    const agentsCached = this.readCachedText(agentsRes.absPath);
    parts.push({ label: "AGENTS.md", textOrBytes: agentsCached?.bytes ?? 0 });

    const soulRes = assertCompanionPathContained(companion.workspacePath, "SOUL.md", { allowMissing: true });
    const soulCached = this.readCachedText(soulRes.absPath);
    parts.push({ label: "SOUL.md", textOrBytes: soulCached?.bytes ?? 0 });

    const memRes = assertCompanionPathContained(companion.workspacePath, "MEMORY.md", { allowMissing: true });
    const memCached = this.readCachedText(memRes.absPath);
    parts.push({ label: "MEMORY.md", textOrBytes: memCached?.bytes ?? 0 });

    // Active Library instructions bound to Companion/Host
    const bindingMode = new Map<string, "enable" | "disable">();
    for (const b of defaults.libraryBindings) bindingMode.set(b.entryId, b.mode);
    for (const b of companion.libraryBindings) bindingMode.set(b.entryId, b.mode);

    for (const entry of this.repo.library()) {
      if (entry.disabled || entry.resource.kind !== "instruction") continue;
      const explicit = bindingMode.get(entry.id);
      if (explicit === "disable") continue;
      const globalEnabled = entry.targets.some(
        (t) => t.workspaceId === null && (t.mode ?? "enable") === "enable" && t.executor === executor,
      );
      if (explicit !== "enable" && !globalEnabled) continue;
      const text = resolveInstructionText(entry.resource);
      parts.push({ label: `library:${entry.resource.name}`, textOrBytes: text });
    }
    return parts;
  }

  private syncNativeSkillRoots(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
  ): { skillRoots: string[]; skillConflicts: SkillConflictEntry[]; ledgerEntries: SkillLedgerEntry[] } {
    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors }).executor;
    const workerExec = resolveCompanionExecution({ defaults, companion, role: "worker", executors: this.executors }).executor;
    const neededRoots = [...new Set([mainExec, workerExec].map(nativeSkillRootRelForExecutor))].sort();
    const targetSkills = this.resolveTargetSkills(companion, defaults);
    const prevLedger = this.readSkillLedger(companion.companionId);
    const prevKeySet = new Set(prevLedger.map((e) => `${e.rootRelPath}\0${e.skillName}`));
    const desiredKeys = new Set<string>();
    const nextLedger: SkillLedgerEntry[] = [];
    const conflicts: SkillConflictEntry[] = [];

    for (const rootRelPath of neededRoots) {
      const rootCheck = assertCompanionPathContained(companion.workspacePath, rootRelPath, { allowMissing: true });
      mkdirSync(rootCheck.absPath, { recursive: true });
      for (const { pkg, source } of targetSkills) {
        const key = `${rootRelPath}\0${pkg.name}`;
        desiredKeys.add(key);
        const skillRel = `${rootRelPath}/${pkg.name}`;
        const skillCheck = assertCompanionPathContained(companion.workspacePath, skillRel, { allowMissing: true });

        const header = `---\nname: ${pkg.name}\ndescription: ${JSON.stringify(pkg.description)}\n---\n\n`;
        const skillMdBody = `${header}${pkg.entryMarkdown.trim()}\n`;
        const hash = createHash("sha256");
        hash.update(skillMdBody);
        const refEntries = Object.entries(pkg.references).sort(([a], [b]) => a.localeCompare(b));
        for (const [refRel, refBody] of refEntries) {
          hash.update(`\0${refRel}\0${refBody}`);
        }
        const sha256 = hash.digest("hex");

        const ownedByLedger = prevKeySet.has(key);
        if (existsSync(skillCheck.absPath) && !ownedByLedger) {
          // User-skill collision protection: NEVER overwrite a pre-existing directory not in the ledger.
          conflicts.push({
            name: pkg.name,
            source,
            nativePath: skillRel,
            conflictReason: `Existing skill directory at ${skillRel} is not managed by Ramulus skill ledger`,
          });
          continue;
        }

        const prevEntry = prevLedger.find((e) => e.rootRelPath === rootRelPath && e.skillName === pkg.name);
        if (!prevEntry || prevEntry.sha256 !== sha256 || !existsSync(join(skillCheck.absPath, "SKILL.md"))) {
          mkdirSync(skillCheck.absPath, { recursive: true });
          const mdCheck = assertCompanionPathContained(companion.workspacePath, `${skillRel}/SKILL.md`, { allowMissing: true });
          atomicWriteText(mdCheck.absPath, skillMdBody);
          for (const [refRel, refBody] of refEntries) {
            if (refRel.includes("..") || isAbsolute(refRel)) continue;
            const refTarget = assertCompanionPathContained(companion.workspacePath, `${skillRel}/references/${refRel}`, {
              allowMissing: true,
            });
            atomicWriteText(refTarget.absPath, `${refBody.trim()}\n`);
          }
        }
        nextLedger.push({ skillName: pkg.name, rootRelPath, sha256, source });
      }
    }

    // Withdraw ledger-owned skills that are no longer desired (e.g. executor switched or skill disabled)
    for (const old of prevLedger) {
      const key = `${old.rootRelPath}\0${old.skillName}`;
      if (desiredKeys.has(key)) continue;
      try {
        const oldCheck = assertCompanionPathContained(companion.workspacePath, `${old.rootRelPath}/${old.skillName}`, {
          allowMissing: true,
        });
        if (existsSync(oldCheck.absPath)) {
          rmSync(oldCheck.absPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore if path already gone or invalid
      }
    }

    this.writeSkillLedger(companion.companionId, nextLedger);
    this.skillConflictsByCompanion.set(companion.companionId, conflicts);
    return { skillRoots: neededRoots, skillConflicts: conflicts, ledgerEntries: nextLedger };
  }

  /**
   * Synchronizes `<companionDir>` layout, `AGENTS.md` managed block, `SOUL.md` (preserving user edits),
   * `MEMORY.md`, native per-executor skill roots, `workspaceRevision` SHA-256, and 32 KiB instruction budget.
   */
  syncWorkspace(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
    opts: { updateSoulFromPersona?: boolean; initializeIfMissing?: boolean } = {},
  ): CompanionWorkspaceSyncResult {
    this.ensureStateDirectories(companion.companionId);
    if (opts.initializeIfMissing !== false) {
      mkdirSync(companion.workspacePath, { recursive: true });
    }
    const { realRoot } = assertCompanionPathContained(companion.workspacePath, "", { allowRoot: true });
    for (const sub of COMPANION_WORKSPACE_SUBDIRS) {
      const subCheck = assertCompanionPathContained(realRoot, sub, { allowMissing: true });
      mkdirSync(subCheck.absPath, { recursive: true });
    }

    // 1. AGENTS.md atomic managed block insertion
    const agentsTarget = assertCompanionPathContained(realRoot, "AGENTS.md", { allowMissing: true });
    const existingAgents = existsSync(agentsTarget.absPath) ? readFileSync(agentsTarget.absPath, "utf8") : null;
    const managedBody = renderManagedAgentsSection({
      companionName: companion.persona.name,
      slug: companion.slug,
    });
    const mergedAgents = upsertManagedAgentsBlock(existingAgents, managedBody);
    if (!mergedAgents.ok) {
      throw new CommandError(mergedAgents.code, mergedAgents.message);
    }
    if (existingAgents !== mergedAgents.content) {
      atomicWriteText(agentsTarget.absPath, mergedAgents.content);
      this.statCache.delete(agentsTarget.absPath);
    }

    // 2. SOUL.md (never overwrite external user edits unless persona was explicitly updated via companion.configure)
    const soulTarget = assertCompanionPathContained(realRoot, "SOUL.md", { allowMissing: true });
    const soulExists = existsSync(soulTarget.absPath);
    if (!soulExists) {
      atomicWriteText(soulTarget.absPath, renderSoulMd(companion.persona));
      this.statCache.delete(soulTarget.absPath);
    } else if (opts.updateSoulFromPersona) {
      const existingSoul = readFileSync(soulTarget.absPath, "utf8");
      const nextSoul = renderSoulMd(companion.persona, existingSoul);
      if (nextSoul !== existingSoul) {
        atomicWriteText(soulTarget.absPath, nextSoul);
        this.statCache.delete(soulTarget.absPath);
      }
    }

    // 3. MEMORY.md (create if missing; preserve user edits)
    const memTarget = assertCompanionPathContained(realRoot, "MEMORY.md", { allowMissing: true });
    if (!existsSync(memTarget.absPath)) {
      atomicWriteText(memTarget.absPath, "# Memory\n\n");
      this.statCache.delete(memTarget.absPath);
    }

    // 3b. Secret scanner on SOUL.md, MEMORY.md, and memory/*.md
    for (const rel of ["SOUL.md", "MEMORY.md"]) {
      const target = assertCompanionPathContained(realRoot, rel, { allowMissing: true });
      if (existsSync(target.absPath)) {
        const text = readFileSync(target.absPath, "utf8");
        const scan = scanMemorySecrets(text);
        if (!scan.ok) {
          throw new CommandError("secret_rejected", `${rel}: ${scan.reason}`);
        }
      }
    }
    const memDirTarget = assertCompanionPathContained(realRoot, "memory", { allowMissing: true });
    if (existsSync(memDirTarget.absPath) && statSync(memDirTarget.absPath).isDirectory()) {
      for (const name of readdirSync(memDirTarget.absPath)) {
        if (!name.endsWith(".md") || name.startsWith(".")) continue;
        const child = assertCompanionPathContained(realRoot, `memory/${name}`, { allowMissing: true });
        if (existsSync(child.absPath) && statSync(child.absPath).isFile()) {
          const text = readFileSync(child.absPath, "utf8");
          const scan = scanMemorySecrets(text);
          if (!scan.ok) {
            throw new CommandError("secret_rejected", `memory/${name}: ${scan.reason}`);
          }
        }
      }
    }

    // 4. Native per-executor skill roots with ownership ledger
    const { skillRoots, skillConflicts, ledgerEntries } = this.syncNativeSkillRoots(companion, defaults);

    // 5. Instruction budget + workspaceRevision
    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors }).executor;
    const budget = computeInstructionBudget(
      this.activeInstructionParts(companion, defaults, mainExec),
      CODEX_INSTRUCTION_LIMIT_BYTES,
    );
    const revision = this.computeWorkspaceRevision(realRoot, companion, defaults, ledgerEntries);

    return {
      workspaceRevision: revision,
      instructionBudget: budget,
      skillRoots,
      skillConflicts,
    };
  }

  computeWorkspaceRevision(
    companionDir: string,
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
    ledgerEntries?: readonly SkillLedgerEntry[],
  ): string {
    const hash = createHash("sha256");
    const addFile = (rel: string) => {
      try {
        const checked = assertCompanionPathContained(companionDir, rel, { allowMissing: true });
        const cached = this.readCachedText(checked.absPath);
        if (cached) {
          hash.update(`F:${rel}:${cached.text}\n`);
        }
      } catch {
        // ignore missing or escaping file
      }
    };

    addFile("AGENTS.md");
    addFile("SOUL.md");
    addFile("MEMORY.md");

    for (const dirRel of ["memory", "triggers"]) {
      try {
        const dirCheck = assertCompanionPathContained(companionDir, dirRel, { allowMissing: true });
        if (existsSync(dirCheck.absPath) && statSync(dirCheck.absPath).isDirectory()) {
          const names = readdirSync(dirCheck.absPath)
            .filter((n) => !n.startsWith(".") && (n.endsWith(".md") || n.endsWith(".yaml") || n.endsWith(".yml")))
            .sort();
          for (const name of names) {
            addFile(`${dirRel}/${name}`);
          }
        }
      } catch {
        // ignore
      }
    }

    const ledger = ledgerEntries ?? this.readSkillLedger(companion.companionId);
    for (const item of [...ledger].sort((a, b) =>
      `${a.rootRelPath}/${a.skillName}`.localeCompare(`${b.rootRelPath}/${b.skillName}`),
    )) {
      hash.update(`S:${item.rootRelPath}/${item.skillName}:${item.sha256}\n`);
    }

    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors });
    hash.update(`E:${mainExec.executor}:${mainExec.model ?? ""}:${mainExec.effort ?? ""}:${mainExec.permissionMode}\n`);
    return hash.digest("hex");
  }

  getInstructionBudget(companion: CompanionInstanceConfig, defaults: HostCompanionDefaults): CompanionCapabilityStatus["instructionBudget"] {
    if (!existsSync(companion.workspacePath)) {
      return computeInstructionBudget([], CODEX_INSTRUCTION_LIMIT_BYTES);
    }
    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors }).executor;
    return computeInstructionBudget(
      this.activeInstructionParts(companion, defaults, mainExec),
      CODEX_INSTRUCTION_LIMIT_BYTES,
    );
  }

  getCapabilityStatus(companion: CompanionInstanceConfig, defaults: HostCompanionDefaults): CompanionCapabilityStatus {
    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors }).executor;
    const budget = this.getInstructionBudget(companion, defaults);
    const targetSkills = this.resolveTargetSkills(companion, defaults);
    const ledger = this.readSkillLedger(companion.companionId);
    const conflicts = this.skillConflictsByCompanion.get(companion.companionId) ?? [];
    const liveEntries = this.liveDiscoveredSkills.get(`${companion.companionId}:${mainExec}`) ?? [];
    const liveByName = new Map(liveEntries.map((e) => [e.name, e]));
    const usedMap = this.recentlyUsedSkills.get(companion.companionId);
    const ledgerByName = new Map(ledger.map((l) => [l.skillName, l]));
    const conflictByName = new Map(conflicts.map((c) => [c.name, c]));

    const discoveredSkills: CompanionCapabilityStatus["discoveredSkills"] = [];
    const seen = new Set<string>();

    for (const { pkg, source } of targetSkills) {
      seen.add(pkg.name);
      const conflict = conflictByName.get(pkg.name);
      const ledgerEntry = ledgerByName.get(pkg.name);
      const live = liveByName.get(pkg.name);
      const lastUsedTurnId = usedMap?.get(pkg.name) ?? null;

      let level: CompanionSkillDiscoveryLevel = "configured";
      if (conflict) {
        level = "pending_or_conflict";
      } else if (lastUsedTurnId) {
        level = "recently_used";
      } else if (live?.enabled) {
        level = "native_discovered";
      } else if (ledgerEntry) {
        level = "prepared";
      }

      discoveredSkills.push({
        name: pkg.name,
        source,
        level,
        nativePath:
          conflict?.nativePath ?? (ledgerEntry ? `${ledgerEntry.rootRelPath}/${pkg.name}` : (live?.nativePath ?? null)),
        ...(conflict ? { conflictReason: conflict.conflictReason } : {}),
        ...(lastUsedTurnId ? { lastUsedTurnId } : {}),
      });
    }

    // Scan user skills inside active native skill roots
    if (existsSync(companion.workspacePath)) {
      const rootRel = nativeSkillRootRelForExecutor(mainExec);
      try {
        const rootCheck = assertCompanionPathContained(companion.workspacePath, rootRel, { allowMissing: true });
        if (existsSync(rootCheck.absPath) && statSync(rootCheck.absPath).isDirectory()) {
          for (const dirent of readdirSync(rootCheck.absPath, { withFileTypes: true })) {
            if (!dirent.isDirectory() || dirent.name.startsWith(".") || seen.has(dirent.name)) continue;
            seen.add(dirent.name);
            const live = liveByName.get(dirent.name);
            const lastUsedTurnId = usedMap?.get(dirent.name) ?? null;
            discoveredSkills.push({
              name: dirent.name,
              source: "user",
              level: lastUsedTurnId ? "recently_used" : live?.enabled ? "native_discovered" : "prepared",
              nativePath: `${rootRel}/${dirent.name}`,
              ...(lastUsedTurnId ? { lastUsedTurnId } : {}),
            });
          }
        }
      } catch {
        // ignore unreadable skill root
      }
    }

    const effectivePerm = companion.permissionMode ?? defaults.permissionMode;
    return {
      companionId: companion.companionId,
      workspaceRevision: companion.workspaceRevision,
      instructionBudget: budget,
      discoveredSkills,
      effectiveGrants: {
        permissionMode: effectivePerm,
        defaultWorkspacePolicy: defaults.defaultWorkspacePolicy,
        workspaceGrants: companion.workspaceGrants,
        readOnly: effectivePerm === "read-only",
      },
    };
  }

  /** Lists a directory or reads a text file inside `<companionDir>` with strict `realpath` symlink containment. */
  inspectFiles(
    companionDir: string,
    relPath = "",
  ): { kind: "dir"; path: string; entries: FileEntry[] } | { kind: "file"; path: string; file: FileContent } {
    const checked = assertCompanionPathContained(companionDir, relPath, { allowRoot: true });
    const st = statSync(checked.absPath);
    if (st.isDirectory()) {
      const dirents = readdirSync(checked.absPath, { withFileTypes: true });
      const entries: FileEntry[] = [];
      for (const d of dirents) {
        if (d.name === ".DS_Store" || d.name === ".git") continue;
        const childRel = checked.relPath ? `${checked.relPath}/${d.name}` : d.name;
        const childAbs = join(checked.absPath, d.name);
        if (d.isSymbolicLink()) {
          try {
            const realChild = realpathSync(childAbs);
            if (!isPathInside(checked.realRoot, realChild)) continue;
            const cst = statSync(realChild);
            entries.push({
              name: d.name,
              path: childRel,
              kind: cst.isDirectory() ? "dir" : "file",
              size: cst.isDirectory() ? null : cst.size,
            });
          } catch {}
        } else if (d.isDirectory()) {
          entries.push({ name: d.name, path: childRel, kind: "dir", size: null });
        } else if (d.isFile()) {
          try {
            const cst = statSync(childAbs);
            entries.push({ name: d.name, path: childRel, kind: "file", size: cst.size });
          } catch {}
        }
      }
      entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
      return { kind: "dir", path: checked.relPath, entries };
    }

    const buf = readFileSync(checked.absPath);
    const truncated = buf.byteLength > MAX_READ_FILE_BYTES;
    const slice = truncated ? buf.subarray(0, MAX_READ_FILE_BYTES) : buf;
    const isBinary = slice.includes(0);
    const text = isBinary ? null : slice.toString("utf8");
    const version = `sha256:${createHash("sha256").update(slice).digest("hex").slice(0, 24)}`;
    return {
      kind: "file",
      path: checked.relPath,
      file: {
        path: checked.relPath,
        size: st.size,
        text,
        truncated,
        version,
      },
    };
  }
}
