import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateRelayKey } from "@ramulus/relay-transport";

/** Loads or atomically creates the Host's persistent Ed25519 Relay key (`0o600`) in `<dataDir>/relay-key`. */
export async function loadOrCreateRelayKey(dir: string): Promise<string> {
  const file = join(dir, "relay-key");
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = await generateRelayKey();
  const stage = mkdtempSync(join(dir, ".relay-key-"));
  try {
    const staged = join(stage, "key");
    writeFileSync(staged, key.privateKey, { mode: 0o600 });
    renameSync(staged, file);
    return readFileSync(file, "utf8").trim();
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
