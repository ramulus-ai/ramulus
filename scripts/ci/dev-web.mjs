// A same-runner handoff from the development Web budget step to prod-h5.
// The expected digest arrives from the producing step, never from dist/.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkWeb, webDigest } from "../release.mjs";

export const webBuild = ["pnpm", "--filter", "@ramulus/web", "build"];
const digest = (value) => createHash("sha256").update(value).digest("hex");
const execute = (root, command, args) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10000,
  }).trim();

export function webInputs(root, env, run = execute) {
  try {
    if (
      env.GITHUB_ACTIONS !== "true" ||
      env.GITHUB_REPOSITORY !== "ramulus-ai/ramulus" ||
      env.GITHUB_WORKFLOW !== "Development verification" ||
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      !/^refs\/heads\//.test(env.GITHUB_REF) ||
      /^refs\/heads\/(main$|release\/)/.test(env.GITHUB_REF) ||
      !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID) ||
      !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT) ||
      !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) ||
      env.GITHUB_JOB !== "tasks" ||
      env.VITE_RAMULUS_WEB_MODE ||
      env.VITE_RAMULUS_RELEASE_VERSION ||
      !env.VITE_RAMULUS_BUILD_TIME ||
      !env.VITE_RAMULUS_BUILD_SHA ||
      run(root, "git", ["rev-parse", "HEAD"]) !== env.GITHUB_SHA ||
      run(root, "git", ["status", "--porcelain", "--untracked-files=normal"]) !== ""
    )
      return null;

    const config = [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      ".node-version",
      "apps/web/package.json",
      "apps/web/vite.config.ts",
    ];
    // Ignored local Vite dotenv files can silently select another mode or
    // interpolate arbitrary environment variables. Rebuild when any is present.
    for (const path of ["", "apps/web"]) {
      for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
        if (existsSync(join(root, path, name))) return null;
      }
    }
    const fingerprint = config.map((path) => digest(readFileSync(join(root, path))));
    const flags = Object.keys(env)
      .filter((key) => /^(?:VITE_|RAMULUS_|NODE_|BROWSERSLIST|SOURCE_DATE_EPOCH$|CI$|TZ$|LANG$)/.test(key))
      .sort()
      .map((key) => [key, env[key]]);
    const pnpm = run(root, "pnpm", ["--version"]);
    if (!pnpm) return null;
    return digest(
      JSON.stringify([
        env.GITHUB_REPOSITORY,
        env.GITHUB_REF,
        env.GITHUB_SHA,
        env.GITHUB_RUN_ID,
        env.GITHUB_RUN_ATTEMPT,
        env.GITHUB_JOB,
        root,
        process.platform,
        process.arch,
        process.version,
        pnpm,
        "same-origin",
        webBuild,
        fingerprint,
        flags,
      ]),
    );
  } catch {
    return null;
  }
}

export function webProof(root, inputs) {
  if (!inputs) return null;
  try {
    const dist = join(root, "apps/web/dist");
    if (!lstatSync(dist).isDirectory()) return null;
    const contents = webDigest(dist);
    checkWeb(dist, "", { sameOrigin: true });
    return digest(JSON.stringify([inputs, contents]));
  } catch {
    return null;
  }
}

export function reuseDevelopmentWeb(root, env, run = execute) {
  const proof = env.CI_WEB_PROOF;
  if (!proof || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const start = performance.now();
  const reuse = webProof(root, webInputs(root, env, run)) === proof;
  if (env.GITHUB_STEP_SUMMARY) {
    const elapsed = Math.round(performance.now() - start);
    const compile = Number(env.CI_WEB_COMPILE_MS);
    const overhead = Number(env.CI_WEB_PROOF_MS);
    const estimate =
      reuse && Number.isSafeInteger(compile) && Number.isSafeInteger(overhead)
        ? ` Estimated compile time saved after checks is ${compile - overhead - elapsed}ms, using the first compile as the baseline.`
        : "";
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `Production H5 Web bundle ${reuse ? "reused" : "rejected, rebuilding"}. Verification took ${elapsed}ms. Same workspace, 0 transfer bytes and 0ms transfer time.${estimate}\n`,
    );
  }
  return reuse;
}
