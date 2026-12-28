import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { PUBLIC_NPM_PACKAGES } from "../../release-channels.mjs";
import { target } from "../host/start.mjs";
import { distributionTarget, launcherCliEntries, launcherFiles, releaseAssets } from "../pack.mjs";
import { downloads, fetchAsset, installHost, releasesOrigin, validateAsset } from "./assets.mjs";
import { waitForForeground } from "./status.mjs";
import { nextFromChannels, nextRelease } from "./update.mjs";

const version = "0.2.0-beta.2";
const platform = "darwin-arm64";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus npm "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("doctor explains on-demand startup without masking service failures or fetching the Host", (t) => {
  const dir = fixture(t);
  const main = join(dir, "launcher/main.mjs");
  for (const folder of ["cli", "desktop", "host", "launcher"]) mkdirSync(join(dir, folder));
  for (const file of launcherFiles) {
    copyFileSync(join(import.meta.dirname, "..", file), join(dir, file));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ramulus-ai", version }));
  const name = target().name.replace("@ramulus-ai/", "ramulus-ai-");
  writeFileSync(join(dir, "assets.json"), JSON.stringify([{ name: `${name}-${version}.tgz` }]));
  writeFileSync(
    join(dir, "cli/main.mjs"),
    `import { appendFileSync } from "node:fs";
     appendFileSync(process.env.TEST_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
     console.log("service diagnosis");
     if (process.argv[3] === "status") process.exitCode = 17;`,
  );
  writeFileSync(
    join(dir, "cli/host-service.mjs"),
    "export const createCliStatusReader = env => async () => JSON.parse(env.TEST_STATUS);",
  );
  const calls = join(dir, "cli-calls.jsonl");
  function run(overrides, args = ["doctor"]) {
    const state = {
      baseUrl: `http://127.0.0.1:${args[0] === "--port" ? args[1] : "14317"}`,
      instance: { id: "instance", hostId: "host" },
      state: "absent",
      connection: "unreachable",
      startup: "allowed",
      diagnostics: { issue: "runtime_missing" },
      ...overrides,
    };
    return execFileSync(process.execPath, [main, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: {
        HOME: dir,
        USERPROFILE: dir,
        TMPDIR: dir,
        LANG: "en_US.UTF-8",
        TEST_CALLS: calls,
        TEST_STATUS: JSON.stringify(state),
      },
    });
  }
  assert.match(run({}, ["--help"]), /serve \[--virtual-desktop\]/);
  assert.throws(
    () => run({ state: "running", connection: "connected" }, ["serve", "--virtual-desktop"]),
    /Stop the running Host/,
  );
  assert.throws(() => run({}, ["setup", "--json", "--install"]), /setup \[--browser\]/);
  assert.throws(() => run({}, ["web", "--virtual-desktop"]), /web \[--pair\]/);
  assert.match(run({}), /ramulus-ai --port 14317 serve/);
  assert.match(run({}, ["--port", "15317", "doctor"]), /ramulus-ai --port 15317 serve/);
  assert.match(run({ state: "running", connection: "connected" }, ["project", "list"]), /service diagnosis/);
  assert.equal(readFileSync(calls, "utf8").trim(), JSON.stringify(["project", "list"]));
  assert.match(run({ baseUrl: null }, ["version"]), /service diagnosis/);
  assert.throws(
    () => run({ state: "running", connection: "connected", instance: null }, ["project", "list"]),
    /Cannot verify/,
  );
  assert.equal(existsSync(join(dir, ".ramulus-ai")), false);
  assert.match(run({ state: "unconfirmed" }), /service diagnosis/);
  assert.match(run({ startup: "suppressed" }), /service diagnosis/);
  assert.match(run({ diagnostics: { issue: "port_conflict_foreign" } }), /service diagnosis/);
  assert.match(run({}, ["doctor", "--json"]), /service diagnosis/);
});

async function stageStatus(t) {
  const dir = fixture(t);
  mkdirSync(join(dir, "cli"));
  mkdirSync(join(dir, "launcher"));
  for (const file of ["status.mjs", "assets.mjs"])
    copyFileSync(join(import.meta.dirname, file), join(dir, "launcher", file));
  const status = await import(pathToFileURL(join(dir, "launcher/status.mjs")).href);
  return { dir, ...status };
}

test("launcher status uses matching source and distribution entries and only falls back for a missing reader", async (t) => {
  const source = await import("../cli/host-service.mjs");
  const entry = await import(`../../../${launcherCliEntries["host-service"]}`);
  assert.equal(typeof source.createCliStatusReader, "function");
  assert.equal(source.createCliStatusReader, entry.createCliStatusReader);
  assert.ok(launcherFiles.includes("launcher/status.mjs"));

  const { dir, inspect } = await stageStatus(t);
  const calls = join(dir, "calls");
  const state = {
    state: "running",
    connection: "connected",
    baseUrl: "http://127.0.0.1:14317",
    instance: { id: "instance", hostId: "host" },
  };
  const env = { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEST_CALLS: calls, TEST_STATUS: JSON.stringify(state) };
  writeFileSync(
    join(dir, "cli/main.mjs"),
    `import { appendFileSync } from "node:fs";
     appendFileSync(process.env.TEST_CALLS, JSON.stringify(process.argv.slice(2)));
     console.log(process.env.TEST_STATUS);`,
  );
  assert.deepEqual(await inspect(env), state);
  const expected = JSON.stringify(["host", "status", "--json"]);
  assert.equal(readFileSync(calls, "utf8"), expected);
  writeFileSync(join(dir, "cli/host-service.mjs"), 'throw new Error("broken status reader");');
  await assert.rejects(inspect({ ...env }), /Cannot inspect|无法检查/);
  assert.equal(readFileSync(calls, "utf8"), expected);
});

test("launcher status passes the standalone deadline to the reader and clears it on success", async (t) => {
  const { dir, inspect } = await stageStatus(t);
  writeFileSync(
    join(dir, "cli/host-service.mjs"),
    `export const createCliStatusReader = env => signal => {
       env.started.resolve(signal);
       return env.state;
     };`,
  );
  const advance = startupClock(t);
  const { selected, ready } = foregroundFixture();
  const env = { ...selected.env, started: Promise.withResolvers(), state: new Promise(() => {}) };
  const timeout = assert.rejects(inspect(env), /Cannot inspect|无法检查/);
  const pending = await env.started.promise;
  assert.equal(pending.aborted, false);
  await advance(15_000);
  await timeout;
  assert.equal(pending.aborted, true);
  env.started = Promise.withResolvers();
  env.state = ready;
  assert.equal(await inspect(env), ready);
  await advance(15_000);
  assert.equal((await env.started.promise).aborted, false);
});

test("foreground exit reaps a pre-reader status CLI even if it ignores SIGTERM", async (t) => {
  const { dir, waitForForeground: wait } = await stageStatus(t);
  const marker = join(dir, "status.pid");
  writeFileSync(
    join(dir, "cli/main.mjs"),
    `import { writeFileSync } from "node:fs";
     process.on("SIGTERM", () => {});
     writeFileSync(process.env.MARKER, String(process.pid));
     setTimeout(() => {}, 5000);`,
  );
  const { selected } = foregroundFixture();
  const stopped = Promise.withResolvers();
  const env = { ...selected.env, MARKER: marker };
  const result = assert.rejects(wait({ ...selected, env, stopped: stopped.promise }), earlyExit);
  try {
    await t.waitFor(() => assert.ok(Number(readFileSync(marker, "utf8")) > 0));
  } finally {
    stopped.resolve(1);
  }
  await result;
  const pid = Number(readFileSync(marker, "utf8"));
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), { timeout: 1000 });
});

function asset(text, origin = downloads, prefix = "v") {
  const name = `ramulus-ai-${version}.tgz`;
  return {
    name,
    size: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
    url: `${origin}${prefix}${version}/${name}`,
  };
}

test("accepts only pinned first-party release assets and canonical filenames", () => {
  const item = asset("content");
  validateAsset(item);
  validateAsset(asset("content", releasesOrigin, "v"));
  validateAsset(asset("content", downloads, "npm-v"));
  validateAsset({ ...item, fallbackUrl: asset("content", releasesOrigin, "v").url });
  for (const data of [
    { name: "../app" },
    { url: item.url.replace("ramulus-ai/", "someone/") },
    { url: `${item.url}?other` },
    { fallbackUrl: "https://evil.invalid/v0.2.0-beta.2/ramulus-ai-0.2.0-beta.2.tgz" },
    { sha256: "abc" },
    { size: 0 },
  ]) {
    assert.throws(() => validateAsset({ ...item, ...data }));
  }
  assert.equal(existsSync(join(import.meta.dirname, "../desktop-assets.json")), false);
});

test("checks the actual bytes before use, repairs corrupted cache and never falls through to the network offline", async (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  const entry = asset("expected");
  const source = join(dir, entry.name);
  writeFileSync(source, "mismatch");
  await assert.rejects(fetchAsset(entry, cache, dir));
  writeFileSync(source, "expected");
  const file = await fetchAsset(entry, cache, dir);
  writeFileSync(file, "mismatch");
  assert.equal(readFileSync(await fetchAsset(entry, cache, dir), "utf8"), "expected");
  rmSync(source);
  assert.equal(await fetchAsset(entry, cache, dir), file);
});

test("rejects missing files and renamed platform packages, collects desktop installers dynamically, and recovers partial installs", async (t) => {
  const dir = fixture(t);
  const cache = join(dir, "cache");
  const desktopDir = join(dir, "desktop");
  mkdirSync(desktopDir);
  writeFileSync(join(desktopDir, `Ramulus-${version}-mac-arm64.dmg`), "dmg-fixture");

  const name = `@ramulus-ai/host-${platform}`;
  const tarballName = `ramulus-ai-host-${platform}-${version}.tgz`;
  const folder = join(dir, "package");
  function createPackage(pkg, privateArchive = true) {
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: pkg, version, private: privateArchive, bin: { "ramulus-host": "./start.mjs" } }),
    );
    execFileSync("tar", ["-czf", tarballName, "package"], { cwd: dir });
  }
  mkdirSync(folder);
  createPackage("@ramulus-ai/host-linux-x64-gnu");
  assert.throws(() => releaseAssets(dir, version, desktopDir), /metadata/);
  createPackage(name, false);
  assert.throws(() => releaseAssets(dir, version, desktopDir), /metadata/);
  createPackage(name);
  assert.throws(() => releaseAssets(dir, version, desktopDir), /Missing/);
  for (const file of [
    "start.mjs",
    "cli/main.mjs",
    "host/main.mjs",
    "host/supervisor.mjs",
    "host/web/index.html",
    "legal/dependencies.txt",
    "runtimes/manifest.json",
    "node_modules/node-pty/package.json",
    "node_modules/better-sqlite3/package.json",
  ]) {
    mkdirSync(join(folder, file, ".."), { recursive: true });
    writeFileSync(join(folder, file), "{}");
  }
  createPackage(name);
  const entries = releaseAssets(dir, version, desktopDir);
  const dmg = entries.find((a) => a.name.endsWith(".dmg"));
  assert.equal(dmg.url, `${downloads}v${version}/Ramulus-${version}-mac-arm64.dmg`);
  const entry = entries.find((a) => a.name.endsWith(".tgz"));
  assert.equal(entry.url, `${downloads}v${version}/ramulus-ai-host-${platform}-${version}.tgz`);
  await fetchAsset(entry, cache, dir);
  const dest = await installHost(entry, name, version, cache);
  rmSync(join(dest, "host/web/index.html"));
  await installHost(entry, name, version, cache);
  assert.equal(readFileSync(join(dest, "host/web/index.html"), "utf8"), "{}");

  if (process.platform === "win32") return;
  const linuxName = "@ramulus-ai/host-linux-arm64-gnu";
  const linuxArchive = `ramulus-ai-host-linux-arm64-gnu-${version}.tgz`;
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      name: linuxName,
      version,
      private: true,
      bin: { "ramulus-host": "./start.mjs" },
      files: ["bin", "virtual-desktop.mjs", "linux-setup.mjs"],
    }),
  );
  mkdirSync(join(folder, "bin"));
  writeFileSync(join(folder, "bin/ramulus-computer"), "driver", { mode: 0o755 });
  writeFileSync(join(folder, "virtual-desktop.mjs"), "helper");
  writeFileSync(join(folder, "linux-setup.mjs"), "setup");
  execFileSync("tar", ["-czf", linuxArchive, "package"], { cwd: dir });
  const linux = releaseAssets(dir, version).find((a) => a.name === linuxArchive);
  await fetchAsset(linux, cache, dir);
  const installed = await installHost(linux, linuxName, version, cache);
  for (const file of ["bin/ramulus-computer", "virtual-desktop.mjs", "linux-setup.mjs"]) {
    rmSync(join(installed, file));
    await installHost(linux, linuxName, version, cache);
    assert.ok(existsSync(join(installed, file)));
  }
});

test("update selects unified v* releases from channels.json and GitHub fallback while respecting channels", () => {
  const manifest = {
    schema: 1,
    channels: {
      stable: {
        version: "0.2.0",
        tag: "v0.2.0",
        npm: {
          version: "0.2.0",
          distTag: "latest",
          archives: {
            "ramulus-ai": {
              name: "ramulus-ai-0.2.0.tgz",
              size: 10,
              sha256: "a".repeat(64),
              url: `${downloads}v0.2.0/ramulus-ai-0.2.0.tgz`,
            },
          },
        },
      },
      beta: {
        version: "0.3.0-beta.1",
        tag: "v0.3.0-beta.1",
        npm: {
          version: "0.3.0-beta.1",
          distTag: "beta",
          archives: {
            "ramulus-ai": {
              name: "ramulus-ai-0.3.0-beta.1.tgz",
              size: 10,
              sha256: "b".repeat(64),
              url: `${releasesOrigin}v0.3.0-beta.1/ramulus-ai-0.3.0-beta.1.tgz`,
            },
          },
        },
      },
    },
  };
  assert.equal(nextFromChannels(manifest, "0.1.0", "ramulus-ai").version, "0.2.0");
  assert.equal(nextFromChannels(manifest, "0.2.0", "ramulus-ai"), null);
  assert.equal(nextFromChannels(manifest, "0.2.0-beta.2", "ramulus-ai").version, "0.3.0-beta.1");

  function release(v, prefix = "v") {
    const name = `ramulus-ai-${v}.tgz`;
    const tag = `${prefix}${v}`;
    return {
      tag_name: tag,
      immutable: true,
      prerelease: v.includes("-beta."),
      assets: [
        {
          name,
          size: 10,
          digest: `sha256:${"a".repeat(64)}`,
          browser_download_url: `${downloads}${tag}/${name}`,
        },
      ],
    };
  }
  const list = [
    { ...release("9.0.0"), immutable: false },
    { ...release("8.0.0"), draft: true },
    release("0.2.0-beta.9", "npm-v"),
    release("0.2.0-beta.10", "v"),
  ];
  assert.match(nextRelease(list, version, "ramulus-ai").name, /beta\.10/);
  assert.equal(nextRelease(list, "0.1.0", "ramulus-ai"), null);
  list.push(release("0.2.0", "v"));
  assert.equal(nextRelease(list, version, "ramulus-ai").name, "ramulus-ai-0.2.0.tgz");
  assert.equal(nextRelease(list, "0.2.0", "ramulus-ai"), null);
});

test("only the unified launcher and developer tools can enter public npm publishing", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../../../.github/workflows/post-release.yml"), "utf8");
  for (const name of PUBLIC_NPM_PACKAGES) {
    assert.ok(workflow.includes(name), `post-release.yml should verify ${name}`);
  }
  const publishConfig = { access: "public" };
  for (const name of PUBLIC_NPM_PACKAGES) {
    assert.equal(distributionTarget({ name, publishConfig }), "npm");
    assert.throws(() => distributionTarget({ name, private: true }));
  }
  for (const name of ["@ramulus-ai/host", "@ramulus-ai/host-linux-arm64-gnu", "@ramulus-ai/host-darwin-arm64"]) {
    assert.equal(distributionTarget({ name, private: true }), "github");
    assert.throws(() => distributionTarget({ name, publishConfig }));
    assert.throws(() => distributionTarget({ name, publishConfig, private: true }));
  }
  assert.throws(() => distributionTarget({ name: "@ramulus-ai/unknown", publishConfig }));
});

const wrongHost = /Cannot verify|无法验证/;
const earlyExit = /exited before startup|在启动完成前退出/;
const startupTimeout = /startup timed out|启动超时/;

function foregroundFixture() {
  const selected = {
    env: { RAMULUS_HOST_URL: "http://127.0.0.1:14317" },
    home: "standalone",
    pid: 42,
    stopped: new Promise(() => {}),
  };
  const ready = {
    state: "running",
    connection: "connected",
    baseUrl: selected.env.RAMULUS_HOST_URL,
    home: selected.home,
    instance: { hostId: "host", id: "instance", pid: 42 },
  };
  return { selected, ready };
}

test("foreground probes back off within a single deadline and validate the intended instance", async (t) => {
  const advance = startupClock(t);
  const { selected, ready } = foregroundFixture();
  let probes = 0;
  const result = waitForForeground(selected, async () => {
    probes++;
    return probes === 1 ? { ...ready, state: "absent", connection: "unreachable", instance: null } : ready;
  });
  await advance(100);
  await advance(199);
  assert.equal(probes, 1);
  await advance(1);
  assert.equal(probes, 2);
  assert.equal(await result, ready);
  for (const change of [
    { home: "other" },
    { baseUrl: "http://127.0.0.1:15317" },
    { state: "unconfirmed", connection: "unreachable" },
    { startup: "suppressed" },
    { operation: { settled: false } },
    { state: "cleanup_failed" },
    { instance: { ...ready.instance, hostId: "" } },
    { instance: { ...ready.instance, id: "" } },
    { instance: { ...ready.instance, pid: null } },
    { instance: { ...ready.instance, pid: 99 } },
    { instance: { ...ready.instance, managed: true } },
  ]) {
    const rejected = assert.rejects(
      waitForForeground(selected, async () => ({ ...ready, ...change })),
      wrongHost,
    );
    await advance(100);
    await rejected;
  }
  await assert.rejects(waitForForeground({ ...selected, stopped: Promise.resolve(1) }, assert.fail), earlyExit);
  const timeout = assert.rejects(
    waitForForeground(selected, () => new Promise(() => {}), 200),
    startupTimeout,
  );
  await advance(100);
  await advance(100);
  await timeout;
});

function startupClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test("foreground waits out initialization and authenticates a PID-less Host only after the child binds", async (t) => {
  const advance = startupClock(t);
  const { selected, ready } = foregroundFixture();
  const stdout = new PassThrough();
  const authenticated = { ...ready, instance: { ...ready.instance, pid: null, managed: false } };
  const pending = { ...ready, state: "unconfirmed", connection: "unreachable", instance: null };
  let calls = 0;
  const result = waitForForeground({ ...selected, stdout }, async () => {
    calls++;
    if (calls === 1) return { ...pending, diagnostics: { issue: "unresponsive" } };
    if (calls === 2)
      return { ...pending, diagnostics: { issue: "port_conflict_foreign", occupant: { pid: selected.pid } } };
    return authenticated;
  });
  stdout.write("initializing\nRamulus Nightly Host 此电脑 listening on http://127.");
  await advance(18_000);
  assert.equal(calls, 0);
  stdout.write("0.0.1:14317\r\nData: private\n");
  await advance(0);
  assert.equal(calls, 1);
  await advance(100);
  await advance(200);
  assert.equal(calls, 3);
  assert.equal(await result, authenticated);
  assert.equal(stdout.listenerCount("data"), 0);
  assert.equal(stdout.readableFlowing, true);
});

test("foreground rejects another listener even when the home matches", async (t) => {
  const advance = startupClock(t);
  const { selected, ready } = foregroundFixture();
  const stdout = new PassThrough();
  const wrongPort = assert.rejects(waitForForeground({ ...selected, stdout }, assert.fail), wrongHost);
  stdout.write("Ramulus Host This Mac listening on http://127.0.0.1:15317\n");
  await wrongPort;
  for (const diagnostics of [
    { issue: "port_conflict_foreign" },
    { issue: "port_conflict_ramulus" },
    { issue: "stale_lock", occupant: { pid: 99, sameHome: true } },
    { issue: "unresponsive", occupant: { pid: 99 } },
  ]) {
    const conflict = assert.rejects(
      waitForForeground(selected, async () => ({
        ...ready,
        connection: "unreachable",
        state: "unconfirmed",
        instance: null,
        diagnostics,
      })),
      wrongHost,
    );
    await advance(100);
    await conflict;
  }
});

test("foreground exit and timeout cancel both the listener wait and an in-flight probe within one budget", async (t) => {
  const advance = startupClock(t);
  const { selected } = foregroundFixture();
  for (const bound of [false, true]) {
    for (const exit of [false, true]) {
      const stdout = new PassThrough();
      const stopped = Promise.withResolvers();
      let active;
      const result = waitForForeground({ ...selected, stdout, stopped: stopped.promise }, (_, signal) => {
        active = signal;
        return new Promise(() => {});
      });
      const rejected = assert.rejects(result, exit ? earlyExit : startupTimeout);
      await advance(19_800);
      if (bound) {
        stdout.write(`Ramulus Host This Mac listening on ${selected.env.RAMULUS_HOST_URL}\n`);
        await advance(0);
        await advance(100);
        assert.equal(active?.aborted, false);
      }
      if (exit) {
        stopped.resolve(1);
        await advance(0);
      } else await advance(bound ? 100 : 200);
      await rejected;
      assert.equal(stdout.listenerCount("data"), 0);
      if (bound) assert.equal(active.aborted, true);
      else assert.equal(active, undefined);
    }
  }
});

test("foreground exit and deadline still win while a successful reader is closing", async (t) => {
  const { dir, waitForForeground: wait } = await stageStatus(t);
  const { selected, ready } = foregroundFixture();
  writeFileSync(
    join(dir, "cli/host-service.mjs"),
    `export const createCliStatusReader = () => async () => (${JSON.stringify(ready)});`,
  );
  const advance = startupClock(t);
  const terminate = Worker.prototype.terminate;
  for (const exit of [true, false]) {
    const closing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    const mock = t.mock.method(Worker.prototype, "terminate", function () {
      const cleanup = terminate.call(this);
      closing.resolve();
      return cleanup.then(() => release.promise);
    });
    try {
      const stdout = new PassThrough();
      const result = wait({ ...selected, stdout, stopped: stopped.promise });
      stdout.write(`Ramulus Host This Mac listening on ${ready.baseUrl}\n`);
      await Promise.race([closing.promise, result]);
      const rejected = assert.rejects(result, exit ? earlyExit : startupTimeout);
      if (exit) stopped.resolve(1);
      await advance(exit ? 0 : 20_000);
      release.resolve();
      await rejected;
      assert.equal(mock.mock.callCount(), 1);
    } finally {
      release.resolve();
      mock.mock.restore();
    }
  }
});

test("foreground exit and timeout close the real CLI observation without cancelling a parallel reader", async (t) => {
  const home = fixture(t);
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const advance = startupClock(t);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { RAMULUS_HOME: home, RAMULUS_HOST_URL: origin, RAMULUS_HOST_ENTRY: join(home, "missing.mjs") };
  async function start() {
    const stdout = new PassThrough();
    const stopped = Promise.withResolvers();
    const request = once(server, "request", { signal: AbortSignal.timeout(5000) });
    const result = waitForForeground({ env, home, pid: 42, stdout, stopped: stopped.promise });
    t.after(() => stopped.resolve(1));
    stdout.write(`Ramulus Host This Mac listening on ${origin}\n`);
    const [incoming, response] = await Promise.race([request, result]);
    assert.match(incoming.url, /^\/_ramulus\/local-observation\?nonce=/);
    return { stopped, result, response };
  }

  // Hold both responses open, well inside the observation's own 1500 ms timeout.
  const first = await start();
  const second = await start();
  async function cancel(pending, exit) {
    const closed = once(pending.response, "close", { signal: AbortSignal.timeout(1000) });
    const rejected = assert.rejects(pending.result, exit ? earlyExit : startupTimeout);
    if (exit) pending.stopped.resolve(1);
    else await advance(20_000);
    await Promise.all([rejected, closed]);
  }
  await cancel(first, true);
  assert.equal(second.response.destroyed, false);
  await cancel(second, false);
});
