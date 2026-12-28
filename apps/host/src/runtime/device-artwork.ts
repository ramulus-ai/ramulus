import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NativeAppId, NativeSnapshotName } from "@ramulus/core";
import { inspectRasterHeader, readImageThumbnail } from "../workspace/files.ts";

type Run = (args: string[], limit: number) => Promise<Buffer>;

export async function appIcon(appId: string, run: Run) {
  if (!NativeAppId.safeParse(appId).success) return;
  // Package manager filtering matches substrings. Require the exact package,
  // current user and a base APK before passing any token to adb exec-out.
  const packages = await run(["shell", "pm", "list", "packages", "-3", "-f", "--user", "current", appId], 65536);
  const apk = packages
    .toString()
    .split(/\r?\n/)
    .map((line) => /^package:(\/data\/app\/(?:[A-Za-z0-9_~.+=-]+\/){1,3}base\.apk)=(\S+)$/.exec(line))
    .find((entry) => entry?.[2] === appId)?.[1];
  if (!apk || apk.split("/").some((piece) => piece === ".." || piece === ".")) return;
  // Use only launcher bitmaps. No APK download, extraction directory, XML
  // rendering or execution of resources supplied by an installed app.
  const entries = await run(["exec-out", "unzip", "-l", apk], 1024 * 1024);
  const candidates = entries
    .toString()
    .split(/\r?\n/)
    .flatMap((line) => {
      const item =
        /^\s*(\d+)\s+\S+\s+\S+\s+(res\/(?:mipmap|drawable)(?:-([a-z0-9]+))?(?:-v\d+)?\/(?:ic_launcher|app_icon|launcher_icon|ic_launcher_round)\.(png|webp))$/.exec(
          line,
        );
      if (!item?.[2] || Number(item[1]) > 128 * 1024) return [];
      const rank = ["xhdpi", "hdpi", "xxhdpi", "mdpi", "xxxhdpi"].indexOf(item[3] ?? "");
      return [{ path: item[2], mime: item[4] === "png" ? "image/png" : "image/webp", rank: rank < 0 ? 6 : rank }];
    });
  const entry = candidates.sort((a, b) => a.rank - b.rank)[0];
  if (!entry) return;
  const bytes = await run(["exec-out", "unzip", "-p", apk, entry.path], 128 * 1024);
  const shape = inspectRasterHeader(bytes, entry.mime);
  if (!shape || shape.width > 512 || shape.height > 512) return;
  return { bytes, mime: entry.mime };
}

async function privateFile(root: string, rel: string, max: number) {
  const path = join(root, rel);
  if ((await realpath(path)) !== path) throw new Error("unavailable");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > max) throw new Error("unavailable");
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, info.size, 0);
    if (bytesRead !== info.size) throw new Error("unavailable");
    return bytes;
  } finally {
    await file.close();
  }
}

// The emulator owns this PNG and deletes it together with the snapshot.
// Never use a client path or follow a custom AVD directory outside this home.
export async function snapshotImage(home: string, avd: string, name: string, signal: AbortSignal) {
  if (!NativeSnapshotName.safeParse(name).success || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(avd)) return;
  const root = await realpath(home);
  const ini = await privateFile(root, `${avd}.ini`, 65536);
  const configured = /^path=(.+)$/m.exec(ini.toString())?.[1]?.trim();
  if (!configured || (await realpath(configured)) !== resolve(root, `${avd}.avd`)) return;
  const rel = `${avd}.avd/snapshots/${name}/screenshot.png`;
  const bytes = await privateFile(root, rel, 16 * 1024 * 1024);
  const shape = inspectRasterHeader(bytes, "image/png");
  if (!shape || shape.width * shape.height > 24 * 1024 * 1024 || bytes.readUInt32BE(0) !== 0x89504e47) return;
  signal.throwIfAborted();
  const image = await readImageThumbnail(root, rel, signal, 144, "ephemeral");
  if (image) return { bytes: image.bytes, mime: image.mime };
  if (bytes.length <= 512 * 1024) return { bytes, mime: "image/png" };
}
