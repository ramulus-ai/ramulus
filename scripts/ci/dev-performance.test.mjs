import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { developmentJobs, devPlan } from "./dev-plan.mjs";
import { checkoutPlan, commands, runDevelopmentTask } from "./dev-task.mjs";
import { reuseDevelopmentWeb, webBuild, webInputs, webProof } from "./dev-web.mjs";
import { plan } from "./plan.mjs";

const head = "a".repeat(40);
const base = "b".repeat(40);
const diff = (...files) => ({ commit: base, files });
const auto = (...files) => devPlan({ head, base, baseTip: base, files, dirty: [] }, "auto", "all");
const read = (path) => readFileSync(path, "utf8");

test("isolated READMEs and independently executed release contracts need only policy", () => {
  const reference = plan("pull_request", diff("README.md"));
  const ci = read(".github/workflows/ci.yml");
  assert.match(
    ci,
    /node --test scripts\/ci\/\*\.test\.mjs scripts\/release\*\.test\.mjs scripts\/distribution-notices\.test\.mjs/,
  );
  assert.match(ci, /pnpm --filter @ramulus\/i18n test src\/docs-i18n.test.ts/);
  for (const file of [
    "apps/web/README.md",
    "apps/web/README.zh-CN.md",
    "apps/cli/README.md",
    "apps/cli/README.zh-CN.md",
    "scripts/release.test.mjs",
    "scripts/release-policy.test.mjs",
    "scripts/release-frontend-patch.test.mjs",
    "scripts/release-nightly.test.mjs",
    "scripts/release-channels.test.mjs",
    "scripts/distribution-notices.test.mjs",
  ]) {
    assert.deepEqual(plan("pull_request", diff(file)), reference, file);
    const dev = auto(file);
    assert.deepEqual(dev.tasks, ["policy"]);
    assert.equal(dev.platform || dev.prodH5 || dev.rust || dev.ios || dev.android, false);
    const [check, contracts, docs] = commands("policy", dev, "");
    assert.deepEqual(check, ["pnpm", "check:ci"]);
    assert.equal(docs.at(-1), "src/docs-i18n.test.ts");
    if (file.endsWith(".mjs")) assert.ok(contracts.map((name) => name.replaceAll("\\", "/")).includes(file));
  }
});

test("mixed edits, missing inputs, renames, shared code and protected branches stay conservative", () => {
  for (const changes of [
    null,
    diff(),
    { commit: "bad", files: ["scripts/release.test.mjs"] },
    { commit: "0".repeat(40), files: ["apps/web/README.md"] },
    diff("scripts/release.test.mjs", "docs/new-input.js"),
    diff("scripts/unknown.test.mjs"),
    diff("scripts/release-future.test.mjs"),
    diff("apps/missing/README.md"),
    diff("scripts/release.test.mjs", "apps/web/src/install.ts"),
    diff("scripts/release.mjs", "scripts/release.test.mjs"),
    diff("apps/web/README.md", "packages/core/src/a.ts"),
    diff("scripts/ci/plan.mjs"),
  ]) {
    const p = plan("pull_request", changes);
    assert.deepEqual([p.scope, p.testShards.length, p.builds.length, p.smoke], ["full", 7, 3, true]);
  }
  for (const event of ["main", "release", "workflow_dispatch"]) {
    const p = plan(event, diff("apps/web/README.md", "scripts/release.test.mjs"));
    assert.ok(p.verify && p.prodH5 && p.scope === "full");
  }
  const label = plan("pull_request", diff("apps/cli/README.md"), undefined, { labels: ["test-cross-platform"] });
  assert.ok(label.platformWindows && label.platformMacos);
  const mixed = plan("pull_request", diff("apps/web/README.md", "apps/cli/src/main.ts"));
  assert.ok(mixed.platformWindows && mixed.prodH5 && mixed.verify && mixed.smoke);
});

test("all fourteen logical tasks have checked history requirements and unknown tasks retain history", () => {
  const all = auto("packages/core/src/model.ts");
  assert.equal(all.tasks.length, 14);
  assert.deepEqual(
    all.jobs.map((job) => job.task),
    all.tasks,
  );
  for (const job of all.jobs) {
    assert.equal(job.shallow, true, job.task);
    assert.equal(
      commands(job.task, all, "tmp")
        .flat()
        .some((s) => s.includes("...[")),
      false,
    );
  }
  assert.equal(developmentJobs(["new-check"], true, false)[0].shallow, false);
  const affected = auto("apps/web/src/install.ts");
  assert.deepEqual(
    affected.jobs.filter((job) => !job.shallow).map((job) => job.task),
    ["types"],
  );
  const git = (command, flag) => (command === "merge-base" ? base : flag === "HEAD" ? head : "false");
  assert.equal(checkoutPlan("types", affected, git), affected);
  assert.ok(commands("types", affected, "").every((args) => args.includes(`--filter=...[${base}]`)));
  for (const read of [
    (_cmd, flag) => (flag === "HEAD" ? head : "true"),
    (cmd, flag) => (cmd === "merge-base" ? head : git(cmd, flag)),
    (cmd, flag) => {
      if (cmd === "merge-base") throw Error("missing object");
      return git(cmd, flag);
    },
  ]) {
    const safe = checkoutPlan("types", affected, read);
    assert.equal(safe.full, true);
    const steps = commands("types", safe, "");
    assert.deepEqual(
      steps.map((args) => args[4]),
      ["typecheck", "test"],
    );
    assert.ok(steps.every((args) => !args.some((s) => s.includes("...["))));
  }
  assert.throws(() => checkoutPlan("types", affected, () => base), /mismatch/);
  const workflow = read(".github/workflows/dev-verify.yml");
  assert.match(workflow, /plan:[\s\S]*?fetch-depth: 0[\s\S]*?dev-plan\.mjs/);
  assert.match(workflow, /include: .*\.jobs/);
  assert.match(workflow, /fetch-depth: .*matrix\.shallow && 1 \|\| 0/);
  assert.doesNotMatch(workflow, /persist-credentials: true/);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dev-web-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "apps/web/dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  for (const file of [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".node-version",
    "apps/web/package.json",
    "apps/web/vite.config.ts",
  ])
    writeFileSync(join(root, file), file);
  const worker = (remote) =>
    writeFileSync(
      join(dist, "sw.js"),
      `const build = ${JSON.stringify({ id: "one", remote, assets: ["/assets/app.js"], release: { version: "" } })};\n`,
    );
  const compile = () => {
    writeFileSync(join(dist, "index.html"), '<meta name="ramulus-shell" content="one">');
    writeFileSync(join(dist, "assets/app.js"), "const fixture = true;");
    worker(false);
  };
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "ramulus-ai/ramulus",
    GITHUB_JOB: "tasks",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ID: "10",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REF: "refs/heads/test",
    GITHUB_WORKFLOW: "Development verification",
    GITHUB_SHA: head,
    GITHUB_OUTPUT: join(root, "outputs"),
    GITHUB_STEP_SUMMARY: join(root, "summary"),
    RUNNER_TEMP: root,
    VITE_RAMULUS_BUILD_SHA: head.slice(0, 8),
    VITE_RAMULUS_BUILD_TIME: "2026-01-01T00:00:00.000Z",
  };
  const git = (cmd) => (cmd === "rev-parse" ? head : "");
  const run = (_, cmd, args) => (cmd === "pnpm" ? "10.28.1" : git(args[0]));
  return { root, dist, env, git, run, compile, worker };
}

test("same-run Web budget and production H5 share a verified local output while retaining both checks", (t) => {
  const { root, env, git, run, compile } = fixture(t);
  const p = {
    ...auto("apps/web/src/install.ts"),
    buildSha: head.slice(0, 8),
    sourceSha: head.slice(0, 9),
    buildTime: env.VITE_RAMULUS_BUILD_TIME,
  };
  assert.deepEqual(p.tasks, ["policy", "types", "build-web", "acceptance", "visual"]);
  assert.deepEqual(
    p.jobs.filter((job) => job.web).map((job) => job.task),
    ["acceptance"],
  );
  assert.ok(!p.jobs.some((job) => job.task === "build-web"));
  const steps = [];
  const execute = (args, launch) => {
    assert.equal(launch.VITE_RAMULUS_BUILD_SHA, head.slice(0, 8));
    assert.equal(launch.CI_SOURCE_SHA, head.slice(0, 9));
    if (args === webBuild) {
      steps.push("compile");
      compile();
    } else if (args.includes("--enforce-budget")) steps.push("budget");
    else {
      assert.ok(args.includes("--prod-h5") && args.includes("--build") && args.includes("--tablet-cdp"));
      if (!reuseDevelopmentWeb(root, launch, run)) steps.push("compile");
      steps.push("smoke");
    }
  };
  const invoke = (task) => runDevelopmentTask(task, p, root, env, execute, git, (r, e) => webInputs(r, e, run));
  invoke("build-web");
  const outputs = Object.fromEntries(
    read(env.GITHUB_OUTPUT)
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  env.CI_WEB_PROOF = outputs.proof;
  env.CI_WEB_COMPILE_MS = outputs.compile_ms;
  env.CI_WEB_PROOF_MS = outputs.proof_ms;
  invoke("acceptance");
  assert.deepEqual(steps, ["compile", "budget", "smoke"]);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /0 transfer bytes/);
  assert.match(read(env.GITHUB_STEP_SUMMARY), /Estimated compile time saved after checks/);
  const dev = read(".github/workflows/dev-verify.yml");
  assert.match(dev, /if: matrix.web\s+env:[\s\S]*?TASK: build-web/);
  assert.match(dev, /CI_WEB_PROOF: .*steps.web.outputs.proof/);
  assert.match(read("scripts/accept-env.ts"), /autoBuild && reuseDevelopmentWeb\(repoRoot, process.env\)/);
  assert.match(read(".github/workflows/ci.yml"), /VITE_RAMULUS_WEB_MODE=remote/);
  assert.deepEqual(developmentJobs(["acceptance"], false, true), [{ task: "acceptance", web: false, shallow: true }]);
  assert.equal(developmentJobs(["build-web", "acceptance"], true, false).length, 2);
});

test("Web reuse rejects stale, remote, altered, incomplete or untrusted artifacts", (t) => {
  const { root, dist, env, run, compile, worker } = fixture(t);
  compile();
  const proof = webProof(root, webInputs(root, env, run));
  assert.match(proof, /^[0-9a-f]{64}$/);
  const reuse = (change = {}, executor = run) =>
    reuseDevelopmentWeb(root, { ...env, CI_WEB_PROOF: proof, ...change }, executor);
  assert.equal(reuse(), true);
  for (const change of [
    { VITE_RAMULUS_WEB_MODE: "remote" },
    { VITE_OPTION: "other" },
    { GITHUB_SHA: base },
    { GITHUB_REPOSITORY: "other/repo" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_RUN_ID: "11" },
    { GITHUB_JOB: "other" },
    { CI_WEB_PROOF: "stale" },
    { GITHUB_REF: "refs/heads/main" },
    { VITE_RAMULUS_BUILD_TIME: "later" },
    { VITE_RAMULUS_BUILD_SHA: "other" },
    { NODE_OPTIONS: "other" },
  ])
    assert.equal(reuse(change), false);
  assert.equal(
    reuse({}, () => {
      throw new Error("unknown source");
    }),
    false,
  );
  assert.equal(
    reuse({}, (r, c, args) => (c === "pnpm" ? "10.29.0" : run(r, c, args))),
    false,
  );
  for (const file of [
    "pnpm-lock.yaml",
    "apps/web/vite.config.ts",
    "apps/web/package.json",
    "apps/web/dist/assets/app.js",
  ]) {
    const path = join(root, file),
      old = read(path);
    writeFileSync(path, "corrupt");
    assert.equal(reuse(), false, file);
    writeFileSync(path, old);
  }
  worker(true);
  assert.equal(webProof(root, webInputs(root, env, run)), null);
  compile();
  if (process.platform !== "win32") {
    symlinkSync("app.js", join(dist, "assets/extra.js"));
    assert.equal(reuse(), false);
    rmSync(join(dist, "assets/extra.js"));
  }
  rmSync(join(dist, "index.html"));
  assert.equal(reuse(), false);
  writeFileSync(join(root, "apps/web/.env.production"), "VITE_RAMULUS_WEB_MODE=remote");
  assert.equal(webInputs(root, env, run), null);
});
