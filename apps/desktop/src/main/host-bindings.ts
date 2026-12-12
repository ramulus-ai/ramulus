import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage } from "electron";

const BASENAME = "host-bindings.enc";
const MAX_BYTES = 384 * 1024;

function checkStorage() {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")
  ) {
    throw new Error("System keychain is unavailable to store Host credentials");
  }
}

function validateBindingsPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Host credentials data is invalid");
  }
  const doc = raw as Record<string, unknown>;
  if (!Array.isArray(doc.hosts)) {
    throw new Error("Host credentials data is invalid");
  }
  return doc;
}

export async function loadHostBindings(directory: string): Promise<string | null> {
  let fd: Awaited<ReturnType<typeof open>>;
  try {
    fd = await open(join(directory, BASENAME), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > MAX_BYTES * 2) throw new Error("Host credentials file is invalid");
    checkStorage();
    const encrypted = await fd.readFile();
    const json = safeStorage.decryptString(encrypted);
    validateBindingsPayload(JSON.parse(json));
    return json;
  } finally {
    await fd.close();
  }
}

export async function saveHostBindings(directory: string, value: unknown): Promise<void> {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_BYTES) {
    throw new Error("Host credentials data is invalid");
  }
  const parsed = validateBindingsPayload(JSON.parse(value));
  const hosts = parsed.hosts as unknown[];
  const hasPending = Boolean(parsed.pending) || Boolean(parsed.pendingRotation);
  // Once legacy Desktop bindings are migrated and drained, remove the legacy file so future boots skip Keychain decrypt.
  if (hosts.length === 0 && !hasPending) {
    await unlink(join(directory, BASENAME)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return;
  }
  checkStorage();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, ".host-bindings-"));
  try {
    const staged = join(staging, BASENAME);
    await writeFile(staged, safeStorage.encryptString(JSON.stringify(parsed)), { mode: 0o600, flag: "wx" });
    await rename(staged, join(directory, BASENAME));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
