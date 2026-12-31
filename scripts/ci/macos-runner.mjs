import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const workflows = new Set([
  ".github/workflows/ci.yml",
  ".github/workflows/ci-rust.yml",
  ".github/workflows/nightly.yml",
  ".github/workflows/nightly-ios.yml",
]);
const hour = 60 * 60_000;

// Packaging uses the same hosted pools. Only flexible checks consume this
// signal. A release still requires each of its architecture-specific runners.
function sharesHostedPools(run) {
  if (workflows.has(run.path)) return true;
  if (run.path === ".github/workflows/nightly-build.yml") return run.head_branch === "main";
  return (
    (run.path === ".github/workflows/release.yml" || run.path === ".github/workflows/release-mobile.yml") &&
    run.event === "workflow_dispatch" &&
    (run.head_branch === "main" || run.head_branch?.startsWith("release/"))
  );
}

// On a partial rerun GitHub can copy a cancelled job with a null runner ID.
// Its original completion time precedes the creation of the copy.
function carried(job) {
  return job.runner_id === null && job.run_attempt > 1 && Date.parse(job.completed_at) < Date.parse(job.created_at);
}

function unassigned(job) {
  return (
    job.status === "completed" &&
    job.conclusion === "cancelled" &&
    (job.runner_id === 0 || carried(job)) &&
    !job.runner_name &&
    Array.isArray(job.steps) &&
    job.steps.length === 0 &&
    job.labels?.length === 1 &&
    ["macos-15", "macos-15-intel"].includes(job.labels[0])
  );
}

export function chooseMacosRunner(api, { repository, branch, runId, attempt, nightlyJob, now = Date.now() }) {
  const primary = "macos-15";
  const fallback = "macos-15-intel";
  if (nightlyJob === "ios" && attempt === 1) {
    const { jobs } = api(`runs/${runId}/jobs?per_page=100`);
    const waiting = new Set(
      jobs
        .filter(
          (job) =>
            job.status === "queued" &&
            !job.runner_id &&
            !job.runner_name &&
            job.labels?.length === 1 &&
            now - Date.parse(job.created_at) >= 60_000,
        )
        .map((job) => job.labels[0]),
    );
    if (waiting.has(primary) !== waiting.has(fallback)) {
      const busy = waiting.has(primary) ? primary : fallback;
      return {
        runner: busy === primary ? fallback : primary,
        reason: `A ${busy} job has waited at least one minute in this Nightly run.`,
      };
    }
  }
  let candidates;
  if (attempt > 1) {
    // Rerun the selector and its dependents to reconsider capacity for the same commit.
    const path = `runs/${runId}/attempts/${attempt - 1}`;
    const { conclusion } = api(path);
    const partial = attempt > 2 && conclusion === "cancelled";
    candidates = conclusion === "failure" || partial ? [{ path, since: null, partial }] : [];
  } else {
    const since = (run) => now - (branch && run.head_branch === branch ? 2 : 1) * hour;
    candidates = api("runs?status=failure&per_page=10")
      .workflow_runs.filter(
        (run) =>
          run.conclusion === "failure" &&
          sharesHostedPools(run) &&
          run.head_repository?.full_name === repository &&
          Number.isSafeInteger(run.id) &&
          String(run.id) !== String(runId) &&
          Date.parse(run.updated_at) >= since(run),
      )
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
      .map((run) => ({ path: `runs/${run.id}`, since: since(run) }));
  }
  for (const { path, since, partial } of candidates) {
    const { jobs } = api(`${path}/jobs?per_page=100`);
    if (partial) {
      // A copied cancellation can mark the whole retry cancelled. Never use
      // fresh cancellations from a stopped or superseded run as capacity signals.
      const gateFailed = jobs.some(
        (job) => ["CI gate", "Nightly gate"].includes(job.name) && job.conclusion === "failure",
      );
      if (!gateFailed || jobs.some((job) => job.conclusion === "cancelled" && !carried(job))) continue;
    }
    const missed = jobs.filter((job) => unassigned(job) && (since === null || Date.parse(job.completed_at) >= since));
    if (!missed.length) continue;
    // Two acquisition failures can finish seconds apart. Their order says
    // nothing about available capacity, so keep the normal Nightly split.
    const label = missed[0].labels[0];
    if (missed.some((job) => job.labels[0] !== label)) {
      return {
        runner: nightlyJob === "runtime" ? fallback : primary,
        reason: "Both macOS pools had unassigned jobs in the same run. Keeping the default pool for this check.",
      };
    }
    return {
      runner: label === primary ? fallback : primary,
      reason: `Job ${missed[0].id} received no ${label} runner.`,
    };
  }
  if (nightlyJob === "runtime") return { runner: fallback, reason: "Split Nightly runtime checks from Rust." };
  return { runner: primary, reason: "No recent unassigned macOS job found." };
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/actions/${path}`], {
        encoding: "utf8",
        timeout: 10_000,
      }),
    );

  let choice;
  try {
    choice = chooseMacosRunner(api, {
      repository: GITHUB_REPOSITORY,
      branch: process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME,
      runId: GITHUB_RUN_ID,
      attempt: Number(GITHUB_RUN_ATTEMPT),
      nightlyJob: process.env.NIGHTLY_JOB,
    });
  } catch {
    choice = { runner: "macos-15", reason: "Runner history unavailable. Using the default pool." };
  }
  const summary = `macOS runner: ${choice.runner}. ${choice.reason}`;
  console.log(summary);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `intel=${choice.runner === "macos-15-intel"}\n`);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${summary}\n`);
}
