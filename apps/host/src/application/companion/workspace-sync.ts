// File-backed Companion workspace (<companionDir>) sync, runtime realpath symlink containment,
// atomic AGENTS.md managed-block & SOUL.md preservation, native per-executor skill roots
// with skill-ledger.json collision protection, ino:size:mtimeNs stat cache, workspaceRevision
// SHA-256, and 32 KiB instruction byte budget guardrails.
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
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
  CODEX_INSTRUCTION_LIMIT_BYTES,
  COMPANION_HOT_MEMORY_MAX_BYTES,
  COMPANION_WARM_MEMORY_WARN_BYTES,
  COMPANION_WORKSPACE_SUBDIRS,
  computeInstructionBudget,
  isMemoryFileExpired,
  parseMemoryFrontmatter,
  renderDefaultMemoryMd,
  renderManagedAgentsSection,
  renderSoulMd,
  scanMemorySecrets,
  upsertManagedAgentsBlock,
  utf8ByteLength,
} from "@ramulus/companion";
import {
  type CompanionCapabilityStatus,
  type CompanionInstanceConfig,
  type CompanionSkillDiscoveryLevel,
  type ExecutorId,
  type FileContent,
  type FileEntry,
  type HostCompanionDefaults,
  isBuiltinSkillEnabled,
  normalizeRelativePath,
  type SkillDiscoveryEntry,
  type SkillPackage,
} from "@ramulus/core";
import type { ProfileCatalog } from "@ramulus/profile";
import type { Executors } from "../agents/executors.ts";
import { CommandError } from "../command-error.ts";
import { resolveCompanionLibraryAdoption } from "../library/catalog.ts";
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

export interface CompanionMemoryHashSnapshot {
  memoryRevision: string;
  memoryFileHashes: Record<string, string>;
  secretWarnings: Record<string, string>;
}

export interface CompanionWorkspaceSyncResult {
  runtimeRevision: string;
  memoryRevision: string;
  memoryFileHashes: Record<string, string>;
  memorySecretWarnings: Record<string, string>;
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

export function companionMemorySnapshotDir(dataDir: string, companionId: string, snapshotId: string): string {
  return resolve(companionStateDir(dataDir, companionId), "memory-snapshots", snapshotId);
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

export function companionFileVersion(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}`;
}

// Keep derived metadata for warm topics, never a second copy of their bodies.
// Only the constrained hot index is needed verbatim at injection time.
interface MemorySummary {
  version: string | null;
  hash: string;
  warning: string | null;
  bytes: number;
  pinned: boolean;
  expires: string | undefined;
  hotText: string | null;
}

// Oversized external edits must invalidate queued reviews, but a file version
// alone cannot authorize injection, indexing, expiry or a capacity review.
type MemoryInspection = MemorySummary | { oversized: true; hash: string };

const MAX_MEMORY_SUMMARIES = 4096;

function memorySignature(st: BigIntStats) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function memoryVersion(st: BigIntStats) {
  // A coarse timestamp pair cannot distinguish rapid same-size edits.
  const reliable =
    st.ino > 0n &&
    st.ctimeNs > 0n &&
    st.mtimeNs > 0n &&
    (st.ctimeNs % 1_000_000_000n !== 0n || st.mtimeNs % 1_000_000_000n !== 0n);
  return reliable ? memorySignature(st) : null;
}

function readMemoryText(path: string, expected: BigIntStats): string {
  // A writer can replace the checked file with a pipe or grow it after stat.
  // Read only the admitted bytes and never scan or cache a partial version.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    const signature = memorySignature(expected);
    if (!opened.isFile() || memorySignature(opened) !== signature) {
      throw new CommandError("invalid_state", "Memory changed before reading");
    }
    const buffer = Buffer.allocUnsafe(Number(opened.size));
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = readSync(fd, buffer, offset, Math.min(buffer.length - offset, 64 * 1024), offset);
      if (!bytes) break;
      offset += bytes;
    }
    if (offset !== buffer.length || memorySignature(fstatSync(fd, { bigint: true })) !== signature) {
      throw new CommandError("invalid_state", "Memory changed while reading");
    }
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function hotMemoryGuidance(raw: string, bytes: number): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === renderDefaultMemoryMd().trim()) return null;
  if (bytes <= COMPANION_HOT_MEMORY_MAX_BYTES) return trimmed;
  // Keep only complete lines for externally edited indexes above 4 KiB.
  const kept: string[] = [];
  let used = 0;
  for (const line of trimmed.slice(0, COMPANION_HOT_MEMORY_MAX_BYTES).split("\n")) {
    const lineBytes = Buffer.byteLength(line) + 1;
    if (used + lineBytes > COMPANION_HOT_MEMORY_MAX_BYTES - 96) break;
    kept.push(line);
    used += lineBytes;
  }
  kept.push("<!-- truncated at 4 KiB hot memory limit; read MEMORY.md directly for full text -->");
  return kept.join("\n");
}

export class CompanionWorkspaceSyncService {
  private readonly repo: Pick<CommandStore, "library" | "libraryEntryRevision" | "librarySettings">;
  private readonly dataDir: string;
  private readonly profileCatalog: ProfileCatalog;
  private readonly executors: Pick<Executors, "list" | "info">;
  private readonly memorySummaries = new Map<string, MemorySummary>();
  private cachedHotBytes = 0;
  private readonly statCache = new Map<string, StatCachedText>();
  /** Live discovered skills reported by adapters, keyed by `${companionId}:${executor}`. */
  private readonly liveDiscoveredSkills = new Map<string, SkillDiscoveryEntry[]>();
  /** Recently used skill names per companionId (`skillName -> turnId`). */
  private readonly recentlyUsedSkills = new Map<string, Map<string, string>>();
  /** Last known skill conflicts per companionId. */
  private readonly skillConflictsByCompanion = new Map<string, SkillConflictEntry[]>();

  constructor(options: {
    repo: Pick<CommandStore, "library" | "libraryEntryRevision" | "librarySettings">;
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
    // External directories may have been unbound or reassigned.
    this.memorySummaries.clear();
    this.cachedHotBytes = 0;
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
    const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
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
    for (const sub of ["artifacts", "attachments", "turns", "delegations", "traces", "memory-snapshots"]) {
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
          runtimeRevision: companion.runtimeRevision,
          memoryRevision: companion.memoryRevision,
          updatedAt: companion.updatedAt,
        },
        null,
        2,
      )}\n`,
      0o600,
    );
  }

  private readSkillLedger(companionId: string): { entries: SkillLedgerEntry[]; raw?: string } {
    const file = join(companionStateDir(this.dataDir, companionId), "skill-ledger.json");
    try {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info?.isFile()) return { entries: [] };
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return { entries: [] };
      const entries = parsed.filter(
        (e): e is SkillLedgerEntry =>
          Boolean(e) &&
          typeof e === "object" &&
          typeof (e as SkillLedgerEntry).skillName === "string" &&
          typeof (e as SkillLedgerEntry).rootRelPath === "string" &&
          typeof (e as SkillLedgerEntry).sha256 === "string",
      );
      // Only reuse the exact canonical bytes of a private, unshared file.
      const reusable = info.nlink === 1 && (process.platform === "win32" || (info.mode & 0o777) === 0o600);
      return reusable ? { entries, raw } : { entries };
    } catch {
      return { entries: [] };
    }
  }

  private resolveTargetSkills(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
  ): Array<{
    pkg: SkillPackage;
    source: "builtin" | "library";
  }> {
    const mainExec = resolveCompanionExecution({
      defaults,
      companion,
      role: "main",
      executors: this.executors,
    }).executor;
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

    const memCached = this.memorySummary(companion.workspacePath, "MEMORY.md");
    parts.push({ label: "MEMORY.md", textOrBytes: memCached && "bytes" in memCached ? memCached.bytes : 0 });

    // All active Library instructions are mounted continuously. Explicit disable
    // bindings remain available as a compatibility escape hatch.
    const adoption = resolveCompanionLibraryAdoption({
      repo: this.repo,
      builtins: this.profileCatalog,
      defaults,
      companion,
      executor,
    });
    for (const instruction of adoption.instructions) {
      parts.push({ label: `library:${instruction.name}`, textOrBytes: instruction.text });
    }
    return parts;
  }

  private syncNativeSkillRoots(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
  ): { skillRoots: string[]; skillConflicts: SkillConflictEntry[]; ledgerEntries: SkillLedgerEntry[] } {
    const mainExec = resolveCompanionExecution({
      defaults,
      companion,
      role: "main",
      executors: this.executors,
    }).executor;
    const workerExec = resolveCompanionExecution({
      defaults,
      companion,
      role: "worker",
      executors: this.executors,
    }).executor;
    const neededRoots = [...new Set([mainExec, workerExec].map(nativeSkillRootRelForExecutor))].sort();
    const targetSkills = this.resolveTargetSkills(companion, defaults);
    const { entries: prevLedger, raw } = this.readSkillLedger(companion.companionId);
    const byKey = new Map(prevLedger.map((e) => [`${e.rootRelPath}\0${e.skillName}`, e]));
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
        const header = `---\nname: ${pkg.name}\ndescription: ${JSON.stringify(pkg.description)}\n---\n\n`;
        const skillMdBody = `${header}${pkg.entryMarkdown.trim()}\n`;
        const hash = createHash("sha256");
        hash.update(skillMdBody);
        const refEntries = Object.entries(pkg.references).sort(([a], [b]) => a.localeCompare(b));
        for (const [refRel, refBody] of refEntries) {
          hash.update(`\0${refRel}\0${refBody}`);
        }
        const sha256 = hash.digest("hex");

        const prevEntry = byKey.get(key);
        // For an unchanged, direct child of the checked root two lstat calls
        // suffice. Never follow a symlink or use this shortcut for writes.
        const child = join(rootCheck.absPath, pkg.name);
        if (
          prevEntry?.sha256 === sha256 &&
          /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(pkg.name) &&
          lstatSync(child, { throwIfNoEntry: false })?.isDirectory() &&
          lstatSync(join(child, "SKILL.md"), { throwIfNoEntry: false })?.isFile()
        ) {
          nextLedger.push({ skillName: pkg.name, rootRelPath, sha256, source });
          continue;
        }
        const skillCheck = assertCompanionPathContained(companion.workspacePath, skillRel, { allowMissing: true });
        if (!prevEntry && existsSync(skillCheck.absPath)) {
          // User-skill collision protection: NEVER overwrite a pre-existing directory not in the ledger.
          conflicts.push({
            name: pkg.name,
            source,
            nativePath: skillRel,
            conflictReason: `Existing skill directory at ${skillRel} is not managed by Ramulus skill ledger`,
          });
          continue;
        }

        const mdCheck = assertCompanionPathContained(companion.workspacePath, `${skillRel}/SKILL.md`, {
          allowMissing: true,
        });
        if (!prevEntry || prevEntry.sha256 !== sha256 || !existsSync(mdCheck.absPath)) {
          mkdirSync(skillCheck.absPath, { recursive: true });
          atomicWriteText(mdCheck.absPath, skillMdBody);
          for (const [refRel, refBody] of refEntries) {
            if (refRel.includes("..") || isAbsolute(refRel)) continue;
            const refTarget = assertCompanionPathContained(
              companion.workspacePath,
              `${skillRel}/references/${refRel}`,
              {
                allowMissing: true,
              },
            );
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

    const next = `${JSON.stringify(nextLedger, null, 2)}\n`;
    if (next !== raw) {
      atomicWriteText(join(companionStateDir(this.dataDir, companion.companionId), "skill-ledger.json"), next, 0o600);
    }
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
      genuiEnabled: isBuiltinSkillEnabled("ramulus-genui", this.repo.librarySettings().builtinSkills),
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
      atomicWriteText(memTarget.absPath, renderDefaultMemoryMd());
      this.statCache.delete(memTarget.absPath);
    }

    // 3b. Secret scanner on SOUL.md (hard block) + MEMORY.md & memory/*.md (containment check + non-inject warning)
    const soulScanTarget = assertCompanionPathContained(realRoot, "SOUL.md", { allowMissing: true });
    if (existsSync(soulScanTarget.absPath)) {
      const text = readFileSync(soulScanTarget.absPath, "utf8");
      const scan = scanMemorySecrets(text);
      if (!scan.ok) {
        throw new CommandError("secret_rejected", `SOUL.md: ${scan.reason}`);
      }
    }
    const memSnap = this.computeMemorySnapshot(realRoot);

    // 4. Native per-executor skill roots with ownership ledger
    const { skillRoots, skillConflicts, ledgerEntries } = this.syncNativeSkillRoots(companion, defaults);

    // 5. Instruction budget + split runtimeRevision & memoryRevision
    const mainExec = resolveCompanionExecution({
      defaults,
      companion,
      role: "main",
      executors: this.executors,
    }).executor;
    const budget = computeInstructionBudget(
      this.activeInstructionParts(companion, defaults, mainExec),
      CODEX_INSTRUCTION_LIMIT_BYTES,
    );
    const runtimeRevision = this.computeRuntimeRevision(realRoot, companion, defaults, ledgerEntries);

    return {
      runtimeRevision,
      memoryRevision: memSnap.memoryRevision,
      memoryFileHashes: memSnap.memoryFileHashes,
      memorySecretWarnings: memSnap.secretWarnings,
      instructionBudget: budget,
      skillRoots,
      skillConflicts,
    };
  }

  private forgetSummary(key: string) {
    const old = this.memorySummaries.get(key);
    if (old?.hotText != null) this.cachedHotBytes -= Buffer.byteLength(old.hotText);
    this.memorySummaries.delete(key);
  }

  private memorySummary(companionDir: string, rel: string): MemoryInspection | null {
    const { realRoot, absPath } = assertCompanionPathContained(companionDir, rel, { allowMissing: true });
    const key = `${realRoot}\0${rel}`;
    const current = statSync(absPath, { bigint: true, throwIfNoEntry: false });
    const prior = this.memorySummaries.get(key);
    this.forgetSummary(key);
    if (!current?.isFile()) return null;
    if (current.size > BigInt(MAX_READ_FILE_BYTES)) {
      const fingerprint = createHash("sha256").update(memorySignature(current)).digest("hex").slice(0, 16);
      return { oversized: true, hash: `oversized:${fingerprint}` };
    }
    const version = memoryVersion(current);
    let summary: MemorySummary;
    if (prior && version && version === prior.version) {
      summary = prior;
    } else {
      const text = readMemoryText(absPath, current);
      const scan = scanMemorySecrets(text);
      const frontmatter = rel === "MEMORY.md" ? null : parseMemoryFrontmatter(text).frontmatter;
      const bytes = Buffer.byteLength(text);
      summary = {
        version,
        hash: createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16),
        warning: scan.ok ? null : scan.reason,
        bytes,
        pinned: !!frontmatter?.pinned,
        expires: frontmatter?.expires,
        hotText: rel === "MEMORY.md" && scan.ok ? hotMemoryGuidance(text, bytes) : null,
      };
      const latest = statSync(join(companionDir, rel), { bigint: true, throwIfNoEntry: false });
      if (!latest || memorySignature(latest) !== memorySignature(current)) {
        throw new CommandError("invalid_state", "Memory changed during inspection");
      }
      if (!version) return summary;
    }
    if (summary.hotText !== null) this.cachedHotBytes += Buffer.byteLength(summary.hotText);
    this.memorySummaries.set(key, summary);
    while (this.memorySummaries.size > MAX_MEMORY_SUMMARIES || this.cachedHotBytes > MAX_READ_FILE_BYTES) {
      const oldest = this.memorySummaries.keys().next().value;
      if (oldest === undefined) break;
      this.forgetSummary(oldest);
    }
    return summary;
  }

  private *warmMemory(companionDir: string) {
    const dir = assertCompanionPathContained(companionDir, "memory", { allowMissing: true });
    if (!statSync(dir.absPath, { throwIfNoEntry: false })?.isDirectory()) return;
    const names = readdirSync(dir.absPath)
      .filter((name) => !name.startsWith(".") && name.endsWith(".md"))
      .sort();
    for (const name of names) {
      const rel = `memory/${name}`;
      // A direct child of the checked directory needs one lstat on a cache hit.
      // Recheck full containment for symlinks and before any body read.
      const key = `${dir.realRoot}\0${rel}`;
      const cached = this.memorySummaries.get(key);
      if (cached?.version && !name.includes("\\")) {
        const st = lstatSync(join(dir.absPath, name), { bigint: true, throwIfNoEntry: false });
        if (st?.isFile() && memoryVersion(st) === cached.version) {
          this.memorySummaries.delete(key);
          this.memorySummaries.set(key, cached);
          yield { rel, summary: cached };
          continue;
        }
      }
      const summary = this.memorySummary(companionDir, rel);
      if (summary) yield { rel, summary };
    }
    if (realpathSync(join(companionDir, "memory")) !== dir.absPath) {
      throw new CommandError("invalid_state", "Memory directory changed during inspection");
    }
  }

  inspectWarmMemory(companionDir: string, today: string) {
    let hasExpired = false;
    let nearCap = false;
    let oversized = false;
    for (const { summary } of this.warmMemory(companionDir)) {
      if ("oversized" in summary) {
        oversized = true;
        continue;
      }
      if (summary.pinned || summary.warning !== null) continue;
      if (summary.expires && isMemoryFileExpired({ expires: summary.expires }, today)) {
        hasExpired = true;
      } else if (summary.bytes >= COMPANION_WARM_MEMORY_WARN_BYTES) {
        nearCap = true;
      }
    }
    // The existing sweep rereads every topic, the index and the monthly archive.
    // Defer it if any input is too large. Still check all other topics for review.
    if (hasExpired && !oversized) {
      for (const rel of ["MEMORY.md", `memory/.archive/${today.slice(0, 7)}.md`]) {
        const { absPath } = assertCompanionPathContained(companionDir, rel, { allowMissing: true });
        const st = statSync(absPath, { throwIfNoEntry: false });
        if (st && (!st.isFile() || st.size > MAX_READ_FILE_BYTES)) oversized = true;
      }
    }
    return { hasExpired: hasExpired && !oversized, nearCap };
  }

  /**
   * Reads `MEMORY.md` safely for L0 Guidance injection on session start/resume.
   * Enforces symlink containment, secret scanning (never injects tainted content), and <= 4 KiB budget.
   */
  readSafeHotMemory(companionDir: string): { content: string | null; bytes: number; secretWarning: string | null } {
    const summary = this.memorySummary(companionDir, "MEMORY.md");
    if (!summary || "oversized" in summary) return { content: null, bytes: 0, secretWarning: null };
    return { content: summary.hotText, bytes: summary.bytes, secretWarning: summary.warning };
  }

  /**
   * Computes `memoryRevision` and per-file SHA-256 hashes over `MEMORY.md` and `memory/*.md`.
   * Files beyond the read budget get a distinct metadata fingerprint, never a partial content hash.
   * Also checks symlink containment (throws invalid_path on escaping symlink) and collects secret warnings.
   */
  computeMemorySnapshot(companionDir: string): CompanionMemoryHashSnapshot {
    const hash = createHash("sha256");
    const memoryFileHashes: Record<string, string> = {};
    const secretWarnings: Record<string, string> = {};

    const visit = (rel: string, summary: MemoryInspection) => {
      if ("warning" in summary && summary.warning !== null) secretWarnings[rel] = summary.warning;
      memoryFileHashes[rel] = summary.hash;
      hash.update(`M:${rel}:${summary.hash}\n`);
    };
    const hot = this.memorySummary(companionDir, "MEMORY.md");
    if (hot) visit("MEMORY.md", hot);
    for (const { rel, summary } of this.warmMemory(companionDir)) visit(rel, summary);

    return {
      memoryRevision: hash.digest("hex"),
      memoryFileHashes,
      secretWarnings,
    };
  }

  /**
   * Computes `runtimeRevision` over structural runtime config (AGENTS.md, SOUL.md, triggers, skills, executor/permissions).
   * Intentionally excludes MEMORY.md and memory/*.md so memory edits NEVER reset warm native sessions.
   */
  computeRuntimeRevision(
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

    try {
      const dirCheck = assertCompanionPathContained(companionDir, "triggers", { allowMissing: true });
      if (existsSync(dirCheck.absPath) && statSync(dirCheck.absPath).isDirectory()) {
        const names = readdirSync(dirCheck.absPath)
          .filter((n) => !n.startsWith(".") && (n.endsWith(".yaml") || n.endsWith(".yml")))
          .sort();
        for (const name of names) {
          addFile(`triggers/${name}`);
        }
      }
    } catch {
      // ignore
    }

    const ledger = ledgerEntries ?? this.readSkillLedger(companion.companionId).entries;
    for (const item of [...ledger].sort((a, b) =>
      `${a.rootRelPath}/${a.skillName}`.localeCompare(`${b.rootRelPath}/${b.skillName}`),
    )) {
      hash.update(`S:${item.rootRelPath}/${item.skillName}:${item.sha256}\n`);
    }

    const mainExec = resolveCompanionExecution({ defaults, companion, role: "main", executors: this.executors });
    hash.update(`E:${mainExec.executor}:${mainExec.model ?? ""}:${mainExec.effort ?? ""}:${mainExec.permissionMode}\n`);
    return hash.digest("hex");
  }

  getInstructionBudget(
    companion: CompanionInstanceConfig,
    defaults: HostCompanionDefaults,
  ): CompanionCapabilityStatus["instructionBudget"] {
    if (!existsSync(companion.workspacePath)) {
      return computeInstructionBudget([], CODEX_INSTRUCTION_LIMIT_BYTES);
    }
    const mainExec = resolveCompanionExecution({
      defaults,
      companion,
      role: "main",
      executors: this.executors,
    }).executor;
    return computeInstructionBudget(
      this.activeInstructionParts(companion, defaults, mainExec),
      CODEX_INSTRUCTION_LIMIT_BYTES,
    );
  }

  getCapabilityStatus(companion: CompanionInstanceConfig, defaults: HostCompanionDefaults): CompanionCapabilityStatus {
    const resolvedMain = resolveCompanionExecution({
      defaults,
      companion,
      role: "main",
      executors: this.executors,
    });
    const mainExec = resolvedMain.executor;
    const budget = this.getInstructionBudget(companion, defaults);
    const targetSkills = this.resolveTargetSkills(companion, defaults);
    const ledger = this.readSkillLedger(companion.companionId).entries;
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

    const effectivePerm = resolvedMain.permissionMode;
    return {
      companionId: companion.companionId,
      runtimeRevision: companion.runtimeRevision,
      memoryRevision: companion.memoryRevision,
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
    const version = companionFileVersion(slice);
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
