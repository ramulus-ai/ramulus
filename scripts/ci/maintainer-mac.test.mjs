import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { authorizeMac } from "./maintainer-mac.mjs";

const repo = "ramulus-ai/ramulus";
const base = {
  GITHUB_REPOSITORY: repo,
  GITHUB_REF_PROTECTED: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_ACTOR: "maintainer",
  GITHUB_TRIGGERING_ACTOR: "maintainer",
  GITHUB_RUN_ID: "4321",
  GITHUB_SHA: "a".repeat(40),
};

function dispatch(name, target, ref = "refs/heads/main") {
  return {
    ...base,
    GITHUB_REF: ref,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/${name}.yml@${ref}`,
    MACOS_TARGET: target,
  };
}

function maintain(path) {
  assert.equal(path, "collaborators/maintainer/permission");
  return { permission: "write", role_name: "maintain" };
}

test("only an authenticated upstream maintainer can select a Mac for a fresh protected dispatch", () => {
  const ios = dispatch("nightly-ios", "ios");
  assert.deepEqual(authorizeMac(ios, maintain), { target: "ios", jobs: ["ios"] });
  assert.deepEqual(authorizeMac(ios, () => ({ role_name: "admin" })).jobs, ["ios"]);
  for (const role of ["write", "triage", "read", "none", undefined]) {
    assert.throws(() => authorizeMac(ios, () => ({ permission: "write", role_name: role })), /Maintain or Admin/);
  }
  assert.throws(
    () =>
      authorizeMac(ios, () => {
        throw new Error("API unavailable");
      }),
    /API unavailable/,
  );
  for (const change of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "workflow_run" },
    { GITHUB_EVENT_NAME: "schedule" },
    { GITHUB_TRIGGERING_ACTOR: "writer" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REPOSITORY: "fork/ramulus" },
    { GITHUB_REF_PROTECTED: "false" },
    dispatch("nightly-ios", "ios", "refs/heads/release/1"),
    dispatch("release", "arm64", "refs/tags/v1.0.0"),
    dispatch("ci", "ios"),
    { MACOS_TARGET: "self-hosted" },
  ]) {
    assert.throws(() => authorizeMac({ ...ios, ...change }, maintain), /protected upstream|Unexpected maintainer/);
  }
});

test("the Nightly choice cannot turn on skipped checks or unplanned runner labels", () => {
  const env = {
    ...dispatch("nightly", "all"),
    NIGHTLY_PLAN: JSON.stringify({ rust: true, ios: true, platformMacos: true }),
  };
  const jobs = ["ios", "runtime", "rust"];
  assert.deepEqual(authorizeMac(env, maintain).jobs, jobs);
  for (const job of jobs) {
    assert.deepEqual(authorizeMac({ ...env, MACOS_TARGET: job }, maintain).jobs, [job]);
  }
  assert.throws(() => authorizeMac({ ...env, NIGHTLY_PLAN: '{"rust":true}' }, maintain), /Nightly plan/);
  assert.throws(() => authorizeMac({ ...env, MACOS_TARGET: "all\ntarget=other" }, maintain), /Unexpected/);
});

test("packaging requires a native target, a signing decision and a separate opt-in for signing", () => {
  for (const env of [dispatch("nightly-build", "arm64"), dispatch("release", "x64", "refs/heads/release/0.x")]) {
    const jobs = [`desktop-${env.MACOS_TARGET}`, `host-${env.MACOS_TARGET}`];
    assert.throws(() => authorizeMac(env, maintain), /signing plan/);
    assert.throws(() => authorizeMac({ ...env, MACOS_SIGNED: "true" }, maintain), /disabled/);
    assert.deepEqual(authorizeMac({ ...env, MACOS_SIGNED: "false" }, maintain).jobs, jobs);
    assert.deepEqual(
      authorizeMac({ ...env, MACOS_SIGNED: "true", MAINTAINER_MACOS_SIGNING: "enabled" }, maintain).jobs,
      jobs,
    );
    assert.throws(() => authorizeMac({ ...env, MACOS_TARGET: "linux" }, maintain), /Unexpected/);
  }
  const host = { ...dispatch("release", "arm64"), RELEASE_SCOPE: "host-npm", MACOS_SIGNED: "false" };
  assert.deepEqual(authorizeMac(host, maintain).jobs, ["host-arm64"]);
});

test("only the hosted preflight output can opt the four dispatches into the fallback", () => {
  const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
  const workflow = (name) =>
    parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
  for (const [name, gate] of [
    ["nightly", "plan"],
    ["nightly-ios", "qualify"],
    ["nightly-build", "qualify"],
    ["release", "preflight"],
  ]) {
    const { on, jobs } = workflow(name);
    assert.equal(on.workflow_dispatch.inputs.macos_fallback.default, "hosted");
    assert.equal(jobs[gate]["runs-on"], "ubuntu-24.04");
    const auth = jobs[gate].steps.find((step) => step.id === "mac");
    assert.equal(auth.run, "node scripts/ci/maintainer-mac.mjs");
    assert.equal(jobs[gate].outputs.macos_fallback, `\${{ steps.mac.outputs.target }}`);
    for (const job of jobs.package
      ? [jobs.package]
      : name === "nightly"
        ? [jobs.ios, jobs.platform_macos, jobs.rust]
        : [jobs.ios]) {
      const input = job.with.maintainer_mac ?? job.with.macos_fallback;
      assert.ok(input.includes(`needs.${gate}.outputs.macos_fallback`));
      assert.ok(!input.includes("inputs."));
    }
    if (jobs.package) {
      assert.match(auth.env.MACOS_SIGNED, /steps\.(signing|mode)\.outputs/);
      assert.equal(auth.env.MAINTAINER_MACOS_SIGNING, `\${{ vars.MAINTAINER_MACOS_SIGNING }}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(workflow("ci")), /maintainer_mac|macos_fallback/);
  const { desktop, host } = workflow("package").jobs;
  for (const [job, field] of [
    [desktop, "runtime_target"],
    [host, "target"],
  ]) {
    const route = job["runs-on"];
    assert.ok(
      route.includes("github.event_name == 'workflow_dispatch' && github.run_attempt == 1 && github.ref_protected"),
    );
    assert.ok(route.includes(`matrix.${field} == format('darwin-{0}', inputs.macos_fallback)`));
    assert.ok(route.endsWith("|| matrix.os }}"));
  }
});

test("the one-job runner checks the assignment before any checkout and rejects a wrong native target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "maintainer-mac-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function stub(name, source) {
    writeFileSync(join(dir, name), `#!/bin/bash\n${source}\n`, { mode: 0o700 });
  }
  stub("uname", "if [[ $1 == -m ]]; then echo arm64; else echo Darwin; fi");
  const clean = '[[ -z "$GH_TOKEN$RAMULUS_AGENT_TOKEN$RAMULUS_DISTRIBUTION$GITHUB_RUN_ID" ]] || exit 3';
  stub("config.sh", `${clean}\necho "$@"`);
  stub("run.sh", `${clean}\nsource ./assignment\nbash "$ACTIONS_RUNNER_HOOK_JOB_STARTED" && echo accepted`);
  const script = fileURLToPath(new URL("./run-maintainer-mac.sh", import.meta.url));
  const run = (target, change) => {
    const assignment = { ...base, GITHUB_JOB: "ios", ...change };
    writeFileSync(
      join(dir, "assignment"),
      Object.entries(assignment)
        .map(([key, value]) => `export ${key}=${value}`)
        .join("\n"),
    );
    return spawnSync("bash", [script, base.GITHUB_RUN_ID, base.GITHUB_SHA, target], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        HOME: dir,
        TMPDIR: dir,
        GH_TOKEN: "test",
        RAMULUS_AGENT_TOKEN: "test",
        RAMULUS_DISTRIBUTION: "nightly",
        GITHUB_RUN_ID: "999",
      },
    });
  };
  const success = run("ios");
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /--ephemeral --no-default-labels --labels ramulus-mac-4321-ios/);
  assert.match(success.stdout, /accepted/);
  assert.equal(run("host-arm64", { GITHUB_JOB: "host" }).status, 0);
  for (const invalid of [
    { GITHUB_RUN_ID: "999" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REPOSITORY: "fork/ramulus" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_JOB: "desktop" },
  ]) {
    const result = run("ios", invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Rejected/);
  }
  assert.match(run("desktop-x64").stderr, /architecture/);
  assert.equal(run("not-authorized").status, 2);
});
