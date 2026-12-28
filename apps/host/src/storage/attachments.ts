// Content-addressed attachment storage for workspace multimodal turns.
// Blobs live under <dataDir>/attachments/<sha256[0..2]>/<sha256>.<ext> with optional .thumb.webp.
// Metadata and workspace/agent ownership live in SQLite `attachments` table.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { AttachmentKind, AttachmentRef, ResolvedAttachment } from "@ramulus/core";
import { newId } from "../util/ids.ts";
import type { Db } from "./db.ts";
import { DocumentExtractor, EXTRACTOR_VERSION } from "./document-extractor.ts";

export const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_THUMB_BYTES = 512 * 1024;

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

const ALLOWED_FILE_MIMES: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/yaml": "yaml",
  "text/yaml": "yaml",
  "application/x-yaml": "yaml",
  "text/html": "html",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "text/typescript": "ts",
  "application/typescript": "ts",
  "text/x-python": "py",
  "application/x-python-code": "py",
  "application/x-sh": "sh",
  "text/x-shellscript": "sh",
  "application/sql": "sql",
  "text/x-sql": "sql",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "video/webm": "webm",
  "video/mp4": "mp4",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/x-tar": "tar",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
};

const ALLOWED_PLAIN_TEXT_EXTENSIONS = new Set([
  "csv",
  "tsv",
  "txt",
  "md",
  "json",
  "xml",
  "yaml",
  "yml",
  "html",
  "css",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "sh",
  "sql",
]);

const ALLOWED_FILE_EXTENSIONS = new Set([
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  ...ALLOWED_PLAIN_TEXT_EXTENSIONS,
  "mp3",
  "m4a",
  "wav",
  "ogg",
  "webm",
  "mp4",
  "zip",
  "tar",
  "gz",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
  "svg",
]);

const ALLOWED_STORED_EXTENSIONS = new Set([...ALLOWED_FILE_EXTENSIONS, "bin"]);

export class AttachmentError extends Error {
  readonly code: string;
  readonly status: 400 | 404 | 413;
  constructor(status: 400 | 404 | 413, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface AttachmentRow {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  sha256: string;
  kind: string;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  lqip: string | null;
  meta_json: string | null;
  bound_at: number | null;
  created_at: number;
}

export const SAFE_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

const VALID_MIME_RE = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/;
const VALID_LQIP_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

interface AttachmentMeta {
  sourcePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  language?: string | null;
  url?: string | null;
  selector?: string | null;
  lineCount?: number | null;
  hasThumb?: boolean;
  thumbSha?: string | null;
  thumbMime?: string | null;
  ext?: string | null;
}

export interface CreateAttachmentInput {
  kind: AttachmentKind;
  name: string;
  mime: string;
  bytes: Buffer;
  thumbBytes?: Buffer | null;
  sha256?: string | null;
  width?: number | null;
  height?: number | null;
  lqip?: string | null;
  sourcePath?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
  language?: string | null;
  url?: string | null;
  selector?: string | null;
  lineCount?: number | null;
}

interface UploadFile {
  dir: string;
  path: string;
  bytes: Buffer;
  staged?: string;
}

export interface StoredAttachment {
  ref: AttachmentRef;
  workspaceId: string;
  agentId: string | null;
  filePath: string;
  thumbPath: string | null;
  thumbMime: string | null;
}

function normalizeMime(mime: string): string {
  return mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function sanitizeFilenameExtension(name: string | null | undefined): string | null {
  if (!name) return null;
  const base = basename(name.replace(/\\/g, "/")).trim();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return null;
  const raw = base.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,10}$/.test(raw)) return null;
  return ALLOWED_FILE_EXTENSIONS.has(raw) ? raw : null;
}

export function resolveAttachmentExtension(
  kind: AttachmentKind,
  mime: string,
  name?: string | null,
  strict = false,
): string {
  if (strict && !VALID_MIME_RE.test(mime)) {
    throw new AttachmentError(400, "invalid_mime", `Invalid MIME type: ${mime || "unknown"}`);
  }
  if (kind === "image" || kind === "browser_capture") {
    const ext = ALLOWED_IMAGE_MIMES[mime];
    if (!ext) {
      if (strict) throw new AttachmentError(400, "unsupported_mime", `Unsupported image format: ${mime || "unknown"}`);
      return "bin";
    }
    return ext;
  }
  if (mime === "text/plain") {
    const fromName = sanitizeFilenameExtension(name);
    if (fromName && ALLOWED_PLAIN_TEXT_EXTENSIONS.has(fromName)) return fromName;
    return "txt";
  }
  const fromMime = ALLOWED_FILE_MIMES[mime] ?? ALLOWED_IMAGE_MIMES[mime];
  if (fromMime) return fromMime;
  return sanitizeFilenameExtension(name) ?? "bin";
}

function sniffRasterThumb(bytes: Buffer): { mime: string; ext: string } | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

function sniffImageMime(bytes: Buffer, declaredMime: string): boolean {
  if (bytes.length < 4) return false;
  if (declaredMime === "image/png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (declaredMime === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (declaredMime === "image/gif") {
    return bytes.subarray(0, 4).toString("ascii") === "GIF8";
  }
  if (declaredMime === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (declaredMime === "image/avif") {
    if (bytes.length < 12 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") return false;
    const brands = bytes.subarray(8, Math.min(bytes.length, 32)).toString("ascii");
    return brands.includes("avif") || brands.includes("avis") || brands.includes("mif1");
  }
  if (declaredMime === "image/svg+xml") {
    let head = bytes
      .subarray(0, Math.min(bytes.length, 1024))
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    let searchFrom = 0;
    while (true) {
      const idx = head.indexOf("<!--", searchFrom);
      if (idx === -1) break;
      const end = head.indexOf("-->", idx + 4);
      if (end === -1) break;
      head = head.slice(0, idx) + head.slice(end + 3);
      searchFrom = Math.max(0, idx - 3);
    }
    const rawHead = head.trimStart().toLowerCase();
    return rawHead.startsWith("<svg") || (rawHead.startsWith("<?xml") && rawHead.includes("<svg"));
  }
  return false;
}

function sanitizeLqip(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length > 8_192 || !VALID_LQIP_RE.test(trimmed)) return null;
  return trimmed;
}

// SQL NULL is a valid legacy row. Keep a failed decode distinct so GC can
// retain files when a live row's references cannot be determined.
function parseMeta(raw: string | null): AttachmentMeta | null {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AttachmentMeta) : null;
  } catch {
    return null;
  }
}

const GC_BATCH_SIZE = 128;
const GC_MAX_AGE_MS = 24 * 60 * 60_000;
const GC_PAGE_SIZE = 64;
const GC_RETIRE_GROUP = 2;
const GC_SLICE_MS = 3;
const GC_STEPS_PER_SLICE = 4;
const GC_KEY = "storage.attachments.gc.";
const GC_FILENAME = /^([a-f0-9]{64})(\.thumb)?\.([a-z0-9]{1,10})$/;
// An upload's bounded metadata fits even with JSON escaping. Treat oversized
// legacy values as unreadable without materializing them on the event loop.
const GC_META = "CASE WHEN octet_length(meta_json) > 32768 THEN '' ELSE meta_json END AS meta_json";
const BLOB_HASH = /^[a-f0-9]{64}$/;

type GcRow = Pick<AttachmentRow, "id" | "sha256" | "kind" | "name" | "mime" | "meta_json"> & { rowid: bigint };
interface Orphan {
  id: string;
  names: string[];
}
type GcFiles = Map<string, Set<string>>;
// An absent name has a live owner. A null path needs another check after
// unreadable metadata is repaired. Only a verified path may be unlinked.
type UnlinkPlan = Map<string, string | null>;

// Like the Host snapshot revision, observe direct writes on this connection
// without invalidating a scan on unrelated conversation traffic. A deletion
// cannot add a reference. The temporary triggers die with the connection.
const attachmentRevisions = new WeakMap<Db, { value: number }>();
function attachmentRevision(db: Db): { value: number } {
  const existing = attachmentRevisions.get(db);
  if (existing) return existing;
  const revision = { value: 0 };
  db.function("ramulus_attachment_changed", () => ++revision.value);
  for (const action of ["INSERT", "UPDATE"]) {
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS attachment_gc_${action} AFTER ${action} ON main.attachments
      BEGIN SELECT ramulus_attachment_changed(); END`);
  }
  attachmentRevisions.set(db, revision);
  return revision;
}

export class AttachmentStore {
  // Avoid restaging files in use by this store. Other connections coordinate
  // through the writer lock at publication and unlink.
  private readonly writing = new Map<string, number>();
  private collecting?: Promise<void> | undefined;
  private retryAfter = "";
  private readonly db: Db;
  private readonly root: string;
  private readonly now: () => number;
  readonly extractor: DocumentExtractor;

  constructor(db: Db, dataDir: string, now: () => number = Date.now, extractor?: DocumentExtractor) {
    this.db = db;
    this.root = join(dataDir, "attachments");
    this.now = now;
    this.extractor = extractor ?? new DocumentExtractor(db, { now });
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private blobPath(sha256: string, ext: string): string {
    return join(this.root, sha256.slice(0, 2), `${sha256}.${ext}`);
  }

  private thumbPath(sha256: string, ext = "webp"): string {
    return join(this.root, sha256.slice(0, 2), `${sha256}.thumb.${ext}`);
  }

  private storedExt(row: Pick<AttachmentRow, "kind" | "name" | "mime">, meta: AttachmentMeta): string {
    if (meta.ext && ALLOWED_STORED_EXTENSIONS.has(meta.ext)) return meta.ext;
    return resolveAttachmentExtension(row.kind as AttachmentKind, normalizeMime(row.mime), row.name, false);
  }

  private toStored(row: AttachmentRow): StoredAttachment {
    const meta: AttachmentMeta = parseMeta(row.meta_json) ?? {};
    const kind = row.kind as AttachmentKind;
    const ext = this.storedExt(row, meta);
    const filePath = this.blobPath(row.sha256, ext);
    let tPath: string | null = null;
    let thumbMime: string | null = null;
    if (meta.thumbSha && meta.thumbMime) {
      const tExt = ALLOWED_IMAGE_MIMES[meta.thumbMime] ?? "webp";
      tPath = this.thumbPath(meta.thumbSha, tExt);
      thumbMime = meta.thumbMime;
    } else if (meta.hasThumb) {
      tPath = this.thumbPath(row.sha256, "webp");
      thumbMime = "image/webp";
    }
    const safeLqip = sanitizeLqip(row.lqip);
    const ref: AttachmentRef = {
      id: row.id,
      kind,
      name: row.name,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256,
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      ...(safeLqip !== null ? { lqip: safeLqip } : {}),
      ...(meta.sourcePath != null ? { sourcePath: meta.sourcePath } : {}),
      ...(meta.lineStart != null ? { lineStart: meta.lineStart } : {}),
      ...(meta.lineEnd != null ? { lineEnd: meta.lineEnd } : {}),
      ...(meta.language != null ? { language: meta.language } : {}),
      ...(meta.url != null ? { url: meta.url } : {}),
      ...(meta.selector != null ? { selector: meta.selector } : {}),
      ...(meta.lineCount != null ? { lineCount: meta.lineCount } : {}),
    };
    const resolvedThumbPath = tPath && existsSync(tPath) ? tPath : null;
    return {
      ref,
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      filePath,
      thumbPath: resolvedThumbPath,
      thumbMime: resolvedThumbPath ? thumbMime : null,
    };
  }

  findByHash(workspaceId: string, sha256: string): AttachmentRef | null {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
    const row = this.db
      .stmt<[string, string], AttachmentRow>(
        "SELECT * FROM attachments WHERE workspace_id = ? AND sha256 = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(workspaceId, sha256);
    if (!row) return null;
    const stored = this.toStored(row);
    if (!existsSync(stored.filePath)) return null;
    // Refresh timestamp on unbound rows so dedupe-reused attachments aren't prematurely swept by orphan GC.
    if (row.bound_at === null) {
      const refreshed = this.db
        .stmt<[number, string]>("UPDATE attachments SET created_at = ? WHERE id = ?")
        .run(this.now(), row.id);
      if (!refreshed.changes) return null; // Another connection already retired this row.
    }
    return stored.ref;
  }

  get(id: string): StoredAttachment | null {
    const row = this.db.stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?").get(id);
    if (!row) return null;
    const stored = this.toStored(row);
    return existsSync(stored.filePath) ? stored : null;
  }

  private prepareAttachment(input: CreateAttachmentInput): {
    mime: string;
    isImage: boolean;
    ext: string;
    sha256: string;
    targetDir: string;
    targetPath: string;
    thumb: { sha: string; mime: string; dir: string; path: string; bytes: Buffer } | null;
    safeLqip: string | null;
  } {
    const mime = normalizeMime(input.mime);
    const isImage = input.kind === "image" || input.kind === "browser_capture";
    const maxBytes = isImage ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES;
    if (input.bytes.length === 0)
      throw new AttachmentError(400, "empty_attachment", "Attachment content cannot be empty");
    if (input.bytes.length > maxBytes) {
      throw new AttachmentError(
        413,
        "attachment_too_large",
        `Attachment exceeds size limit (max ${Math.round(maxBytes / 1024 / 1024)} MB)`,
      );
    }
    const ext = resolveAttachmentExtension(input.kind, mime, input.name, true);
    if (isImage && !sniffImageMime(input.bytes, mime)) {
      throw new AttachmentError(400, "invalid_image", "Image content does not match declared format");
    }
    if (input.thumbBytes && input.thumbBytes.length > MAX_THUMB_BYTES) {
      throw new AttachmentError(413, "thumb_too_large", "Thumbnail exceeds size limit");
    }

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    if (input.sha256 && input.sha256 !== sha256) {
      throw new AttachmentError(400, "hash_mismatch", "Attachment checksum does not match content");
    }

    const targetDir = join(this.root, sha256.slice(0, 2));
    const targetPath = this.blobPath(sha256, ext);

    let thumb: { sha: string; mime: string; dir: string; path: string; bytes: Buffer } | null = null;
    if (isImage && input.thumbBytes && input.thumbBytes.length > 0) {
      const sniffed = sniffRasterThumb(input.thumbBytes);
      if (sniffed) {
        const thumbSha = createHash("sha256").update(input.thumbBytes).digest("hex");
        thumb = {
          sha: thumbSha,
          mime: sniffed.mime,
          dir: join(this.root, thumbSha.slice(0, 2)),
          path: this.thumbPath(thumbSha, sniffed.ext),
          bytes: input.thumbBytes,
        };
      }
    }

    const safeLqip = isImage ? sanitizeLqip(input.lqip) : null;
    return { mime, isImage, ext, sha256, targetDir, targetPath, thumb, safeLqip };
  }

  private commitAttachmentRow(
    workspaceId: string,
    input: CreateAttachmentInput,
    prepared: ReturnType<AttachmentStore["prepareAttachment"]>,
  ): AttachmentRef {
    const { mime, ext, sha256, thumb, safeLqip } = prepared;
    const thumbSha = thumb?.sha ?? null;
    const thumbMime = thumb?.mime ?? null;

    // Deduplicate identical workspace + sha256 + kind + name if already present.
    const existing = this.db
      .stmt<[string, string, string, string], AttachmentRow>(
        "SELECT * FROM attachments WHERE workspace_id = ? AND sha256 = ? AND kind = ? AND name = ? LIMIT 1",
      )
      .get(workspaceId, sha256, input.kind, input.name);
    if (existing) {
      const existingMeta: AttachmentMeta = parseMeta(existing.meta_json) ?? {};
      let metaUpdated = false;
      if (thumbSha && thumbMime && !existingMeta.thumbSha) {
        existingMeta.thumbSha = thumbSha;
        existingMeta.thumbMime = thumbMime;
        existingMeta.hasThumb = true;
        metaUpdated = true;
      }
      if (metaUpdated || existing.bound_at === null || (safeLqip && !existing.lqip)) {
        this.db
          .stmt<[string | null, string | null, number, string]>(
            "UPDATE attachments SET meta_json = ?, lqip = coalesce(lqip, ?), created_at = CASE WHEN bound_at IS NULL THEN ? ELSE created_at END WHERE id = ?",
          )
          .run(
            Object.keys(existingMeta).length ? JSON.stringify(existingMeta) : existing.meta_json,
            safeLqip,
            this.now(),
            existing.id,
          );
        const refreshed = this.db
          .stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?")
          .get(existing.id) as AttachmentRow;
        return this.toStored(refreshed).ref;
      }
      return this.toStored(existing).ref;
    }

    const id = newId("att");
    const meta: AttachmentMeta = {
      ext,
      ...(input.sourcePath != null ? { sourcePath: input.sourcePath } : {}),
      ...(input.lineStart != null ? { lineStart: input.lineStart } : {}),
      ...(input.lineEnd != null ? { lineEnd: input.lineEnd } : {}),
      ...(input.language != null ? { language: input.language } : {}),
      ...(input.url != null ? { url: input.url } : {}),
      ...(input.selector != null ? { selector: input.selector } : {}),
      ...(input.lineCount != null ? { lineCount: input.lineCount } : {}),
      ...(thumbSha && thumbMime ? { hasThumb: true, thumbSha, thumbMime } : {}),
    };
    const safeName = input.name.slice(0, 260) || `attachment.${ext}`;
    const createdAt = this.now();
    this.db
      .stmt<
        [
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          number | null,
          number | null,
          string | null,
          string | null,
          number,
        ]
      >(
        `INSERT INTO attachments
         (id, workspace_id, agent_id, sha256, kind, name, mime, size, width, height, lqip, meta_json, bound_at, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        workspaceId,
        sha256,
        input.kind,
        safeName,
        mime,
        input.bytes.length,
        input.width ?? null,
        input.height ?? null,
        safeLqip,
        Object.keys(meta).length ? JSON.stringify(meta) : null,
        createdAt,
      );

    const row = this.db
      .stmt<[string], AttachmentRow>("SELECT * FROM attachments WHERE id = ?")
      .get(id) as AttachmentRow;
    return this.toStored(row).ref;
  }

  private prepareUpload(workspaceId: string, input: CreateAttachmentInput) {
    const prepared = this.prepareAttachment(input);
    const files: UploadFile[] = [{ dir: prepared.targetDir, path: prepared.targetPath, bytes: input.bytes }];
    if (prepared.thumb) files.push(prepared.thumb);
    // GC uses the same SQLite writer lock. Only check paths and promote staged
    // files here. Each missing file needs at most one write outside the lock.
    const publish = this.db.transaction(() => {
      const missing = files.filter((file) => !file.staged && !existsSync(file.path));
      if (missing.length) return missing;
      for (const file of files) {
        if (file.staged) {
          renameSync(file.staged, file.path);
          delete file.staged;
        }
      }
      return this.commitAttachmentRow(workspaceId, input, prepared);
    });
    return {
      files,
      publish: () => {
        // Nested immediate transactions are savepoints. Upgrade a deferred
        // outer transaction to a writer without visiting or changing any row.
        if (this.db.inTransaction) this.db.stmt("UPDATE attachments SET created_at = created_at WHERE 0").run();
        return publish.immediate();
      },
    };
  }

  create(workspaceId: string, input: CreateAttachmentInput): AttachmentRef {
    const { files, publish } = this.prepareUpload(workspaceId, input);
    try {
      let result = publish();
      while (Array.isArray(result)) {
        for (const file of result) {
          mkdirSync(file.dir, { recursive: true, mode: 0o700 });
          file.staged = `${file.path}.${newId("tmp")}`;
          writeFileSync(file.staged, file.bytes, { mode: 0o600 });
        }
        result = publish();
      }
      return result;
    } finally {
      this.discardStaged(files);
    }
  }

  /** Keep multi-MB writes off the HTTP event loop and outside SQLite transactions. */
  async createAsync(workspaceId: string, input: CreateAttachmentInput): Promise<AttachmentRef> {
    const { files, publish } = this.prepareUpload(workspaceId, input);
    const stage = async (missing: UploadFile[], probe: boolean) => {
      const writes = await Promise.allSettled(
        missing.map(async (file) => {
          if (probe) {
            await mkdir(file.dir, { recursive: true, mode: 0o700 });
            const present = await access(file.path).then(
              () => true,
              () => false,
            );
            if (present) return;
          }
          file.staged = `${file.path}.${newId("tmp")}`;
          await writeFile(file.staged, file.bytes, { mode: 0o600 });
        }),
      );
      for (const write of writes) if (write.status === "rejected") throw write.reason;
    };
    for (const { path } of files) this.writing.set(path, (this.writing.get(path) ?? 0) + 1);
    try {
      await stage(files, true);
      let result = publish();
      while (Array.isArray(result)) {
        await stage(result, false);
        result = publish();
      }
      return result;
    } finally {
      this.discardStaged(files);
      for (const { path } of files) {
        const count = this.writing.get(path) ?? 0;
        if (count <= 1) this.writing.delete(path);
        else this.writing.set(path, count - 1);
      }
    }
  }

  private discardStaged(files: UploadFile[]): void {
    for (const file of files) {
      if (!file.staged) continue;
      try {
        unlinkSync(file.staged);
      } catch {
        /* Keep the original upload failure. */
      }
    }
  }

  /** Verify every attachment belongs to `workspaceId` and resolve on-disk path / inline text / cached extraction. */
  resolveForWorkspace(workspaceId: string, refs?: readonly AttachmentRef[]): ResolvedAttachment[] {
    if (!refs || refs.length === 0) return [];
    const resolved: ResolvedAttachment[] = [];
    for (const ref of refs) {
      const stored = this.get(ref.id);
      if (!stored || stored.workspaceId !== workspaceId) {
        throw new AttachmentError(400, "attachment_not_found", `Workspace attachment not found: ${ref.name}`);
      }
      let inlineText: string | null = null;
      if (stored.ref.kind === "snippet" && stored.ref.size <= 256 * 1024) {
        try {
          inlineText = readFileSync(stored.filePath, "utf8");
        } catch {
          inlineText = null;
        }
      }
      const cached =
        inlineText === null && stored.ref.kind !== "image" && stored.ref.kind !== "browser_capture"
          ? this.extractor.getCached(stored.ref.sha256, EXTRACTOR_VERSION)
          : null;
      resolved.push({
        ...stored.ref,
        filePath: stored.filePath,
        ...(inlineText !== null ? { inlineText } : {}),
        ...(cached
          ? {
              extractedText: cached.text,
              extractedSummary: cached.summary,
              pageCount: cached.pageCount,
              sheetNames: cached.sheetNames,
              truncated: cached.truncated,
              extractorVersion: cached.extractorVersion,
            }
          : {}),
      });
    }
    return resolved;
  }

  /**
   * Verify workspace ownership and populate deterministic document extraction results (cached in SQLite)
   * on every non-image attachment before dispatching a turn to built-in Engine or external Agents.
   */
  async resolveWithExtractionForWorkspace(
    workspaceId: string,
    refs?: readonly AttachmentRef[],
  ): Promise<ResolvedAttachment[]> {
    const resolved = this.resolveForWorkspace(workspaceId, refs);
    if (resolved.length === 0) return [];
    return Promise.all(
      resolved.map(async (att): Promise<ResolvedAttachment> => {
        if (
          att.kind === "image" ||
          att.kind === "browser_capture" ||
          att.inlineText != null ||
          !att.filePath ||
          att.extractorVersion === EXTRACTOR_VERSION
        ) {
          return att;
        }
        try {
          const extracted = await this.extractor.extractFile({
            filePath: att.filePath,
            name: att.name,
            mime: att.mime,
            sha256: att.sha256,
          });
          if (extracted) {
            return {
              ...att,
              extractedText: extracted.text,
              extractedSummary: extracted.summary,
              pageCount: extracted.pageCount,
              sheetNames: extracted.sheetNames,
              truncated: extracted.truncated,
              extractorVersion: extracted.extractorVersion,
            };
          }
          return att;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ...att,
            extractedSummary: `Extraction unavailable: ${msg}`,
          };
        }
      }),
    );
  }

  /** Mark attachments as durably bound to an Agent so orphan GC retains them. */
  bindToAgent(workspaceId: string, agentId: string, refs?: readonly AttachmentRef[]): void {
    if (!refs || refs.length === 0) return;
    const now = this.now();
    const stmt = this.db.stmt<[string, number, string, string]>(
      "UPDATE attachments SET agent_id = coalesce(agent_id, ?), bound_at = coalesce(bound_at, ?) WHERE id = ? AND workspace_id = ?",
    );
    for (const ref of refs) stmt.run(agentId, now, ref.id, workspaceId);
  }

  /** Startup and periodic maintenance share one cancellable pass. */
  collectOrphans(signal: AbortSignal): Promise<void> {
    this.collecting ??= this.collectBatches(signal).finally(() => {
      this.collecting = undefined;
    });
    return this.collecting;
  }

  private async collectBatches(signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.db.open) return;
    let deadline = performance.now() + GC_SLICE_MS;
    const cutoff = this.now() - GC_MAX_AGE_MS;
    const revision = attachmentRevision(this.db);
    const start = revision.value;
    let batch = this.orphanBatch(cutoff, GC_RETIRE_GROUP);
    while (!signal.aborted && this.db.open && revision.value === start) {
      for (let step = 0; step < GC_STEPS_PER_SLICE; step++) {
        const result = batch.next();
        if (result.done) {
          if (result.value < GC_BATCH_SIZE) return;
          batch = this.orphanBatch(cutoff, GC_RETIRE_GROUP);
          break;
        }
        if (signal.aborted || performance.now() >= deadline) break;
      }
      // Leave the remaining rows discoverable on cancellation or concurrent
      // publication. The next maintenance pass starts from current references.
      try {
        await yieldTurn(undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      deadline = performance.now() + GC_SLICE_MS;
    }
  }

  /** Return the number of retired rows. Retrying prior file work adds no rows. */
  gcOrphans(maxAgeMs = GC_MAX_AGE_MS): number {
    const batch = this.orphanBatch(this.now() - maxAgeMs, GC_BATCH_SIZE);
    let result = batch.next();
    while (!result.done) result = batch.next();
    return result.value;
  }

  private gcGuard() {
    const revision = attachmentRevision(this.db);
    const local = revision.value;
    const version = this.db.stmt<[], { value: number }>("SELECT data_version AS value FROM pragma_data_version");
    const start = version.get()?.value;
    return () => start !== undefined && revision.value === local && version.get()?.value === start;
  }

  // Maintenance must not wait out the Host's busy timeout on the event loop.
  // Restore the connection setting before returning control to other work.
  private gcWrite<T>(write: () => T): T {
    const timeout = this.db.pragma("busy_timeout", { simple: true }) as number;
    try {
      if (timeout) this.db.pragma("busy_timeout = 0");
      return this.db.transaction(write).immediate();
    } finally {
      if (timeout && this.db.open) this.db.pragma(`busy_timeout = ${timeout}`);
    }
  }

  /** One step handles a bounded page or retires a small group. No SQLite
   * iterator or write transaction is held across a yield. */
  private *orphanBatch(cutoff: number, deleteLimit: number): Generator<void, number> {
    if (this.db.inTransaction) return 0;
    // Snapshot old work first, but let fresh rows make progress even if an
    // earlier unlink still fails. Page past deferred names on the next pass.
    const queued = this.db
      .stmt<[string, string, number], { key: string }>(
        "SELECT key FROM host_kv WHERE key GLOB ? AND key > ? ORDER BY key LIMIT ?",
      )
      .all(`${GC_KEY}*`, this.retryAfter, GC_BATCH_SIZE * 2);
    const deleted = yield* this.retireOrphans(cutoff, deleteLimit);
    this.retryAfter = queued.length === GC_BATCH_SIZE * 2 ? (queued.at(-1)?.key ?? "") : "";
    if (queued.length) {
      const names = queued.map(({ key }) => key.slice(GC_KEY.length));
      yield* this.retryUnlinks(names, deleteLimit);
    }
    return deleted;
  }

  private *retireOrphans(cutoff: number, deleteLimit: number): Generator<void, number> {
    const current = this.gcGuard();
    const rows = this.db
      .stmt<[number, number], GcRow>(
        `SELECT rowid, id, sha256, kind, name, mime, ${GC_META} FROM attachments
         WHERE bound_at IS NULL AND created_at < ? ORDER BY created_at LIMIT ?`,
      )
      .safeIntegers()
      .all(cutoff, GC_BATCH_SIZE);
    if (!rows.length) return 0;

    const pending = new Set<bigint>();
    const batch: Orphan[] = [];
    const owners = new Map<string, Orphan>();
    const candidate = (hash: string, path: string, owner: Orphan) => {
      if (!BLOB_HASH.test(hash)) return;
      // Only the last retiring owner may unlink a shared path. If interrupted
      // earlier, that owner's row still protects it and can resume cleanup.
      owners.set(basename(path), owner);
    };
    for (const row of rows) {
      const owner: Orphan = { id: row.id, names: [] };
      batch.push(owner);
      pending.add(row.rowid);
      const meta: AttachmentMeta = parseMeta(row.meta_json) ?? {};
      candidate(row.sha256, this.blobPath(row.sha256, this.storedExt(row, meta)), owner);
      if (
        typeof meta.thumbSha === "string" &&
        typeof meta.thumbMime === "string" &&
        Object.hasOwn(ALLOWED_IMAGE_MIMES, meta.thumbMime)
      ) {
        candidate(meta.thumbSha, this.thumbPath(meta.thumbSha, ALLOWED_IMAGE_MIMES[meta.thumbMime]), owner);
      } else if (meta.hasThumb) {
        candidate(row.sha256, this.thumbPath(row.sha256), owner);
      }
      if (batch.length % GC_PAGE_SIZE === 0) yield;
    }
    if (batch.length % GC_PAGE_SIZE !== 0) yield;

    const plan = yield* this.planUnlinks(owners.keys(), pending);
    for (const name of plan.keys()) owners.get(name)?.names.push(name);
    const del = this.db.stmt<[string, number]>(
      "DELETE FROM attachments WHERE id = ? AND bound_at IS NULL AND created_at < ?",
    );
    // Persist only content-addressed names, never absolute paths. The last
    // owner and its cleanup record change hands in the same commit.
    const enqueue = this.db.stmt<[string]>(
      "INSERT INTO host_kv(key, value, updated_at) VALUES (?, '1', unixepoch() * 1000) ON CONFLICT(key) DO NOTHING",
    );
    let deleted = 0;
    for (let offset = 0; offset < batch.length; offset += deleteLimit) {
      // A nested transaction would release a savepoint before the real commit.
      if (this.db.inTransaction) break;
      const group = batch.slice(offset, offset + deleteLimit);
      const removed = this.gcWrite(() => {
        if (!current()) return [];
        const retired = group.filter(({ id }) => del.run(id, cutoff).changes === 1);
        for (const { names } of retired) for (const name of names) enqueue.run(GC_KEY + name);
        return retired;
      });
      const names = removed.flatMap((owner) => owner.names);
      if (names.length && !this.unlinkFiles(names, plan, current)) {
        // A different connection committed in the gap. Recheck just this
        // group once, leaving the durable records for startup on further churn.
        if (yield* this.retryUnlinks(names, deleteLimit)) deleted += removed.length;
        break;
      }
      deleted += removed.length;
      if (removed.length < group.length) break;
      yield;
    }
    return deleted;
  }

  private *planUnlinks(names: Iterable<string>, pending: Set<bigint>): Generator<void, UnlinkPlan> {
    const plan: UnlinkPlan = new Map();
    const blobs: GcFiles = new Map();
    const thumbs: GcFiles = new Map();
    for (const name of names) {
      const match = GC_FILENAME.exec(name);
      if (!match?.[1] || !match[3] || !ALLOWED_STORED_EXTENSIONS.has(match[3])) {
        throw new Error("Invalid attachment GC filename");
      }
      const hash = match[1];
      const groups = match[2] ? thumbs : blobs;
      const files = groups.get(hash) ?? new Set<string>();
      files.add(name);
      groups.set(hash, files);
    }
    if (thumbs.size) yield* this.checkThumbnails(pending, thumbs, plan);
    yield* this.checkOriginals(pending, blobs, plan);
    for (const groups of [blobs, thumbs]) {
      for (const [hash, files] of groups) {
        for (const name of files) plan.set(name, join(this.root, hash.slice(0, 2), name));
      }
    }
    return plan;
  }

  private *retryUnlinks(names: string[], deleteLimit: number): Generator<void, boolean> {
    const current = this.gcGuard();
    const plan = yield* this.planUnlinks(names, new Set());
    for (let offset = 0; offset < names.length; offset += deleteLimit * 2) {
      const group = names.slice(offset, offset + deleteLimit * 2);
      try {
        if (!this.unlinkFiles(group, plan, current)) return false;
      } catch (error) {
        // Only a paged replay can have more groups. A persistent failure in
        // this one must not starve the rest of the ordered queue.
        if (offset + group.length < names.length) this.retryAfter = GC_KEY + group[group.length - 1];
        throw error;
      }
      yield;
    }
    return true;
  }

  private unlinkFiles(names: string[], plan: UnlinkPlan, current: () => boolean): boolean {
    if (this.db.inTransaction) return false;
    const done = this.db.stmt<[string]>("DELETE FROM host_kv WHERE key = ?");
    const failures: unknown[] = [];
    const valid = this.gcWrite(() => {
      if (!current()) return false;
      for (const name of names) {
        const path = plan.get(name);
        if (path === null) continue;
        if (path) {
          if (this.writing.has(path)) continue;
          try {
            unlinkSync(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              failures.push(error);
              continue;
            }
          }
        }
        done.run(GC_KEY + name);
      }
      return true;
    });
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Failed to unlink attachment files");
    return valid;
  }

  private *checkOriginals(pending: Set<bigint>, blobs: GcFiles, plan: UnlinkPlan): Generator<void, void> {
    const byHash = this.db
      .stmt<[string, number | bigint, number], Pick<GcRow, "rowid" | "kind" | "name" | "mime" | "meta_json">>(
        `SELECT rowid, kind, name, mime, ${GC_META} FROM attachments INDEXED BY attachments_sha256
         WHERE sha256 = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
      )
      .safeIntegers();
    for (const [hash, paths] of blobs) {
      let cursor: number | bigint = Number.NEGATIVE_INFINITY;
      while (paths.size) {
        const rows = byHash.all(hash, cursor, GC_PAGE_SIZE);
        for (const row of rows) {
          cursor = row.rowid;
          if (pending.has(row.rowid)) continue;
          const meta = parseMeta(row.meta_json);
          if (!meta) {
            for (const name of paths) plan.set(name, null);
            paths.clear();
            break;
          }
          paths.delete(basename(this.blobPath(hash, this.storedExt(row, meta))));
        }
        yield;
        if (rows.length < GC_PAGE_SIZE) break;
      }
    }
  }

  private *checkThumbnails(pending: Set<bigint>, thumbs: GcFiles, plan: UnlinkPlan): Generator<void, void> {
    // Keep the one full scan narrow. Page by rowid (including NULL metadata)
    // so even a sparse table yields, and release each read before suspending.
    const live = this.db
      .stmt<[number | bigint, number], Pick<GcRow, "rowid" | "sha256" | "meta_json">>(
        `SELECT rowid, sha256, ${GC_META} FROM attachments WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      )
      .safeIntegers();
    let cursor: number | bigint = Number.NEGATIVE_INFINITY;
    while (thumbs.size) {
      const rows = live.all(cursor, GC_PAGE_SIZE);
      for (const row of rows) {
        cursor = row.rowid;
        if (pending.has(row.rowid) || row.meta_json === null) continue;
        const meta = parseMeta(row.meta_json);
        if (!meta || (meta.thumbSha != null && (typeof meta.thumbSha !== "string" || !BLOB_HASH.test(meta.thumbSha)))) {
          for (const names of thumbs.values()) for (const name of names) plan.set(name, null);
          thumbs.clear();
          break;
        }
        if (meta.thumbSha) thumbs.delete(meta.thumbSha);
        // Legacy WebP thumbnails use the original content hash.
        if (meta.hasThumb && (!meta.thumbMime || !meta.thumbSha)) thumbs.delete(row.sha256);
        if (!thumbs.size) break;
      }
      yield;
      if (rows.length < GC_PAGE_SIZE) break;
    }
  }
}
