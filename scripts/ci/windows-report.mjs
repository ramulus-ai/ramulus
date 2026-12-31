// A checkpoint after each phase keeps the last known state if the runner times out.
// Public artifacts must never contain exception messages, CLI output, credentials or profile paths.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { nightlyParts } from "../../infra/releases-worker/nightly.mjs";

const repository = "ramulus-ai/ramulus";
export const phases = [
  "manifest",
  "download",
  "install",
  "launch",
  "window",
  "renderer",
  "host",
  "startup-logs",
  "screenshot",
  "launcher",
  "exit-codes",
  "ownership",
  "install-cli",
  "bundled-runtime",
  "unicode-workspace",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "git-diff",
  "terminal-open",
  "terminal-resize",
  "terminal-io",
  "terminal-timeout",
  "terminal-signal",
  "terminal-close",
  "uninstall-cli",
  "shutdown",
  "uninstall",
  "cleanup",
];
const startupPatterns = {
  port: /EADDRINUSE/i,
  permission: /\b(EACCES|EPERM)\b/i,
  nativeModule: /ERR_DLOPEN_FAILED|NODE_MODULE_VERSION/i,
  storage: /SQLITE_(?:BUSY|CANTOPEN|CORRUPT|IOERR|FULL)/i,
  crash: /uncaught exception|render-process-gone|\bFATAL:/i,
  supervisor: /Local Host supervisor (?:did not start|exited)/i,
  navigation: /Initial file navigation failed after retry/i,
  renderer: /Workbench renderer reported errors/i,
};
const diagnostics = ["timeout", "missing", "assertion", "process", "http", "digest", "renderer", "other"];

export function screenshotInfo(png) {
  assert.ok(png.length >= 45 && png.length <= 12 * 1024 * 1024);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  assert.equal(png.toString("ascii", png.length - 8, png.length - 4), "IEND");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.ok(width > 300 && height > 200);
  return { width, height, sha256: createHash("sha256").update(png).digest("hex") };
}

export function recorder(dir, env = process.env) {
  const report = {
    schema: 1,
    run: Number(env.GITHUB_RUN_ID),
    attempt: Number(env.GITHUB_RUN_ATTEMPT),
    harnessSha: env.GITHUB_SHA,
    os: release(),
    arch: process.arch,
    node: process.version,
    product: null,
    screenshot: null,
    startup: [],
    checks: [],
    ok: false,
  };
  function save() {
    const file = join(dir, "report.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(report, null, 2));
    renameSync(`${file}.tmp`, file);
  }
  function screenshot(png) {
    if (report.screenshot) return;
    const info = screenshotInfo(png);
    writeFileSync(join(dir, "workbench.png"), png, { flag: "wx" });
    report.screenshot = info;
    save();
  }
  save();
  return {
    screenshot,
    startup(chunk) {
      for (const [key, pattern] of Object.entries(startupPatterns)) {
        if (!report.startup.includes(key) && pattern.test(chunk)) {
          report.startup.push(key);
          save();
        }
      }
    },
    async step(name, fn) {
      assert.ok(phases.includes(name));
      const start = Date.now();
      const entry = { name, status: "running", ms: 0 };
      report.checks.push(entry);
      save();
      try {
        const value = await fn();
        if (name === "manifest") {
          const { version, sha, asset } = value;
          report.product = { version, sha, sha256: asset.sha256, size: asset.size, signing: asset.signing };
        }
        if (name === "screenshot") screenshot(value);
        entry.status = "passed";
        return value;
      } catch (error) {
        entry.status = "failed";
        entry.reason = diagnostics.includes(error.message)
          ? error.message
          : ({ ETIMEDOUT: "timeout", ENOENT: "missing", ERR_ASSERTION: "assertion" }[error.code] ?? "other");
        throw error;
      } finally {
        entry.ms = Date.now() - start;
        save();
        console.log(`[windows] ${name} ${entry.status} ${entry.ms}ms ${entry.reason ?? ""}`);
      }
    },
    finish() {
      assert.deepEqual(report.startup, []);
      assert.deepEqual(
        report.checks.map((c) => c.name),
        phases,
      );
      assert.ok(report.checks.every((c) => c.status === "passed"));
      report.ok = true;
      save();
    },
  };
}

// Treat downloaded evidence as data. Output only known fields, even on a failed attempt.
export function readReport(report, run, png) {
  assert.equal(run.path, ".github/workflows/windows-installed.yml");
  assert.equal(run.repository.full_name, repository);
  assert.equal(run.head_branch, "main");
  assert.ok(["schedule", "workflow_dispatch"].includes(run.event));
  assert.equal(run.status, "completed");
  assert.equal(report.schema, 1);
  assert.equal(report.run, run.id);
  assert.equal(report.attempt, run.run_attempt);
  assert.match(report.harnessSha, /^[a-f0-9]{40}$/);
  assert.equal(report.harnessSha, run.head_sha);
  assert.equal(report.arch, "x64");
  assert.match(report.os, /^\d+\.\d+\.\d+$/);
  assert.match(report.node, /^v\d+\.\d+\.\d+$/);
  let product = null;
  if (report.product) {
    const { version, sha, sha256, size, signing } = report.product;
    nightlyParts(version);
    assert.match(sha, /^[a-f0-9]{40}$/);
    assert.match(sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(size) && size > 0);
    assert.ok(["signed", "unsigned"].includes(signing));
    product = { version, sha, sha256, size, signing };
  }
  assert.ok(
    Array.isArray(report.startup) &&
      report.startup.every((s) => typeof s === "string" && Object.hasOwn(startupPatterns, s)),
  );
  const checks = report.checks.map(({ name, status, ms, reason }) => {
    assert.ok(phases.includes(name) && ["passed", "failed", "running"].includes(status));
    assert.ok(Number.isSafeInteger(ms) && ms >= 0);
    assert.ok(reason === undefined || diagnostics.includes(reason));
    return { name, status, ms, reason };
  });
  const screenshot = png ? screenshotInfo(png) : null;
  if (screenshot) assert.deepEqual(screenshot, report.screenshot);
  const ok =
    report.startup.length === 0 &&
    run.conclusion === "success" &&
    report.ok === true &&
    product !== null &&
    screenshot !== null &&
    checks.length === phases.length &&
    checks.every((c, i) => c.name === phases[i] && c.status === "passed");
  const { harnessSha, os, arch, node, attempt } = report;
  return { ok, run: run.id, attempt, harnessSha, os, arch, node, product, screenshot, startup: report.startup, checks };
}

export function collect(id, attempt) {
  assert.match(id, /^[1-9]\d{0,15}$/);
  assert.match(attempt, /^[1-9]\d{0,5}$/);
  const api = (path) =>
    execFileSync("gh", ["api", `repos/${repository}/actions/${path}`], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 45_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const run = JSON.parse(api(`runs/${id}/attempts/${attempt}`));
  assert.equal(String(run.id), id);
  assert.equal(String(run.run_attempt), attempt);
  const name = `windows-installed-${id}-${attempt}`;
  const { artifacts } = JSON.parse(api(`runs/${id}/artifacts?name=${name}`));
  assert.equal(artifacts.length, 1);
  const [artifact] = artifacts;
  assert.equal(artifact.expired, false);
  assert.equal(artifact.name, name);
  assert.equal(artifact.workflow_run.id, run.id);
  assert.equal(artifact.workflow_run.head_sha, run.head_sha);
  const zip = api(`artifacts/${artifact.id}/zip`);
  assert.equal(artifact.digest, `sha256:${createHash("sha256").update(zip).digest("hex")}`);
  // macOS bsdtar can read a ZIP from stdin. Don't extract or execute anything on disk.
  const read = (file, maxBuffer) =>
    execFileSync("bsdtar", ["-xOf", "-", file], {
      input: zip,
      maxBuffer,
      timeout: 10_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const report = JSON.parse(read("report.json", 64 * 1024));
  const png = report.screenshot ? read("workbench.png", 12 * 1024 * 1024) : null;
  return readReport(report, run, png);
}

if (import.meta.main) {
  try {
    const report = collect(...process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.error(
      "Could not verify Windows evidence. Check the run ID, attempt, workflow, artifact expiry and digest.",
    );
    process.exitCode = 1;
  }
}
