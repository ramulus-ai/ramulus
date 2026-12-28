import { createHash, randomUUID } from "node:crypto";
import {
  NATIVE_DOWNLOADS,
  NATIVE_FILE_MAX_BYTES,
  NativeFileName,
  NativeFiles,
  type NativeResult,
  type NativeUpload,
} from "@ramulus/core";

export type DeviceFileCommand = (
  script: string,
  options?: { stdin?: Buffer; limit?: number; signal?: AbortSignal },
) => Promise<Buffer>;

// Resolve /sdcard only for the primary emulator user and pin every invocation
// to that directory. No Host paths, subdirectories, globs or arbitrary commands.
export const downloadsPrefix = `[ "$(am get-current-user)" = 0 ] && cd '${NATIVE_DOWNLOADS}' && [ "$(pwd -P)" = /storage/emulated/0/Download ] || exit 1; `;
function token(name: string) {
  return `'./${NativeFileName.parse(name)}'`;
}
export async function listFiles(run: DeviceFileCommand, signal: AbortSignal) {
  const bytes = await run("find . -mindepth 1 -maxdepth 1 -type f -printf '%s %p\\0'", { signal, limit: 1024 * 1024 });
  const files = bytes
    .toString()
    .split("\0")
    .flatMap((row) => {
      const match = /^(\d+) \.\/(.+)$/u.exec(row);
      if (!match) return [];
      const name = NativeFileName.safeParse(match[2]);
      const size = Number(match[1]);
      return name.success && Number.isSafeInteger(size) ? [{ name: name.data, size }] : [];
    });
  return NativeFiles.parse({ files });
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function digest(run: DeviceFileCommand, path: string, signal: AbortSignal) {
  const value = await run(
    `[ -f ${path} ] && [ ! -L ${path} ] && [ "$(stat -c %s ${path})" -le ${NATIVE_FILE_MAX_BYTES} ] && sha256sum ${path}`,
    { signal },
  );
  const sha = value.toString().match(/^([0-9a-f]{64})\s/)?.[1];
  if (!sha) throw new Error("unavailable");
  return sha;
}
export async function downloadFile(run: DeviceFileCommand, name: string, signal: AbortSignal) {
  const path = token(name);
  const expected = await digest(run, path, signal);
  const bytes = await run(`[ ! -L ${path} ] && [ -f ${path} ] && cat ${path}`, {
    signal,
    limit: NATIVE_FILE_MAX_BYTES,
  });
  if (hash(bytes) !== expected) throw new Error("invalid");
  return { bytes, mime: "application/octet-stream" };
}

export async function uploadFile(
  run: DeviceFileCommand,
  request: NativeUpload,
  bytes: Buffer,
  result: NativeResult,
  signal: AbortSignal,
): Promise<NativeResult["state"]> {
  const path = token(request.name);
  if (bytes.length > NATIVE_FILE_MAX_BYTES || hash(bytes) !== request.digest) return "failed";
  const temp = `'./.ramulus-${randomUUID()}.part'`;
  let committing = false;
  try {
    signal.throwIfAborted();
    result.transfer = "writing";
    await run(`set -C; cat > ${temp}`, { stdin: bytes, signal });
    result.transfer = "checking";
    if ((await digest(run, temp, signal)) !== request.digest) return "failed";
    signal.throwIfAborted();
    // Cancellation stops before the commit. After this point resolve the
    // actual outcome even if the browser closed or lost the response.
    committing = true;
    const guard = request.replace ? `[ ! -L ${path} ] && [ -f ${path} ]` : `[ ! -e ${path} ] && [ ! -L ${path} ]`;
    const moved = await run(
      `${guard} && mv ${request.replace ? "-T" : "-nT"} ${temp} ${path} && [ ! -e ${temp} ] && echo moved || echo conflict`,
    );
    if (moved.toString().trim() !== "moved") return "conflict";
    if ((await digest(run, path, new AbortController().signal)) !== request.digest) return "failed";
    return "ok";
  } catch {
    if (committing) return "unknown";
    if (signal.aborted) result.transfer = "cancelled";
    return "failed";
  } finally {
    await run(`rm -f ${temp}`).catch(() => {});
  }
}
