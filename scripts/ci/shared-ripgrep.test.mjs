import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { restoreRipgrep, ripgrepInputs, ripgrepProof, trustedPackaging } from "./shared-ripgrep.mjs";

const sha = "a".repeat(40);
const read = (path) => readFileSync(path, "utf8");
const pins = JSON.parse(read("scripts/runtime-pins.json")).rg;
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "ramulus-ai/ramulus",
  GITHUB_SHA: sha,
  RG_SOURCE_SHA: sha,
  GITHUB_WORKFLOW_REF: "ramulus-ai/ramulus/.github/workflows/release.yml@refs/heads/main",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ID: "12",
  GITHUB_RUN_ATTEMPT: "1",
  RUNNER_ARCH: "ARM64",
  RUNNER_OS: "macOS",
  RG_SCOPE: "full",
  RG_RUNNER: "github-hosted",
  RUNTIME_TARGET: "darwin-arm64",
  MACOSX_DEPLOYMENT_TARGET: "13.0",
  RG_TARGET: "source",
  RG_SHA256: pins.targets["darwin-arm64"].sha256,
  RIPGREP_VERSION: pins.version,
  PCRE2_SYS_STATIC: "1",
  CARGO_PROFILE_RELEASE_STRIP: "debuginfo",
};

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), "rg-fixture-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const tool = (cmd) => ({ git: sha, uname: "arm64", rustc: "host: aarch64-apple-darwin" })[cmd] ?? "v1";

test("ripgrep reuse requires an identical pinned source, target, toolchain and protected attempt", (t) => {
  const root = directory(t);
  const local = { ...env, RUNNER_TEMP: root, HOME: root };
  const identity = ripgrepInputs(local, tool);
  assert.match(identity, /^[0-9a-f]{64}$/);
  const targetFlags = { ...local, TARGET_CFLAGS: "-O2", TARGET_ARFLAGS: "s" };
  const configured = ripgrepInputs(targetFlags, tool);
  assert.match(configured, /^[0-9a-f]{64}$/);
  assert.equal(ripgrepInputs({ ...local, TARGET_ARFLAGS: "s", TARGET_CFLAGS: "-O2" }, tool), configured);
  assert.notEqual(ripgrepInputs({ ...targetFlags, TARGET_CFLAGS: "-O1" }, tool), configured);
  assert.notEqual(ripgrepInputs({ ...targetFlags, TARGET_ARFLAGS: "D" }, tool), configured);
  for (const key of [
    "CC",
    "TARGET_CC",
    "HOST_CC",
    "TARGET_AR",
    "CC_aarch64_apple_darwin",
    "CC_aarch64-apple-darwin",
    "CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER",
    "CARGO_BUILD_RUSTC_WRAPPER",
    "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
  ]) {
    assert.equal(ripgrepInputs({ ...local, [key]: "/custom/tool" }, tool), null, key);
  }
  const bytes = Buffer.from("test binary");
  const proof = ripgrepProof(identity, bytes);
  const source = join(root, "source"),
    target = join(root, "dest");
  writeFileSync(source, bytes);
  for (const change of [
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REPOSITORY: "fork/repo" },
    { RG_RUNNER: "self-hosted" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_RUN_ID: "13" },
    { GITHUB_SHA: "b".repeat(40) },
    { RG_SOURCE_SHA: "c".repeat(40) },
    { RG_SCOPE: "host-npm" },
    { RG_SCOPE: "rehearsal" },
    { RUNNER_OS: "Linux" },
    { RUNNER_ARCH: "X64" },
    { RUNTIME_TARGET: "darwin-x64" },
    { MACOSX_DEPLOYMENT_TARGET: "14.0" },
    { RG_SHA256: "b".repeat(64) },
    { RIPGREP_VERSION: "other" },
    { PCRE2_SYS_STATIC: "0" },
    { CARGO_PROFILE_RELEASE_STRIP: "none" },
    { CARGO_PROFILE_RELEASE_LTO: "thin" },
    { CARGO_INCREMENTAL: "1" },
    { RUSTFLAGS: "other" },
    { RUSTC_WRAPPER: "unknown" },
    { CFLAGS: "-O1" },
    { TARGET_CFLAGS: "-O0" },
    { HOST_CFLAGS: "-O2" },
    { "CFLAGS_aarch64-apple-darwin": "-O1" },
    { CRATE_CC_NO_DEFAULTS: "1" },
    { C_INCLUDE_PATH: "/custom/headers" },
    { LIBRARY_PATH: "/custom/libraries" },
  ]) {
    const inputs = ripgrepInputs({ ...local, ...change }, tool);
    assert.equal(restoreRipgrep(inputs, proof, source, target), false, JSON.stringify(change));
    assert.ok(!existsSync(target));
  }
  for (const name of ["cargo", "rustc", "xcodebuild", "xcrun", "sw_vers"]) {
    const inputs = ripgrepInputs(local, (cmd) => (cmd === name ? "different" : tool(cmd)));
    assert.equal(restoreRipgrep(inputs, proof, source, target), false, name);
  }
  assert.ok(
    trustedPackaging({
      ...local,
      RG_SCOPE: "nightly",
      GITHUB_EVENT_NAME: "workflow_run",
      GITHUB_WORKFLOW_REF: "ramulus-ai/ramulus/.github/workflows/nightly-build.yml@refs/heads/main",
    }),
  );
  writeFileSync(source, "corruption");
  assert.equal(restoreRipgrep(identity, proof, source, target), false);
  assert.ok(!existsSync(target));
  writeFileSync(source, bytes);
  assert.equal(restoreRipgrep(identity, proof, source, target), true);
  assert.deepEqual(readFileSync(target), bytes);
});

test("protected static ripgrep is optional and both consumers retain independent staging and verification", () => {
  const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
  const { jobs } = parse(read(".github/workflows/package.yml"));
  const producer = jobs["shared-rg"];
  assert.equal(producer.needs, "validate");
  assert.equal(producer["runs-on"], "macos-15");
  assert.match(producer.if, /github.ref_protected/);
  assert.match(producer.if, /inputs.scope != 'host-npm'/);
  assert.match(producer.if, /inputs.macos_fallback != 'arm64'/);
  assert.equal(producer["continue-on-error"], true);
  assert.doesNotMatch(JSON.stringify(producer), /secrets\.|release-signing|actions\/cache/);
  const artifact = producer.steps.find((step) => step.id === "upload").with.name;
  assert.match(artifact, /^shared-rg-.*run_id.*run_attempt/);
  for (const job of [jobs.desktop, jobs.host]) {
    assert.ok(job.needs.includes("shared-rg"));
    assert.match(job.if, /needs.validate.result == 'success'/);
    const get = job.steps.find((step) => step.id === "rg");
    assert.equal(get.with.name, artifact);
    assert.equal(get.with["digest-mismatch"], "error");
    assert.match(get.if, /darwin-arm64/);
    const stage = job.steps.find((step) => step.run?.includes("bash scripts/stage-release-runtimes.sh"));
    assert.match(stage.env.RG_PROOF, /steps.rg.outcome == 'success'.*needs.shared-rg.outputs.proof/);
    assert.match(stage.env.MACOSX_DEPLOYMENT_TARGET, /13\.0/);
  }
  assert.match(jobs.host.if, /needs.shared-js.result == 'success'/);
});

test("offline stage compiles once, checks both consumers, and rebuilds on corruption and failed linkage", {
  skip: process.platform === "win32",
  timeout: 30000,
}, (t) => {
  const root = directory(t),
    bin = join(root, "bin"),
    events = join(root, "events");
  mkdirSync(bin);
  const shim = (name, script) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`, { mode: 0o755 });
  // Use an allowlist so even a missing stub cannot run real download or build tools.
  for (const name of ["mkdir", "rm", "cp", "chmod", "find", "awk", "dirname"]) {
    const path = spawnSync("which", [name], { encoding: "utf8" }).stdout.trim();
    assert.ok(path.startsWith("/"));
    symlinkSync(path, join(bin, name));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  shim("git", 'echo "$RG_SOURCE_SHA"');
  shim("uname", "echo arm64");
  shim("rustc", "echo 'host: aarch64-apple-darwin'");
  for (const name of ["sw_vers", "xcrun", "xcodebuild"]) shim(name, "echo fixture");
  shim("curl", 'while [[ "$1" != "-o" ]]; do shift; done; : > "$2"');
  shim("shasum", 'read -r checksum name; [[ -n "$checksum" ]]');
  shim(
    "tar",
    `if [[ "$2" == uv-tools.tar.gz ]]; then
    printf '#!/bin/bash\\nexit 0\\n' > uv-tools/uv
    cp uv-tools/uv uv-tools/uvx
  fi`,
  );
  shim(
    "cargo",
    `if [[ "$1" == -Vv ]]; then echo fixture; exit 0; fi
    [[ "$*" == "install --locked --features pcre2 --path ripgrep-$RIPGREP_VERSION --root $PWD/rg-build" ]]
    [[ "$PCRE2_SYS_STATIC" == 1 && "$CARGO_PROFILE_RELEASE_STRIP" == debuginfo && "$CARGO_INCREMENTAL" == 0 ]]
    echo compile >> "$EVENTS"
    mkdir -p rg-build/bin
    printf '#!/bin/bash\\nif [[ "$1" == --pcre2 ]]; then echo "search $ROLE" >> "$EVENTS"; read -r line; [[ "$line" == Ramulus ]]; fi\\n' > rg-build/bin/rg
    chmod +x rg-build/bin/rg`,
  );
  shim("lipo", "echo arm64");
  shim(
    "otool",
    `if [[ "$1" == -l ]]; then echo 'minos 13.0'; exit 0; fi
    echo "links $ROLE" >> "$EVENTS"
    echo rg
    if [[ -e bad-link ]]; then rm bad-link; echo /outside/pcre2; else echo /usr/lib/system; fi`,
  );
  const output = join(root, "output");
  function stage(role, proof = "", change = {}) {
    const dir = join(root, role);
    mkdirSync(dir, { recursive: true });
    const r = spawnSync(
      "/bin/bash",
      ["scripts/stage-release-runtimes.sh", ...(role === "producer" ? ["--ripgrep-only"] : [])],
      {
        env: {
          ...env,
          HOME: root,
          TMPDIR: root,
          RUNNER_TEMP: dir,
          PATH: bin,
          ROLE: role,
          EVENTS: events,
          GITHUB_OUTPUT: output,
          RG_PROOF: proof,
          ...change,
        },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(r.status, 0, `${role}: ${r.stdout}\n${r.stderr}`);
  }
  stage("producer");
  const proof = read(output).trim().split("=")[1];
  const supply = (role) => {
    const dest = join(root, role, "shared-rg");
    mkdirSync(dest, { recursive: true });
    copyFileSync(join(root, "producer/ramulus-runtimes/rg"), join(dest, "rg"));
  };
  for (const role of ["desktop", "host"]) {
    supply(role);
    stage(role, proof);
  }
  assert.deepEqual(read(events).trim().split("\n"), [
    "compile",
    "links producer",
    "search producer",
    "links desktop",
    "search desktop",
    "links host",
    "search host",
  ]);
  supply("corrupt");
  writeFileSync(join(root, "corrupt/shared-rg/rg"), "corrupt");
  stage("corrupt", proof);
  supply("link");
  writeFileSync(join(root, "link/bad-link"), "");
  stage("link", proof);
  supply("flags");
  stage("flags", proof, { RUSTFLAGS: "different" });
  supply("target-flags");
  stage("target-flags", proof, { TARGET_CFLAGS: "-O0" });
  stage("absent", proof);
  assert.equal(
    read(events)
      .split("\n")
      .filter((line) => line === "compile").length,
    6,
  );
  for (const role of ["corrupt", "link", "flags", "target-flags", "absent"])
    assert.ok(read(events).includes(`search ${role}`));
});
