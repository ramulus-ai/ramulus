import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { assetUrl, expectedAssets, nightlyAppId } from "../../infra/releases-worker/nightly.mjs";
import { envelope, shellCommand, testEnv } from "./smoke-windows-cli.mjs";
import { rendererSocket, saveInstaller, scanStartupLogs, selectInstaller } from "./smoke-windows-desktop.mjs";
import { phases, readReport, recorder } from "./windows-report.mjs";

const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
const yaml = (path) => parse(readFileSync(new URL(`../../.github/${path}.yml`, import.meta.url), "utf8"));
const bytes = Buffer.from("fixture");
const harnessSha = "a".repeat(40);

function fixture() {
  const manifest = {
    schema: 1,
    channel: "nightly",
    version: "1.2.3-nightly.42",
    sha: "b".repeat(40),
    appId: nightlyAppId,
    builtAt: new Date(0).toISOString(),
    summary: "fixture",
    standalone: false,
    android: false,
    regressionRunId: 1,
    regressionAttempt: 1,
    packagingRunId: 2,
    packagingAttempt: 1,
    desktopHostProtocol: 1,
    signing: { mac: true, win: false, android: false },
  };
  manifest.assets = [...expectedAssets(manifest).values()].map((asset) => ({
    ...asset,
    url: assetUrl(manifest.version, asset.name),
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("base64"),
  }));
  return manifest;
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "windows-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("only the expected Windows installer is selected from a complete official manifest", () => {
  const manifest = fixture();
  const { asset } = selectInstaller(manifest);
  assert.equal(asset.name, "Ramulus-Nightly-1.2.3-nightly.42-win-x64.exe");
  asset.url = "https://example.invalid/installer.exe";
  assert.throws(() => selectInstaller(manifest));
  assert.throws(() => selectInstaller({ ...manifest, assets: manifest.assets.filter((a) => a !== asset) }));
});

test("download checks size and bytes before any installer can run", async (t) => {
  const dir = scratch(t);
  const { asset } = selectInstaller(fixture());
  await saveInstaller(asset, [bytes.subarray(0, 1), bytes.subarray(1)], join(dir, "ok"));
  assert.deepEqual(readFileSync(join(dir, "ok")), bytes);
  for (const data of ["fixture!", "short", "Fixture"]) {
    await assert.rejects(saveInstaller(asset, [Buffer.from(data)], join(dir, data)), /digest/);
  }
});

test("cmd.exe uses a single verbatim command and PowerShell receives literal UTF-16 arguments", () => {
  const args = ["workspace", "read", "--path", "中文 (1)'s.txt", "--json"];
  const name = "ramulus-nightly.cmd";
  const [, cmd] = shellCommand("cmd.exe", name, args);
  assert.deepEqual(cmd.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.equal(cmd[4], `ramulus-nightly.cmd "workspace" "read" "--path" "中文 (1)'s.txt" "--json"`);
  for (const arg of ['"', "%USERPROFILE%", "a&b", "!\n", "a|b"]) {
    assert.throws(() => shellCommand("cmd.exe", name, [arg]));
  }
  for (const shell of ["powershell.exe", "pwsh.exe"]) {
    const [, argv] = shellCommand(shell, name, args);
    const script = Buffer.from(argv.at(-1), "base64").toString("utf16le");
    assert.ok(script.includes("'中文 (1)''s.txt'") && script.endsWith("exit $LASTEXITCODE"));
  }
  assert.throws(() => shellCommand("cmd.exe", "untrusted.cmd", []));
  for (const bare of ["ramulus", "ramulus-nightly"]) {
    assert.equal(shellCommand("cmd.exe", bare, args)[1][4].split(" ")[0], bare);
    const ps = shellCommand("powershell.exe", bare, args)[1].at(-1);
    assert.ok(Buffer.from(ps, "base64").toString("utf16le").includes(`& ${bare} `));
  }
  assert.throws(() => shellCommand("cmd.exe", "ramulus.exe", []));
});

test("test children drop Agent, Electron, CI and provider credentials even with mixed-case keys", () => {
  const env = testEnv("sandbox", {
    Path: "bin",
    SystemRoot: "system",
    Ramulus_Agent_Token: "private",
    ELECTRON_RUN_AS_NODE: "1",
    ACTIONS_RUNTIME_TOKEN: "private",
    GITHUB_ENV: "private",
    OPENAI_API_KEY: "private",
    NODE_OPTIONS: "private",
  });
  assert.ok(!JSON.stringify(env).includes("private"));
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.SystemRoot, "system");
  assert.ok(env.PATH.endsWith("bin"));
});

test("CLI status, complete JSON and error code must agree, including an unknown outcome", () => {
  const stdout = JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "outcome_unknown" } });
  assert.throws(() => envelope({ status: 6, stdout }));
  assert.throws(() => envelope({ status: 0, stdout }));
  assert.throws(() => envelope({ status: 3, stdout }, 3, "operator_required"));
  assert.throws(() => envelope({ status: 0, stdout: "log\n{}" }), /single JSON/);
  assert.throws(() => envelope({ status: 0, stdout: '{"schemaVersion":2,"ok":true,"data":{}}' }));
  assert.deepEqual(envelope({ status: 0, stdout: '{"schemaVersion":1,"ok":true,"data":{"id":1}}' }), { id: 1 });
});

test("native CDP stays on this installed file renderer and its loopback port", (t) => {
  const dir = scratch(t);
  const url = pathToFileURL(join(dir, "resources/app.asar/out/renderer/index.html")).href;
  const webSocketDebuggerUrl = "ws://127.0.0.1:4567/devtools/page/ABCD";
  const target = { type: "page", url, webSocketDebuggerUrl };
  assert.equal(rendererSocket([target], dir, 4567).href, webSocketDebuggerUrl);
  assert.equal(rendererSocket([target], join(dir, "other"), 4567), null);
  assert.equal(rendererSocket([{ ...target, type: "worker" }], dir, 4567), null);
  assert.throws(() => rendererSocket([target], dir, 4568));
});

const run = {
  id: 42,
  run_attempt: 2,
  status: "completed",
  conclusion: "success",
  head_sha: harnessSha,
  path: ".github/workflows/windows-installed.yml",
  event: "schedule",
  head_branch: "main",
  repository: { full_name: "ramulus-ai/ramulus" },
};
const env = { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: harnessSha };

test("startup checks require managed Host logs, keeping only known diagnostic categories", async (t) => {
  const dir = scratch(t);
  const log = recorder(dir, env);
  const service = join(dir, "home", "host-service");
  mkdirSync(service, { recursive: true });
  writeFileSync(join(dir, "electron.log"), "secret-path ERR_DLOPEN_FAILED");
  writeFileSync(join(service, "host.log"), "secret-token SQLITE_BUSY");
  await assert.rejects(scanStartupLogs(dir, log.startup));
  writeFileSync(join(service, "supervisor.log"), "EADDRINUSE");
  await scanStartupLogs(dir, log.startup);
  const raw = readFileSync(join(dir, "report.json"), "utf8");
  assert.ok(!raw.includes("secret"));
  assert.deepEqual(JSON.parse(raw).startup.sort(), ["nativeModule", "port", "storage"]);
});

test("failed checks and cleanup survive interrupted runs without publishing raw errors", async (t) => {
  const dir = scratch(t);
  const log = recorder(dir, env);
  log.startup("secret-message ERR_DLOPEN_FAILED SQLITE_CANTOPEN");
  await assert.rejects(
    log.step("manifest", () => {
      throw new Error("secret-message");
    }),
  );
  await log.step("cleanup", () => {});
  assert.throws(log.finish);
  const raw = readFileSync(join(dir, "report.json"), "utf8");
  assert.ok(!raw.includes("secret-message"));
  const report = JSON.parse(raw);
  assert.equal(report.ok, false);
  assert.deepEqual(report.startup, ["nativeModule", "storage"]);
  assert.deepEqual(
    report.checks.map((c) => c.status),
    ["failed", "passed"],
  );
});

test("the collector separates the product revision and requires the exact completed workflow attempt", async (t) => {
  const dir = scratch(t);
  const log = recorder(dir, env);
  const png = readFileSync(new URL("../../design/assets/brand/ramulus-app-nightly-512.png", import.meta.url));
  for (const phase of phases) {
    await log.step(phase, () => {
      if (phase === "manifest") return selectInstaller(fixture());
      if (phase === "screenshot") return png;
    });
  }
  log.finish();
  assert.deepEqual(readFileSync(join(dir, "workbench.png")), png);
  const report = { ...JSON.parse(readFileSync(join(dir, "report.json"), "utf8")), os: "10.0.26100", arch: "x64" };
  const checked = readReport({ ...report, token: "private" }, run, png);
  assert.ok(checked.ok && !("token" in checked));
  assert.equal(checked.screenshot.width, 512);
  assert.equal(readReport(report, run).ok, false);
  assert.throws(() => readReport(report, run, png.subarray(0, -4)));
  const mismatch = Buffer.from(png);
  mismatch[40] ^= 1;
  assert.throws(() => readReport(report, run, mismatch));
  assert.notEqual(checked.harnessSha, checked.product.sha);
  for (const change of [
    { run_attempt: 1 },
    { head_sha: checked.product.sha },
    { event: "pull_request" },
    { path: "other" },
  ]) {
    assert.throws(() => readReport(report, { ...run, ...change }));
  }
  assert.equal(readReport(report, { ...run, conclusion: "failure" }, png).ok, false);
  assert.equal(readReport({ ...report, checks: report.checks.slice(1) }, run, png).ok, false);
  assert.equal(readReport({ ...report, product: null }, run, png).ok, false);
});

test("failure screenshots preserve the failed phase and never overwrite earlier evidence", async (t) => {
  const dir = scratch(t);
  const log = recorder(dir, env);
  const png = readFileSync(new URL("../../design/assets/brand/ramulus-app-nightly-512.png", import.meta.url));
  await assert.rejects(
    log.step("host", async () => {
      throw new Error("timeout");
    }),
  );
  log.startup("private-path Local Host supervisor did not start. Initial file navigation failed after retry");
  log.screenshot(png);
  log.screenshot(Buffer.from("ignored"));
  const raw = readFileSync(join(dir, "report.json"), "utf8");
  assert.ok(!raw.includes("private-path"));
  const result = readReport(
    { ...JSON.parse(raw), os: "10.0.26100", arch: "x64" },
    { ...run, conclusion: "failure" },
    png,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.startup, ["supervisor", "navigation"]);
  assert.equal(result.checks[0].reason, "timeout");
  assert.equal(result.screenshot.width, 512);
  assert.deepEqual(readFileSync(join(dir, "workbench.png")), png);
});

test("installed smoke is separate from publication and uploads only the two declared files", () => {
  const workflow = yaml("workflows/windows-installed");
  assert.deepEqual(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const job = workflow.jobs.installed;
  assert.match(job.if, /refs\/heads\/main/);
  assert.equal(job["runs-on"], "windows-latest");
  assert.ok(!JSON.stringify(job).includes("secrets."));
  assert.equal(job.steps[0].with["persist-credentials"], false);
  const upload = job.steps.at(-1);
  assert.equal(upload.if, "always()");
  assert.deepEqual(
    upload.with.path
      .trim()
      .split("\n")
      .map((s) => s.split("/").at(-1)),
    ["report.json", "workbench.png"],
  );
  assert.ok(
    yaml("workflows/ci-platform").jobs.windows.steps.some((s) => s.run === "node scripts/ci/smoke-windows-cli.mjs"),
  );
});

test("bug reports distinguish OS, build, CPU and installation while feature context stays optional", () => {
  const { body } = yaml("ISSUE_TEMPLATE/bug_report");
  const fields = new Map(body.map((field) => [field.id, field]));
  assert.equal(body.length, fields.size);
  for (const id of ["surface", "version", "channel", "installation", "os", "os_version", "architecture"]) {
    assert.equal(fields.get(id).validations.required, true, id);
  }
  assert.equal(fields.get("surface").attributes.multiple, true);
  assert.ok(fields.get("surface").attributes.options.includes("CLI"));
  for (const os of ["Windows", "Windows Server", "WSL"]) assert.ok(fields.get("os").attributes.options.includes(os));
  assert.ok(fields.has("remote") && fields.has("cli"));
  const feature = yaml("ISSUE_TEMPLATE/feature_request").body.find((field) => field.id === "environment");
  assert.ok(feature && !feature.validations?.required);
});
