// An executable may only be restored from this protected packaging attempt.
// The producer's job output is independent of the downloaded artifact.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const read = (cmd, ...args) => execFileSync(cmd, args, { cwd: repo, encoding: "utf8", timeout: 15000 }).trim();

export function trustedPackaging(env) {
  const nightly = env.RG_SCOPE === "nightly";
  const workflow = nightly ? "nightly-build" : "release";
  return (
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_REPOSITORY === "ramulus-ai/ramulus" &&
    env.GITHUB_REF_PROTECTED === "true" &&
    env.RUNNER_OS === "macOS" &&
    env.RUNNER_ARCH === "ARM64" &&
    env.RG_RUNNER === "github-hosted" &&
    env.RUNTIME_TARGET === "darwin-arm64" &&
    env.RG_TARGET === "source" &&
    env.GITHUB_WORKFLOW_REF === `ramulus-ai/ramulus/.github/workflows/${workflow}.yml@${env.GITHUB_REF}` &&
    /^[1-9]\d*$/.test(env.GITHUB_RUN_ID) &&
    /^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT) &&
    /^[a-f0-9]{40}$/.test(env.RG_SOURCE_SHA) &&
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
    (nightly
      ? env.GITHUB_REF === "refs/heads/main" && ["workflow_dispatch", "workflow_run"].includes(env.GITHUB_EVENT_NAME)
      : ["full", "rehearsal"].includes(env.RG_SCOPE) &&
        env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        /^refs\/heads\/(?:main|release\/[a-zA-Z0-9._-]+)$/.test(env.GITHUB_REF) &&
        env.GITHUB_SHA === env.RG_SOURCE_SHA)
  );
}

export function ripgrepInputs(env, run = read, root = repo) {
  if (
    !trustedPackaging(env) ||
    env.MACOSX_DEPLOYMENT_TARGET !== "13.0" ||
    env.PCRE2_SYS_STATIC !== "1" ||
    env.CARGO_PROFILE_RELEASE_STRIP !== "debuginfo" ||
    run("git", "rev-parse", "HEAD") !== env.RG_SOURCE_SHA ||
    run("uname", "-m") !== "arm64"
  )
    return null;
  const pins = JSON.parse(readFileSync(join(root, "scripts/runtime-pins.json"), "utf8")).rg;
  if (
    pins.targets["darwin-arm64"].target !== "source" ||
    pins.version !== env.RIPGREP_VERSION ||
    pins.targets["darwin-arm64"].sha256 !== env.RG_SHA256
  )
    return null;
  const tools = [
    run("rustc", "-vV"),
    run("cargo", "-Vv"),
    run("xcodebuild", "-version"),
    run("xcrun", "clang", "--version"),
    run("xcrun", "--sdk", "macosx", "--show-sdk-build-version"),
    run("sw_vers", "-buildVersion"),
  ];
  if (!tools.every(Boolean) || !/^host: aarch64-apple-darwin$/m.test(tools[0])) return null;
  // Cargo searches the current directory and its ancestors, then CARGO_HOME.
  // A custom config or compiler wrapper requires its own local build.
  if (!env.RUNNER_TEMP) return null;
  const cargoDirs = [env.CARGO_HOME || join(env.HOME || homedir(), ".cargo")];
  for (let dir = resolve(env.RUNNER_TEMP); ; dir = dirname(dir)) {
    cargoDirs.push(join(dir, ".cargo"));
    if (dirname(dir) === dir) break;
  }
  if (cargoDirs.some((dir) => ["config", "config.toml"].some((file) => existsSync(join(dir, file))))) return null;
  if (
    env.RUSTC_WRAPPER ||
    env.RUSTC_WORKSPACE_WRAPPER ||
    env.RUSTC ||
    env.CARGO_BUILD_RUSTC ||
    env.CARGO_BUILD_RUSTC_WRAPPER ||
    env.CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER ||
    env.CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER
  )
    return null;
  // Static PCRE2 uses cc-rs. It accepts HOST_/TARGET_ overrides as well as
  // plain and target-suffixed settings (including both spellings of the triple).
  // The Xcode probe above cannot attest a custom compiler, archiver or linker.
  const nativeTool = /^(?:HOST_|TARGET_)?(?:CC|CXX|AR|RANLIB)(?:_aarch64[-_]apple[-_]darwin)?$/;
  if (Object.keys(env).some((key) => env[key] && nativeTool.test(key))) return null;
  const nativeSetting =
    /^(?:HOST_|TARGET_)?(?:CC|CXX|AR(?:$|_)|ARFLAGS|RANLIB|CFLAGS|CPPFLAGS|CXXFLAGS|LDFLAGS|PKG_CONFIG)/;
  const rustSetting =
    /^(?:CARGO_(?:PROFILE_|BUILD_|TARGET_|ENCODED_RUSTFLAGS|INCREMENTAL)|RUSTFLAGS|RUSTC_|RUSTUP_TOOLCHAIN)/;
  const buildSetting =
    /^(?:PCRE2_|CRATE_CC_NO_DEFAULTS|CROSS_COMPILE|MACOSX_DEPLOYMENT_TARGET|SDKROOT|DEVELOPER_DIR|SOURCE_DATE_EPOCH|CPATH|C_INCLUDE_PATH|CPLUS_INCLUDE_PATH|LIBRARY_PATH)/;
  const flags = Object.keys(env)
    .filter((key) => nativeSetting.test(key) || rustSetting.test(key) || buildSetting.test(key))
    .sort()
    .map((key) => [key, env[key]]);
  const files = [
    "scripts/runtime-pins.json",
    "scripts/stage-release-runtimes.sh",
    "scripts/ci/shared-ripgrep.mjs",
    "pnpm-lock.yaml",
  ].map((path) => sha256(readFileSync(join(root, path))));
  return sha256(
    JSON.stringify([
      env.GITHUB_REPOSITORY,
      env.GITHUB_WORKFLOW_REF,
      env.GITHUB_SHA,
      env.GITHUB_RUN_ID,
      env.GITHUB_RUN_ATTEMPT,
      env.RG_SCOPE,
      env.RG_SOURCE_SHA,
      env.RUNTIME_TARGET,
      env.RIPGREP_VERSION,
      env.RG_SHA256,
      tools,
      flags,
      files,
    ]),
  );
}

export function ripgrepProof(inputs, bytes) {
  return inputs && bytes.length ? sha256(JSON.stringify([inputs, sha256(bytes)])) : null;
}

export function restoreRipgrep(inputs, proof, source, target) {
  if (!inputs || !/^[0-9a-f]{64}$/.test(proof) || !lstatSync(source).isFile()) return false;
  const bytes = readFileSync(source);
  if (ripgrepProof(inputs, bytes) !== proof) return false;
  // Downloaded files lose their mode. Only the verified bytes become executable.
  writeFileSync(target, bytes, { flag: "wx", mode: 0o755 });
  return true;
}

if (import.meta.main) {
  const [action, source, target] = process.argv.slice(2);
  const env = process.env;
  const inputs = ripgrepInputs(env);
  if (action === "identify") {
    if (!inputs) throw Error("Unverified ripgrep build environment");
    console.log(inputs);
  } else if (action === "produce") {
    if (!inputs || inputs !== target) throw Error("Changed ripgrep build environment");
    const proof = ripgrepProof(inputs, readFileSync(source));
    if (!proof) throw Error("Unable to establish pinned ripgrep build identity");
    appendFileSync(env.GITHUB_OUTPUT, `proof=${proof}\n`);
  } else if (action === "restore") {
    if (!restoreRipgrep(inputs, env.RG_PROOF, source, target)) process.exitCode = 1;
  } else throw Error("Unknown ripgrep operation");
}
