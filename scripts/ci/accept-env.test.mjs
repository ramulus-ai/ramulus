import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cleanupIsolatedComputerSockets } from "../accept-computer-sockets.ts";

const harness = fileURLToPath(new URL("../accept-env.ts", import.meta.url));
const unix = { skip: process.platform === "win32" };

function fixture(t, computer = "isolated") {
  const root = mkdtempSync(join(tmpdir(), "accept-sockets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "a".repeat(100));
  const name = "isolated";
  const rootDir = join(base, name);
  const homeDir = join(rootDir, "home");
  const desktop = join(homeDir, "desktop");
  mkdirSync(desktop, { recursive: true });
  const hash = createHash("sha256").update(desktop).digest("hex").slice(0, 12);
  const control = `/tmp/rc-${hash}.sock`;
  const media = `/tmp/rc-${hash}-m.sock`;
  for (const path of [control, media]) {
    assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
    t.after(() => rmSync(path, { force: true }));
  }
  const state = { name, computer, rootDir, homeDir, createdAt: Date.now() - 1000 };
  async function down(...flags) {
    writeFileSync(join(rootDir, "accept-state.json"), JSON.stringify(state));
    const args = [harness, "down", "--root", base, "--name", name, "--json", ...flags];
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 10_000 });
    assert.deepEqual(JSON.parse(stdout).stopped, [name]);
  }
  return { control, media, rootDir, state, down };
}

function abandon(path) {
  // A killed daemon leaves a bound path behind without a listener.
  execFileSync(
    process.execPath,
    ["-e", 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', path],
    { timeout: 5000 },
  );
  assert.ok(lstatSync(path).isSocket());
}

test("accept:env removes abandoned external Computer endpoints even when retaining logs", unix, async (t) => {
  const { control, media, rootDir, down } = fixture(t);
  abandon(control);
  abandon(media);
  mkdirSync(join(rootDir, "logs"));
  await down("--keep-artifacts");
  assert.ok(existsSync(join(rootDir, "logs")));
  assert.ok(!existsSync(control));
  assert.ok(!existsSync(media));
});

test("accept:env keeps a live listener and removes only its stale sibling", unix, async (t) => {
  const { control, media, down } = fixture(t);
  const listener = createServer((connection) => connection.end());
  t.after(() => listener.close());
  await new Promise((resolve, reject) => listener.once("error", reject).listen(control, resolve));
  abandon(media);
  await down();
  assert.ok(lstatSync(control).isSocket());
  assert.ok(!existsSync(media));
});

test("accept:env preserves a socket replaced during the asynchronous probe", unix, async (t) => {
  const { control, media, state } = fixture(t);
  abandon(control);
  abandon(media);
  const replacement = lstatSync(media, { bigint: true }).ino;
  const pending = cleanupIsolatedComputerSockets(state.homeDir, state.createdAt);
  renameSync(media, control);
  await pending;
  assert.equal(lstatSync(control, { bigint: true }).ino, replacement);
});

test("accept:env confines cleanup to the current environment", unix, async (t) => {
  const current = fixture(t);
  const sibling = fixture(t);
  abandon(current.control);
  abandon(sibling.control);
  await current.down();
  assert.ok(!existsSync(current.control));
  assert.ok(lstatSync(sibling.control).isSocket());
});

test("accept:env ignores regular files and symlinks at the fallback paths", unix, async (t) => {
  const { control, media, down } = fixture(t);
  writeFileSync(control, "keep", { flag: "wx" });
  symlinkSync(control, media);
  await down();
  assert.equal(readFileSync(control, "utf8"), "keep");
  assert.ok(lstatSync(media).isSymbolicLink());
});

test("accept:env leaves older sockets and disabled Computer environments alone", unix, async (t) => {
  for (const mode of ["off", "isolated"]) {
    const { control, state, down } = fixture(t, mode);
    abandon(control);
    if (mode === "isolated") state.createdAt = Date.now() + 1000;
    await down();
    assert.ok(lstatSync(control).isSocket());
  }
});
