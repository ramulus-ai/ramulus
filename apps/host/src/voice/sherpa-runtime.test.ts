import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { extractTarArchive } from "./sherpa-runtime.ts";

it.each([
  ["bz2", "-cjf"],
  ["gz", "-czf"],
])("extracts a downloaded %s voice archive from its staging filename", async (extension, flag) => {
  const dir = mkdtempSync(join(tmpdir(), "voice-archive-"));
  try {
    const archive = join(dir, `model.tar.${extension}.part`);
    writeFileSync(join(dir, "tokens.txt"), "hello");
    execFileSync("tar", [flag, archive, "-C", dir, "tokens.txt"]);
    await extractTarArchive(archive, join(dir, "stage"));
    expect(readFileSync(join(dir, "stage", "tokens.txt"), "utf8")).toBe("hello");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
