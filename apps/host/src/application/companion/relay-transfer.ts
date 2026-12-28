// An upload is private to one operator, data epoch, direction and immutable manifest.
// The normal command transaction remains the only place that publishes a delegation.
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type CompanionDelegation,
  RELAY_CHUNK_BYTES,
  RELAY_UPLOAD_BYTES,
  type RelayTransferRequest,
  type RelayTransferResponse,
  RelayUploadManifest,
} from "@ramulus/core";
import { z } from "zod";
import { CommandError } from "../command-error.ts";

const Lifetime = 15 * 60_000;
const persisted = z.object({ owner: z.string(), manifest: RelayUploadManifest, expiresAt: z.number().int() });
const publication = z.object({
  binding: z.string(),
  directory: z.string(),
  directoryId: z.string(),
  before: z.string().nullable(),
  links: z
    .array(z.object({ index: z.number().int().min(0).max(15), fileId: z.string() }))
    .min(1)
    .max(16),
});
type Publication = z.infer<typeof publication>;
type RecordData = z.infer<typeof persisted>;
type Session = RecordData & {
  id: string;
  dir: string;
  busy: false | "transfer" | "commit";
  waitingCommit?: () => void;
  cancelled: boolean;
  pending?: Publication;
  published?: boolean;
  removing?: Promise<void>;
  retryAt?: number;
  directoryIdentity?: string;
  cancelling?: boolean;
};
type Options = {
  root: string;
  dataDir?: string;
  now: () => number;
  authorize: (manifest: RelayUploadManifest, side: "send" | "receive") => void;
  sourcePath: (manifest: RelayUploadManifest, index: number) => string;
  lookupDelegation?: (
    id: string,
  ) =>
    | (Pick<CompanionDelegation, "version" | "attachments" | "resultArtifacts"> &
        Partial<Pick<CompanionDelegation, "status" | "cancelRequested">>)
    | null;
  enabled?: () => boolean;
};
function fail(code: string): never {
  throw new CommandError(code, "Delegation transfer unavailable or inconsistent");
}
function hash(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}
function same(a: RelayUploadManifest, b: RelayUploadManifest) {
  // Rehydrating a manifest can reorder keys (including nested Companion refs).
  // Normalize both sides through the wire schema. Attachment order is significant.
  return JSON.stringify(RelayUploadManifest.parse(a)) === JSON.stringify(RelayUploadManifest.parse(b));
}
const part = (s: Session, i: number) => join(s.dir, String(i));
const journal = (s: Session) => join(s.dir, "publication.json");
const identity = (st: BigIntStats) => `${st.dev}:${st.ino}`;
function binding(s: Session, { directory, directoryId, before, links }: Omit<Publication, "binding">) {
  return hash(
    JSON.stringify([s.id, s.owner, RelayUploadManifest.parse(s.manifest), directory, directoryId, before, links]),
  );
}
function syncDirectory(dir: string) {
  // Node cannot open a directory for FlushFileBuffers on Windows.
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function target(dir: string, s: Session, index: number) {
  const name = s.manifest.files[index]?.name;
  if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name)) fail("invalid_path");
  return join(dir, name);
}
function fileId(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st?.isFile() && st.ino !== 0n ? identity(st) : undefined;
}
function directoryId(path: string) {
  if (realpathSync(path) !== path) fail("invalid_path");
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory() || st.ino === 0n) fail("invalid_path");
  return identity(st);
}

// Some Linux userspaces emulate a hard link with backing storage in the
// original file's directory. Even after unlinking the source, the directory
// cannot be removed for as long as the published attachment exists. Test this
// property once per store, on the actual data volume, before accepting bytes.
async function removeProbe(test: string) {
  const dir = join(test, "source");
  const source = lstatSync(dir, { throwIfNoEntry: false });
  if (source && !source.isDirectory()) return;
  const files = [join(test, "peer")];
  if (source) files.push(join(dir, "empty"));
  for (const file of files) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isFile() || st.size !== 0) return;
    await unlink(file);
  }
  if (source) await rmdir(dir);
  await rmdir(test);
}

async function needsStableOrigin(root: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const test = await mkdtemp(join(root, ".link-test-"));
  const dir = join(test, "source");
  const file = join(dir, "empty");
  const peer = join(test, "peer");
  try {
    await mkdir(dir, { mode: 0o700 });
    await writeFile(file, "", { flag: "wx", mode: 0o600 });
    await link(file, peer);
    await unlink(file);
    try {
      await rmdir(dir);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY" && !(await readdir(dir)).length) return true;
      throw error;
    }
  } finally {
    await removeProbe(test);
  }
}

async function createPart(path: string, stableOrigin: string | null) {
  const options = { flag: "wx", mode: 0o600 };
  if (!stableOrigin) return writeFile(path, "", options);
  // Give the empty inode an origin in the permanent, private Host state
  // directory. Only the numbered session file remains visible when bytes
  // arrive. Publication still uses exclusive links and the same identity log.
  const temp = join(stableOrigin, `.relay-empty-${randomUUID()}`);
  await writeFile(temp, "", options);
  try {
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
}

async function checkedHash(path: string, length: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size !== BigInt(length)) fail("integrity_error");
    const digest = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
    return { sha256: digest.digest("hex"), fileId: identity(info) };
  } finally {
    await handle.close();
  }
}

export class RelayTransferStore {
  readonly #options: Options;
  readonly #sessions = new Map<string, Session>();
  #ready: Promise<void> | undefined;
  #stableOrigin: Promise<boolean> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #serving = 0;

  constructor(options: Options) {
    this.#options = options;
  }
  close() {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
  }
  #snapshot(m: RelayUploadManifest, directory?: string) {
    const row = this.#options.lookupDelegation?.(m.delegationId);
    if (row === undefined) return null;
    const files = row ? (m.direction === "accept" ? row.attachments : row.resultArtifacts) : [];
    return {
      revision: hash(JSON.stringify([row?.version, files])),
      // Cancellation advances exactly one revision without changing files.
      // Match the entire pre-cancel image, not just a version or a filename.
      beforeCancel:
        m.direction === "result" && row?.cancelRequested && row.status === "cancelled"
          ? hash(JSON.stringify([row.version - 1, files]))
          : null,
      names: new Set(
        files
          .filter((file) => {
            if (
              !directory ||
              !this.#options.dataDir ||
              m.direction !== "result" ||
              !("immutableRelPath" in file) ||
              typeof file.immutableRelPath !== "string"
            )
              return true;
            const stored = resolve(this.#options.dataDir, file.immutableRelPath);
            return dirname(stored).normalize().toLowerCase() === directory.normalize().toLowerCase();
          })
          .map((file) => file.name.normalize().toLowerCase()),
      ),
    };
  }
  #relativeDirectory(dir: string) {
    const root = resolve(this.#options.root);
    const path = relative(dirname(root), dir);
    if (!path || isAbsolute(path) || path.split(sep).includes("..") || dir === root || dir.startsWith(root + sep))
      fail("invalid_path");
    return path;
  }
  // A failed save can also mean the transaction committed and a subsequent hook threw.
  // Keep both links and evidence if the authoritative read or filesystem check fails.
  #reconcile(s: Session) {
    const pending = s.pending;
    if (!pending) return true;
    try {
      const dir = resolve(this.#options.root, "..", pending.directory);
      if (
        pending.binding !== binding(s, pending) ||
        this.#relativeDirectory(dir) !== pending.directory ||
        directoryId(dir) !== pending.directoryId ||
        realpathSync(s.dir) !== s.dir
      )
        return false;
      const current = this.#snapshot(s.manifest, dir);
      if (!current || !pending.before) return false;
      if (current.revision !== pending.before) {
        // A later revision can already have superseded committed result references.
        s.cancelled = true;
      }
      if (current.revision === pending.before || current.beforeCancel === pending.before) {
        for (const link of pending.links) {
          const out = target(dir, s, link.index);
          const name = basename(out).normalize().toLowerCase();
          if (current.names.has(name)) {
            s.cancelled = true;
            continue;
          }
          // Compare both links to the recorded inode. A replacement with identical
          // contents, a symlink, or a pre-existing file is never ours to unlink.
          if (fileId(part(s, link.index)) === link.fileId && fileId(out) === link.fileId) unlinkSync(out);
        }
        syncDirectory(dir);
      }
      unlinkSync(journal(s));
      delete s.pending;
      syncDirectory(s.dir);
      return true;
    } catch {
      return false;
    }
  }
  async #discard(s: Session) {
    s.cancelled = true;
    if (s.busy || s.cancelling) return;
    if (s.removing) return s.removing;
    try {
      // Retain the reservation until removal succeeds. A retry must never
      // recursively remove a replacement directory at the old path.
      if (lstatSync(s.dir, { throwIfNoEntry: false })) {
        if (s.directoryIdentity !== directoryId(s.dir)) fail("invalid_path");
        if (s.published && s.pending) {
          // Retire the journal durably before recursive cleanup can remove
          // the manifest. Otherwise a crash could strand an unbound journal.
          unlinkSync(journal(s));
          delete s.pending;
          syncDirectory(s.dir);
        } else if (!this.#reconcile(s)) fail("workspace_unavailable");
        s.removing = this.#removeDirectory(s.dir);
        await s.removing;
      }
      this.#sessions.delete(s.id);
    } catch (err) {
      s.retryAt ??= this.#options.now() + 30_000;
      throw err;
    } finally {
      delete s.removing;
      this.#schedule();
    }
  }
  async #removeDirectory(dir: string) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      // Old sessions can have an invisible backing link on emulated Linux
      // filesystems. Release quota only after all visible bytes are gone.
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" || (await readdir(dir)).length) throw error;
    }
  }
  #schedule() {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#closed || !this.#sessions.size) return;
    const now = this.#options.now();
    // Progress on other sessions must not keep postponing a failed cleanup.
    let next = Infinity;
    for (const s of this.#sessions.values()) {
      if (s.removing || s.cancelling || (s.cancelled && s.busy)) continue;
      next = Math.min(next, s.cancelled ? (s.retryAt ?? now) : s.expiresAt);
    }
    if (!Number.isFinite(next)) return;
    this.#timer = setTimeout(
      () => {
        const at = this.#options.now();
        for (const s of this.#sessions.values()) {
          if ((s.cancelled ? (s.retryAt ?? at) : s.expiresAt) > at) continue;
          delete s.retryAt;
          void this.#discard(s).catch(() => {});
        }
        this.#schedule();
      },
      Math.max(1000, next - now),
    );
    this.#timer.unref?.();
  }
  async #restore() {
    const root = resolve(this.#options.root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await realpath(root)) !== root) fail("invalid_path");
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (this.#closed) return;
      if (entry.isDirectory() && /^\.link-test-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        await removeProbe(join(root, entry.name)).catch(() => {});
        continue;
      }
      if (!entry.isDirectory() || !z.string().uuid().safeParse(entry.name).success) continue;
      const dir = join(root, entry.name);
      const intent = join(dir, "publication.json");
      const pending = lstatSync(intent, { throwIfNoEntry: false });
      try {
        if (pending && !pending.isFile()) continue;
        if (!lstatSync(join(dir, "manifest.json")).isFile()) continue;
        const record = persisted.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
        const s: Session = {
          ...record,
          id: entry.name,
          dir,
          directoryIdentity: directoryId(dir),
          busy: false,
          cancelled: false,
        };
        if (pending) s.pending = publication.parse(JSON.parse(await readFile(intent, "utf8")));
        // The next service owns the journal if this store closed during I/O.
        if (this.#closed) return;
        // Even expired sessions may own links from an interrupted publication.
        this.#sessions.set(entry.name, s);
        if (this.#reconcile(s) && (s.cancelled || record.expiresAt <= this.#options.now())) {
          await this.#discard(s).catch(() => {});
        }
        continue;
      } catch (err) {
        if (
          !(err instanceof SyntaxError || err instanceof z.ZodError || (err as NodeJS.ErrnoException).code === "ENOENT")
        )
          throw err;
        // A malformed journal, or foreign contents in a UUID directory, are
        // insufficient evidence to recursively remove the directory.
        if (pending || (await readdir(dir)).some((name) => !/^(?:[0-9]|1[0-5]|manifest\.json)$/.test(name))) continue;
      }
      if (this.#closed) return;
      // A prior partial cleanup can leave an empty directory pinned by an
      // emulated hard link. It cannot be resumed and must not block new work.
      await this.#removeDirectory(dir);
    }
    this.#schedule();
  }
  #load() {
    this.#ready ??= this.#restore().catch((err) => {
      this.#ready = undefined;
      throw err;
    });
    return this.#ready;
  }
  async recover() {
    try {
      await stat(this.#options.root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (!this.#closed) await this.#load();
  }
  #valid(s: Session) {
    if (this.#closed || s.cancelled || s.expiresAt <= this.#options.now()) fail("conflict");
    this.#options.authorize(s.manifest, "receive");
  }
  async #persistExpiry(s: Session, expiresAt: number) {
    if (s.directoryIdentity !== directoryId(s.dir)) fail("invalid_path");
    const record = { owner: s.owner, manifest: s.manifest, expiresAt };
    const tmp = join(s.dir, `manifest-${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
      // No yield between the last validity check and the rename. A concurrent
      // progress write must not renew a cancellation already acknowledged.
      if (expiresAt > 0) this.#valid(s);
      renameSync(tmp, join(s.dir, "manifest.json"));
      s.expiresAt = record.expiresAt;
      syncDirectory(s.dir);
      this.#schedule();
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
  async #use<T>(s: Session, operation: "transfer" | "commit", work: () => Promise<T>) {
    if (s.busy) {
      // A duplicate append or resume can overlap publication in another window.
      // A busy rejection here would permanently consume the shared command ID.
      if (operation !== "commit" || s.busy !== "transfer" || s.waitingCommit) fail("workspace_unavailable");
      await new Promise<void>((resume) => {
        s.waitingCommit = resume;
      });
      delete s.waitingCommit;
    }
    s.busy = operation;
    try {
      if (s.directoryIdentity && s.directoryIdentity !== directoryId(s.dir)) fail("invalid_path");
      if (!this.#reconcile(s)) fail("workspace_unavailable");
      this.#valid(s);
      return await work();
    } catch (err) {
      if (err instanceof CommandError && ["forbidden", "integrity_error", "invalid_state"].includes(err.code))
        s.cancelled = true;
      throw err;
    } finally {
      // Hand off the slot directly. The waiting commit rechecks validity and owns cleanup.
      if (s.waitingCommit) s.waitingCommit();
      else {
        s.busy = false;
        if (s.cancelled || s.expiresAt <= this.#options.now()) await this.#discard(s).catch(() => {});
      }
    }
  }
  async #session(owner: string, id: string) {
    await this.#load().catch(() => fail("workspace_unavailable"));
    const s = this.#sessions.get(id);
    if (!s || s.cancelled || s.owner !== hash(owner)) fail("not_found");
    return s;
  }
  async #begin(owner: string, m: RelayUploadManifest, op: "begin" | "resume"): Promise<RelayTransferResponse> {
    await this.#load();
    if (this.#closed) fail("invalid_state");
    const ownerKey = hash(owner);
    let reserved = 0;
    for (const s of this.#sessions.values()) {
      if (s.cancelled || s.expiresAt <= this.#options.now()) {
        if (s.retryAt === undefined || s.retryAt <= this.#options.now()) {
          delete s.retryAt;
          void this.#discard(s).catch(() => {});
        }
        reserved += s.manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0);
        continue;
      }
      if (s.owner === ownerKey && same(s.manifest, m)) {
        return this.#use(s, "transfer", async () => {
          const offsets: number[] = [];
          for (const [i, file] of m.files.entries()) {
            const handle = await open(part(s, i), constants.O_RDWR | constants.O_NOFOLLOW);
            try {
              const info = await handle.stat();
              if (!info.isFile() || info.nlink !== 1 || info.size > file.sizeBytes) fail("integrity_error");
              // A crash can leave an unacknowledged partial frame.
              const confirmed = info.size === file.sizeBytes ? info.size : info.size - (info.size % RELAY_CHUNK_BYTES);
              if (confirmed !== info.size) {
                this.#valid(s);
                await handle.truncate(confirmed);
                await handle.datasync();
              }
              offsets.push(confirmed);
            } finally {
              await handle.close();
            }
          }
          this.#valid(s);
          return { op, uploadId: s.id, expiresAt: s.expiresAt, offsets };
        });
      }
      reserved += s.manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0);
    }
    this.#options.authorize(m, "receive");
    if (op === "resume" || this.#options.enabled?.() === false) fail("not_found");
    if (
      this.#sessions.size >= 32 ||
      reserved + m.files.reduce((sum, f) => sum + f.sizeBytes, 0) > 4 * RELAY_UPLOAD_BYTES
    )
      fail("workspace_unavailable");
    const id = randomUUID();
    const record = { owner: ownerKey, manifest: m, expiresAt: this.#options.now() + Lifetime };
    const s: Session = { ...record, id, dir: resolve(this.#options.root, id), busy: false, cancelled: false };
    this.#sessions.set(id, s);
    this.#schedule();
    return this.#use(s, "transfer", async () => {
      let created = false;
      try {
        await mkdir(s.dir, { mode: 0o700 });
        created = true;
        s.directoryIdentity = directoryId(s.dir);
        this.#stableOrigin ??= needsStableOrigin(this.#options.root).catch((error) => {
          this.#stableOrigin = undefined;
          throw error;
        });
        const pinned = await this.#stableOrigin;
        const origin = pinned ? dirname(this.#options.root) : null;
        for (let i = 0; i < m.files.length; i++) await createPart(part(s, i), origin);
        if (origin) syncDirectory(origin);
        await writeFile(join(s.dir, "manifest.json"), JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
        syncDirectory(s.dir);
        syncDirectory(this.#options.root);
        this.#valid(s);
        return { op: "begin" as const, uploadId: id, offsets: m.files.map(() => 0), expiresAt: s.expiresAt };
      } catch (err) {
        if (created) s.cancelled = true;
        else this.#sessions.delete(s.id);
        throw err;
      }
    });
  }
  async transfer(owner: string, req: RelayTransferRequest): Promise<RelayTransferResponse> {
    try {
      return await this.#transfer(owner, req);
    } catch (err) {
      // Filesystem errors include private Host paths and upload identifiers.
      if (err instanceof CommandError) fail(err.code);
      fail("workspace_unavailable");
    }
  }
  async #transfer(owner: string, req: RelayTransferRequest): Promise<RelayTransferResponse> {
    if (this.#closed) fail("invalid_state");
    if (req.op === "capabilities") {
      if (this.#options.enabled?.() === false) fail("not_found");
      return {
        op: "capabilities",
        protocol: 1,
        scopedCancellation: true,
        chunkBytes: RELAY_CHUNK_BYTES,
        maxBytes: RELAY_UPLOAD_BYTES,
      };
    }
    if (req.op === "begin" || req.op === "resume") return this.#begin(owner, req.manifest, req.op);
    if (req.op === "read") {
      const { manifest, index, offset } = req;
      this.#options.authorize(manifest, "send");
      if (this.#serving >= 8) fail("workspace_unavailable");
      const file = manifest.files[index];
      if (!file || offset % RELAY_CHUNK_BYTES !== 0 || offset >= file.sizeBytes) fail("invalid_input");
      this.#serving++;
      try {
        const handle = await open(this.#options.sourcePath(manifest, index), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size !== file.sizeBytes) fail("integrity_error");
          const buf = Buffer.alloc(Math.min(RELAY_CHUNK_BYTES, file.sizeBytes - offset));
          if ((await handle.read(buf, 0, buf.length, offset)).bytesRead !== buf.length) fail("integrity_error");
          this.#options.authorize(manifest, "send");
          return { op: "read", index, offset, sha256: hash(buf), contentBase64: buf.toString("base64") };
        } finally {
          await handle.close();
        }
      } finally {
        this.#serving--;
      }
    }
    const s = await this.#session(owner, req.uploadId);
    if (req.op === "cancel") {
      // The active writer owns cleanup. Persist expiry before acknowledging
      // cancellation so a crash cannot restore an in-flight upload.
      if (s.busy) {
        s.cancelled = true;
        s.cancelling = true;
        try {
          await this.#persistExpiry(s, 0);
        } finally {
          s.cancelling = false;
          this.#schedule();
        }
      }
      await this.#discard(s);
      return { op: "cancel" };
    }
    return this.#use(s, "transfer", async () => {
      const { index, offset, sha256, contentBase64 } = req;
      const file = s.manifest.files[index];
      const bytes = Buffer.from(contentBase64, "base64");
      if (
        !file ||
        offset % RELAY_CHUNK_BYTES !== 0 ||
        !bytes.length ||
        bytes.length !== Math.min(RELAY_CHUNK_BYTES, file.sizeBytes - offset) ||
        hash(bytes) !== sha256
      )
        fail("integrity_error");
      const handle = await open(part(s, index), constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1) fail("integrity_error");
        const size = info.size;
        if (offset > size) fail("conflict");
        if (offset < size) {
          const prev = Buffer.alloc(bytes.length);
          if ((await handle.read(prev, 0, prev.length, offset)).bytesRead !== bytes.length || !prev.equals(bytes))
            fail("conflict");
        } else {
          this.#valid(s);
          try {
            if ((await handle.write(bytes, 0, bytes.length, offset)).bytesWritten !== bytes.length)
              fail("integrity_error");
            await handle.datasync();
          } catch (err) {
            await handle.truncate(size);
            throw err;
          }
          // Only a newly synced block can extend the lease.
          const now = this.#options.now();
          if (s.expiresAt - now <= Lifetime / 2) await this.#persistExpiry(s, now + Lifetime);
        }
        this.#valid(s);
        return { op: "append" as const, offset: Math.max(size, offset + bytes.length) };
      } finally {
        await handle.close();
      }
    });
  }
  // Before publication there is no delegation row to prove ownership. A
  // cancellation tombstone only covers this operator and local target.
  async cancelInbound(id: string, owner: string, target: { hostId: string; dataEpoch: string; companionId?: string }) {
    if (this.#ready) await this.#ready;
    else await this.recover();
    const ownerKey = hash(owner);
    const removals: Promise<void>[] = [];
    for (const s of this.#sessions.values()) {
      const m = s.manifest;
      if (
        s.owner === ownerKey &&
        m.direction === "accept" &&
        m.delegationId === id &&
        m.toCompanion.hostId === target.hostId &&
        m.toCompanion.dataEpoch === target.dataEpoch &&
        (target.companionId === undefined || m.toCompanion.companionId === target.companionId)
      ) {
        removals.push(this.#discard(s));
      }
    }
    await Promise.allSettled(removals);
    if (removals.length) this.#schedule();
  }
  cancelDelegation(id: string) {
    for (const s of this.#sessions.values()) if (s.manifest.delegationId === id) void this.#discard(s).catch(() => {});
  }
  async commit<T>(
    owner: string,
    id: string,
    manifest: RelayUploadManifest,
    directory: string,
    save: () => T,
  ): Promise<T> {
    const s = await this.#session(owner, id);
    if (!same(s.manifest, manifest)) fail("conflict");
    return this.#use(s, "commit", async () => {
      const dest = resolve(directory);
      const relativeDir = this.#relativeDirectory(dest);
      const links: Publication["links"] = [];
      const existing = new Map<string, string>();
      try {
        await mkdir(dest, { recursive: true, mode: 0o700 });
        const expected = directoryId(dest);
        for (const [index, meta] of s.manifest.files.entries()) {
          const source = await checkedHash(part(s, index), meta.sizeBytes);
          if (source.sha256 !== meta.sha256) fail("integrity_error");
          const out = target(dest, s, index);
          try {
            const prior = await checkedHash(out, meta.sizeBytes);
            if (prior.sha256 !== meta.sha256) fail("conflict");
            existing.set(out, prior.fileId);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            links.push({ index, fileId: source.fileId });
          }
        }
        if (links.length) {
          const plan = {
            directory: relativeDir,
            directoryId: expected,
            before: this.#snapshot(s.manifest)?.revision ?? null,
            links,
          };
          const intent = { ...plan, binding: binding(s, plan) };
          const temp = join(s.dir, `publication-${randomUUID()}.tmp`);
          try {
            await writeFile(temp, JSON.stringify(intent), { flag: "wx", mode: 0o600, flush: true });
            await rename(temp, journal(s));
          } catch (err) {
            await rm(temp, { force: true }).catch(() => {});
            throw err;
          }
          s.pending = intent;
          syncDirectory(s.dir);
        }
        // Recheck after the last await. Publication and the Host transaction
        // remain synchronous under the single writer for this Host data root.
        this.#valid(s);
        if (s.pending?.before && this.#snapshot(s.manifest)?.revision !== s.pending.before) fail("conflict");
        if (directoryId(dest) !== expected || realpathSync(s.dir) !== s.dir) fail("invalid_path");
        for (const [out, id] of existing) if (fileId(out) !== id) fail("conflict");
        for (const link of links) {
          const src = part(s, link.index);
          if (fileId(src) !== link.fileId) fail("integrity_error");
          linkSync(src, target(dest, s, link.index));
        }
        if (links.length) syncDirectory(dest);
      } catch (err) {
        this.#reconcile(s);
        if (err instanceof CommandError) throw err;
        fail((err as NodeJS.ErrnoException).code === "EEXIST" ? "conflict" : "workspace_unavailable");
      }
      try {
        const result = await save();
        s.published = true;
        s.cancelled = true;
        return result;
      } catch (err) {
        this.#reconcile(s);
        throw err;
      }
    });
  }
}
