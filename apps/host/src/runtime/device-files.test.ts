import { createHash, randomUUID } from "node:crypto";
import { NativeFileName, type NativeResult, type NativeUpload } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { type DeviceFileCommand, downloadFile, listFiles, uploadFile } from "./device-files.ts";

const file = Buffer.from("test\0contents");
const digest = createHash("sha256").update(file).digest("hex");
const input: NativeUpload = {
  instance: randomUUID(),
  commandId: `c-${randomUUID()}`,
  id: "android:3:emulator-5560",
  avd: "Phone",
  name: "图例 1.bin",
  digest,
};
function receipt(): NativeResult {
  return { instance: input.instance, commandId: input.commandId, state: "running" };
}
const checksum = Buffer.from(`${digest}  ./test\n`);
it("lists literal file names, rejects paths and ignores unsupported rows", async () => {
  for (const path of ["..", "/test", "../file", "a\\b", "a\n", "a'", "a;ls", "b$(ls)", "c.txt ", ".ramulus-file.part"])
    expect(NativeFileName.safeParse(path).success).toBe(false);
  expect(
    await listFiles(
      async () => Buffer.from("3 ./图例 1.bin\0" + "2 ./nested/row\0" + "0 ./.temp\0"),
      new AbortController().signal,
    ),
  ).toEqual({ files: [{ name: input.name, size: 3 }] });
});
it("checks bytes on both sides of rename and never overwrites without consent", async () => {
  const run = vi.fn<DeviceFileCommand>(async (script) =>
    script.includes("sha256sum") ? checksum : Buffer.from("moved\n"),
  );
  expect(await uploadFile(run, input, file, receipt(), new AbortController().signal)).toBe("ok");
  expect(run.mock.calls[0]?.[1]?.stdin).toBe(file);
  expect(run.mock.calls[2]?.[0]).toContain("mv -nT");
  expect(run.mock.calls.filter(([cmd]) => cmd.includes("sha256sum"))).toHaveLength(2);
  run.mockClear();
  const conflict = vi.fn<DeviceFileCommand>(async (script) =>
    script.includes("sha256sum") ? checksum : Buffer.from("conflict"),
  );
  expect(await uploadFile(conflict, input, file, receipt(), new AbortController().signal)).toBe("conflict");
  expect(conflict.mock.calls.at(-1)?.[0]).toMatch(/^rm -f '\.\/.ramulus-/);
  expect(await uploadFile(run, { ...input, replace: true }, file, receipt(), new AbortController().signal)).toBe("ok");
  expect(run.mock.calls[2]?.[0]).toContain("mv -T");
});
it("cleans staged files when cancelled, and rejects a changed export or damaged upload", async () => {
  const controller = new AbortController();
  const run = vi.fn<DeviceFileCommand>(async (script) => {
    if (script.startsWith("set")) controller.abort();
    return checksum;
  });
  const result = receipt();
  expect(await uploadFile(run, input, file, result, controller.signal)).toBe("failed");
  expect(result.transfer).toBe("cancelled");
  expect(run.mock.calls.some(([cmd]) => cmd.includes("mv "))).toBe(false);
  expect(run.mock.calls.at(-1)?.[0]).toMatch(/^rm -f /);
  const signal = new AbortController().signal;
  const damaged = vi.fn<DeviceFileCommand>(async () => Buffer.from("damaged"));
  expect(await uploadFile(damaged, input, Buffer.from("x"), receipt(), signal)).toBe("failed");
  expect(damaged).not.toHaveBeenCalled();
  await expect(downloadFile(run, input.name, signal)).rejects.toThrow("invalid");
  expect(
    (await downloadFile(async (script) => (script.includes("sha256sum") ? checksum : file), input.name, signal)).bytes,
  ).toEqual(file);
});
