import { execFileSync } from "node:child_process";
import { appendFileSync, globSync } from "node:fs";
import { join } from "node:path";
import { shaPattern } from "./dev-plan.mjs";
import { webBuild, webInputs, webProof } from "./dev-web.mjs";

export function commands(task, p, temp) {
  if (!p.tasks.includes(task) || !shaPattern.test(p.base)) throw new Error("Unexpected task or comparison base");
  if (task === "policy")
    return [
      ["pnpm", "check:ci"],
      [
        "node",
        "--test",
        ...globSync([
          "scripts/ci/*.test.mjs",
          "scripts/release*.test.mjs",
          "scripts/distribution-notices.test.mjs",
          "scripts/npm/*/*.test.mjs",
        ]),
      ],
      ["pnpm", "--filter", "@ramulus/i18n", "test", "src/docs-i18n.test.ts"],
    ];
  if (task === "types" || task === "types-host" || task === "types-ui") {
    const filters =
      task === "types"
        ? p.full
          ? []
          : [`--filter=...[${p.base}]`]
        : [`--filter=@ramulus/${task === "types-ui" ? "workbench-ui" : "host"}`];
    const turbo = ["pnpm", "exec", "turbo", "run"];
    return [
      [...turbo, "typecheck", ...filters],
      ...(task === "types"
        ? [[...turbo, "test", "--filter=!@ramulus/host", "--filter=!@ramulus/workbench-ui", ...filters]]
        : []),
    ];
  }
  const shard = /^(host|workbench-ui)-(\d+)-(\d+)$/.exec(task);
  if (shard)
    return [
      [
        "pnpm",
        "--filter",
        `@ramulus/${shard[1]}`,
        "test",
        `--shard=${shard[2]}/${shard[3]}`,
        "--reporter=github-actions",
        "--reporter=default",
        "--reporter=junit",
        `--outputFile.junit=${join(temp, "junit.xml")}`,
      ],
    ];
  const build = /^build-(web|desktop|mobile)$/.exec(task);
  if (build) {
    const client = build[1];
    const dir = `apps/${client}${client === "desktop" ? "/out" : "/dist"}`;
    return [
      client === "web" ? webBuild : ["pnpm", "--filter", `@ramulus/${client}`, "build"],
      ["node", "scripts/ci/bundle-sizes.mjs", client, dir, "--enforce-budget"],
      ...(client === "desktop"
        ? [["xvfb-run", "-a", "node", "scripts/ci/smoke-electron.mjs", "--root", join(temp, "electron"), "--json"]]
        : []),
    ];
  }
  if (task === "visual") return [["node", "scripts/accept-visual.mjs", join(temp, "evidence"), p.scenario]];
  if (task === "acceptance")
    return [
      [
        "node",
        "scripts/ci/acceptance-report.mjs",
        "--root",
        join(temp, "accept"),
        "--browser-smoke",
        "--tablet-cdp",
        "--skip-screenshots",
        "--json",
        ...(p.prodH5 ? ["--prod-h5", "--build"] : []),
        ...(p.multiHost ? ["--multi-host"] : []),
      ],
    ];
  throw new Error("Unknown development task");
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export function checkoutPlan(task, p, read = git) {
  if (!shaPattern.test(p.head) || read("rev-parse", "HEAD") !== p.head) throw new Error("Checkout mismatch");
  if (task !== "types" || p.full) return p;
  if (!shaPattern.test(p.base)) throw new Error("Invalid comparison base");
  try {
    // A retry may run after the base disappears. Keep both Turbo commands
    // and widen them instead of trusting an incomplete comparison.
    if (read("rev-parse", "--is-shallow-repository") === "false" && read("merge-base", "--", "HEAD", p.base) === p.base)
      return p;
  } catch {
    // Missing objects require the unfiltered plan.
  }
  return { ...p, full: true };
}

export function runDevelopmentTask(task, p, root, env, run, read = git, inputs = webInputs) {
  const effective = checkoutPlan(task, p, read);
  if (effective !== p) console.warn("Comparison unavailable. Running unfiltered workspace checks.");
  const launch = { ...env };
  if (["build-web", "build-mobile", "acceptance", "visual"].includes(task)) {
    if (
      !/^[0-9a-f]{7,40}$/.test(p.buildSha) ||
      !p.head.startsWith(p.buildSha) ||
      !/^[0-9a-f]{4,40}$/.test(p.sourceSha) ||
      !p.head.startsWith(p.sourceSha)
    ) {
      throw new Error("Invalid planned revision abbreviations");
    }
    const dirty = read("status", "--porcelain");
    launch.VITE_RAMULUS_BUILD_SHA ||= p.buildSha + (dirty ? "-dirty" : "");
    launch.CI_SOURCE_SHA = p.sourceSha;
    if (p.buildTime && p.prodH5 && p.tasks.includes("build-web") && ["build-web", "acceptance"].includes(task))
      launch.VITE_RAMULUS_BUILD_TIME ||= p.buildTime;
  }
  const paired = task === "build-web" && p.prodH5 && p.tasks.includes("acceptance");
  const start = performance.now();
  const identity = paired ? inputs(root, launch) : null;
  const setup = performance.now() - start;
  for (const command of commands(task, effective, env.RUNNER_TEMP)) {
    const before = performance.now();
    run(command, launch);
    if (command !== webBuild || !identity) continue;
    const built = performance.now();
    const proof = webProof(root, identity);
    if (proof) {
      const compile = Math.round(built - before);
      const overhead = Math.round(setup + performance.now() - built);
      appendFileSync(env.GITHUB_OUTPUT, `proof=${proof}\ncompile_ms=${compile}\nproof_ms=${overhead}\n`);
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `Same-origin Web compilation took ${compile}ms. Input and output checks took ${overhead}ms.\n`,
      );
    }
  }
}

if (import.meta.main) {
  runDevelopmentTask(
    process.env.TASK,
    JSON.parse(process.env.PLAN),
    process.cwd(),
    process.env,
    ([cmd, ...args], env) => execFileSync(cmd, args, { stdio: "inherit", env }),
  );
}
