import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeRead } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { appIcon, snapshotImage } from "./device-artwork.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XUKsAAAAASUVORK5CYII=",
  "base64",
);

it("limits icon reads to a user package, a literal base APK and a launcher bitmap", async () => {
  const apk = "/data/app/~~base==/dev.sample-A1/base.apk";
  const run = vi
    .fn()
    .mockResolvedValueOnce(Buffer.from(`package:/data/app/bad/base.apk=dev.sample.other\npackage:${apk}=dev.sample`))
    .mockResolvedValueOnce(
      Buffer.from(
        "  78  1981-01-01  01:01   res/drawable-hdpi-v4/ic_launcher.png\n  95  1981-01-01  01:01   res/mipmap-xhdpi-v4/ic_launcher.png",
      ),
    )
    .mockResolvedValueOnce(png);
  expect(await appIcon("dev.sample", run)).toEqual({ bytes: png, mime: "image/png" });
  expect(run.mock.calls[2]?.[0]).toEqual(["exec-out", "unzip", "-p", apk, "res/mipmap-xhdpi-v4/ic_launcher.png"]);
  for (const file of ["/data/app/name;base/base.apk", "/data/app/../base.apk", "/sdcard/app.apk"]) {
    const unsafe = vi.fn(async () => Buffer.from(`package:${file}=dev.sample`));
    expect(await appIcon("dev.sample", unsafe)).toBeUndefined();
    expect(unsafe).toHaveBeenCalledOnce();
  }
});
it("never follows redirected AVD images, accepts traversal or retains a deleted preview", async () => {
  const home = mkdtempSync(join(tmpdir(), "avd-preview-"));
  const avd = join(home, "Phone.avd");
  const dir = join(avd, "snapshots", "Demo");
  const path = join(dir, "screenshot.png");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, "Phone.ini"), `path=${avd}`);
    writeFileSync(path, png);
    const read = () => snapshotImage(home, "Phone", "Demo", new AbortController().signal);
    expect((await read())?.bytes).toEqual(png);
    rmSync(path);
    await expect(read()).rejects.toThrow();
    if (process.platform !== "win32") {
      writeFileSync(join(home, "other.png"), png);
      symlinkSync(join(home, "other.png"), path);
      await expect(read()).rejects.toThrow();
    }
    expect(
      NativeRead.safeParse({ id: "a", kind: "snapshotImage", avd: "Phone", name: "../Demo", savedAt: 1 }).success,
    ).toBe(false);
    expect(NativeRead.safeParse({ id: "a", kind: "appIcon", appId: "dev.sample", path: "private" }).success).toBe(
      false,
    );
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
