// This runs on hosted Linux before any runner is selected or a Nightly version is reserved.
import { appendFileSync } from "node:fs";
import { createGhApi, NIGHTLY_REPOSITORY } from "./nightly-qualify.mjs";
import { isReleaseBranch } from "./release.mjs";

export function authorizeMac(env, api) {
  const ref = env.GITHUB_REF;
  const workflow = (name) => env.GITHUB_WORKFLOW_REF === `${NIGHTLY_REPOSITORY}/.github/workflows/${name}.yml@${ref}`;
  const actor = env.GITHUB_ACTOR;
  if (
    env.GITHUB_REPOSITORY !== NIGHTLY_REPOSITORY ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    !ref?.startsWith("refs/heads/") ||
    !(workflow("release") ? isReleaseBranch(ref.slice("refs/heads/".length)) : ref === "refs/heads/main") ||
    !actor ||
    env.GITHUB_TRIGGERING_ACTOR !== actor
  ) {
    throw new Error("A maintainer Mac requires a fresh manual dispatch on a protected upstream branch.");
  }

  const target = env.MACOS_TARGET;
  let jobs;
  if (workflow("nightly")) {
    const plan = JSON.parse(env.NIGHTLY_PLAN);
    const checks = { ios: plan.ios, runtime: plan.platformMacos, rust: plan.rust };
    jobs = Object.keys(checks).filter((check) => target === "all" || check === target);
    if (jobs.some((check) => checks[check] !== true)) {
      throw new Error("The Nightly plan must include each requested Mac check.");
    }
  } else if (workflow("nightly-ios") && target === "ios") {
    jobs = ["ios"];
  } else if ((workflow("nightly-build") || workflow("release")) && ["arm64", "x64"].includes(target)) {
    if (!["true", "false"].includes(env.MACOS_SIGNED)) throw new Error("Missing macOS signing plan.");
    if (env.MACOS_SIGNED === "true" && env.MAINTAINER_MACOS_SIGNING !== "enabled") {
      throw new Error("Signed packaging on a maintainer Mac is disabled. Use hosted runners or an unsigned rehearsal.");
    }
    jobs = env.RELEASE_SCOPE === "host-npm" ? [`host-${target}`] : [`desktop-${target}`, `host-${target}`];
  }
  if (!jobs?.length) throw new Error("Unexpected maintainer Mac workflow or target.");

  // GitHub folds Maintain into the legacy 'write' permission. Require the actual role.
  const role = api(`collaborators/${encodeURIComponent(actor)}/permission`).role_name;
  if (!["admin", "maintain"].includes(role)) throw new Error("The upstream Maintain or Admin role is required.");
  return { target, jobs };
}

if (import.meta.main) {
  const env = process.env;
  const { target, jobs } = authorizeMac(env, createGhApi(NIGHTLY_REPOSITORY, env.GH_TOKEN));
  appendFileSync(env.GITHUB_OUTPUT, `target=${target}\n`);
  const summary = [
    "### Maintainer Mac",
    `Dispatch \`${env.GITHUB_SHA}\` · Source \`${env.SOURCE_SHA || env.GITHUB_SHA}\` · Requested by @${env.GITHUB_ACTOR}`,
    "",
    "Use a fresh disposable Mac VM for each queued target. Run the matching command from the runner directory.",
    "",
    ...jobs.map((job) => `- \`bash /path/to/run-maintainer-mac.sh ${env.GITHUB_RUN_ID} ${env.GITHUB_SHA} ${job}\``),
    "",
  ];
  appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join("\n"));
}
