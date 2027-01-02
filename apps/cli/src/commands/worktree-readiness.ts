import { HostRequestError } from "@ramulus/client/errors";
import type { HostClient } from "@ramulus/client/host-client";
import type { GitPrStatusResult, WorktreeReadiness } from "@ramulus/core";
import { requireHostMethod } from "../framework/client.ts";
import { cliText } from "../i18n.ts";

const reasons = {
  checkout_available: ["Tracked files are available", "已有可读的受跟踪文件"],
  check_target: ["Check a specific file or package", "请检查具体文件或包"],
  source_present: ["Requested source is present", "目标源码已检出"],
  package_unavailable: ["Check the missing package directory or manifest", "请检查缺失的包目录或清单"],
  package_present: ["Package directory and manifest are present", "包目录和清单已检出"],
  file_excluded: ["Expand the selected folder to read the file", "需补齐文件所在目录"],
  file_unavailable: ["Check the file status before making changes", "请先核对文件状态，保留本地改动"],
  selection_unverified: ["Could not verify the selection at HEAD", "无法核实当前提交中的目标"],
  checkout_unknown: ["Could not verify checkout coverage", "无法核实检出范围"],
  full_checkout: ["Full checkout at HEAD", "当前提交已完整检出"],
  sparse_scope: ["Selected directories only", "仅检出所选目录"],
  missing_files: ["Tracked files are deleted or skipped", "有受跟踪文件被删除或跳过"],
  check_submodules: ["Check submodule contents separately", "需单独检查子模块内容"],
  local_files: ["Search the local working tree", "可搜索本地工作树"],
  local_files_plus_git_index: ["Also search skipped files in the index", "全仓搜索还需查索引中跳过的文件"],
  run_check: ["Run the relevant test or build", "需运行相关测试或构建"],
  dependency_blocked: ["Inspect package inputs and links", "请核对包配置和依赖链接"],
  missing_links: ["Prepare the missing dependencies", "需补齐缺失的依赖链接"],
  detached_head: ["Choose a source branch", "需确定来源分支"],
  uncommitted_changes: ["Review local changes outside the PR", "请检查未包含在 PR 中的本地改动"],
  pr_base_unknown: ["Verify the intended base branch", "需核实目标分支"],
  no_committed_diff: ["No committed changes to submit", "尚无已提交的差异"],
  merge_conflicts: ["Resolve merge conflicts", "需解决合并冲突"],
  refresh_pr: ["Use --refresh to check conflicts and GitHub", "加 --refresh 检查冲突并查询 GitHub"],
  pr_lookup_unknown: ["Could not verify the PR on GitHub", "无法确认 GitHub 上的 PR 状态"],
  pr_revision_changed: [
    "Check the PR head and base against the local commits",
    "请核对 PR 的来源和目标提交是否与本地一致",
  ],
  pr_evidence_incomplete: ["Recheck the base and committed changes", "请复查基线和已提交改动"],
  review_checks: ["Review the diff and run required checks", "请复核差异并运行必要检查"],
  existing_pr: ["Check the open PR, its reviews and CI", "请检查已有 PR 的评审和 CI"],
} as const;

type Decision = {
  status: "ready" | "partial" | "needs_check" | "blocked" | "unknown";
  code: keyof typeof reasons;
};

function checkoutCoverage({ checkoutMode, changes, index }: WorktreeReadiness): Decision {
  if (!checkoutMode || !changes || changes.unmerged || !index || index.assumedUnchanged)
    return { status: "unknown", code: "checkout_unknown" };
  if (checkoutMode === "sparse") return { status: "partial", code: "sparse_scope" };
  if (changes.deleted || index.skipped) return { status: "partial", code: "missing_files" };
  if (index.submodules) return { status: "needs_check", code: "check_submodules" };
  return { status: "ready", code: "full_checkout" };
}

function sourceAvailability(local: WorktreeReadiness, selected: boolean): Decision {
  const { file, dependencies: deps } = local;
  if (file?.status === "excluded") return { status: "blocked", code: "file_excluded" };
  if (file && file.status !== "present") return { status: "blocked", code: "file_unavailable" };
  if (file) return { status: "ready", code: "source_present" };
  if (deps?.targetsPresent === false) return { status: "blocked", code: "package_unavailable" };
  if (deps?.targetsPresent) return { status: "ready", code: "package_present" };
  if (selected) return { status: "unknown", code: "selection_unverified" };
  if (
    local.index?.populated &&
    !local.index.assumedUnchanged &&
    local.changes &&
    !local.changes.deleted &&
    !local.changes.unmerged
  )
    return { status: "ready", code: "checkout_available" };
  return { status: "needs_check", code: "check_target" };
}

function development(local: WorktreeReadiness, source: Decision): Decision {
  const { dependencies: deps } = local;
  if (local.changes?.unmerged) return { status: "blocked", code: "merge_conflicts" };
  if (source.status === "blocked") return source;
  if (deps?.status === "blocked") return { status: "blocked", code: "dependency_blocked" };
  if (deps?.status === "missing_links") return { status: "blocked", code: "missing_links" };
  if (source.status !== "ready") return source;
  return { status: "needs_check", code: "run_check" };
}

function delivery(local: WorktreeReadiness, refresh: boolean, lookup: GitPrStatusResult | null): Decision {
  const { base, branch, changes } = local;
  if (!branch) return { status: "blocked", code: "detached_head" };
  if (changes?.unmerged) return { status: "blocked", code: "merge_conflicts" };
  if (changes && (changes.staged || changes.unstaged || changes.untracked))
    return { status: "blocked", code: "uncommitted_changes" };
  if (!base || base.branch === branch) return { status: "unknown", code: "pr_base_unknown" };
  if (lookup && (lookup.pr?.state === "OPEN" ? lookup.pr.baseRefName : lookup.defaultBaseBranch) !== base.branch)
    return { status: "unknown", code: "pr_base_unknown" };
  if (
    lookup?.pr?.state === "OPEN" &&
    (lookup.pr.isCrossRepository !== false ||
      lookup.pr.headRefOid !== local.commit ||
      lookup.pr.baseRefOid !== base.commit)
  )
    return { status: "unknown", code: "pr_revision_changed" };
  if (base.hasDiff === false) return { status: "blocked", code: "no_committed_diff" };
  if (base.cleanMerge === false) return { status: "blocked", code: "merge_conflicts" };
  if (!changes || !base.hasDiff || !local.index || local.index.assumedUnchanged)
    return { status: "unknown", code: "pr_evidence_incomplete" };
  if (!refresh) return { status: "needs_check", code: "refresh_pr" };
  if (!lookup) return { status: "unknown", code: "pr_lookup_unknown" };
  if (!base.cleanMerge) return { status: "unknown", code: "pr_evidence_incomplete" };
  return { status: "needs_check", code: lookup.pr?.state === "OPEN" ? "existing_pr" : "review_checks" };
}

// A failed supplemental probe must not erase independent local evidence.
// Propagate access failures and never retry a request under another identity.
function unavailable(error: unknown): null {
  if (error instanceof HostRequestError && (error.status === 401 || error.status === 403)) throw error;
  return null;
}

export async function assessWorktree(
  client: HostClient,
  workspaceId: string,
  path: string | undefined,
  packages: string[],
  refresh: boolean,
  env: NodeJS.ProcessEnv,
) {
  const [result, pr] = await Promise.all([
    requireHostMethod(client, "worktreeReadiness")(workspaceId, {
      ...(path ? { file: path } : {}),
      packages,
      checkConflicts: refresh,
    }),
    refresh ? client.gitPrStatus?.(workspaceId, { refresh: true, readiness: true }).catch(unavailable) : null,
  ]);
  const { branch, commit, checkoutMode, file: fileCheck, dependencies: packageCheck, ...evidence } = result;
  const file = path && fileCheck?.commit === commit && fileCheck.file === path ? fileCheck : null;
  const deps = packages.length && packageCheck?.commit === commit && packageCheck.targets.length ? packageCheck : null;
  const local = { ...result, file, dependencies: deps };
  const known = !!(
    branch &&
    pr?.branch === branch &&
    pr.ghStatus === "ready" &&
    !pr.ghMessage &&
    pr.repoSlug &&
    (!pr.pr || pr.pr.headRefName === branch)
  );
  const complete = checkoutCoverage(local);
  const searchable: Decision =
    complete.status === "ready"
      ? { status: "ready", code: "local_files" }
      : complete.code === "sparse_scope" && local.coneMode === true && !local.changes?.deleted
        ? { status: "needs_check", code: "local_files_plus_git_index" }
        : complete.code === "check_submodules"
          ? complete
          : { status: "unknown", code: "checkout_unknown" };
  const minimumUsable = sourceAvailability(local, !!path || packages.length > 0);
  const readiness = {
    minimumUsable,
    complete,
    searchable,
    developmentReady: development(local, minimumUsable),
    prReady: delivery(local, refresh, known ? pr : null),
  };
  const data = {
    workspaceId,
    branch,
    commit,
    checkoutMode,
    readiness,
    evidence: {
      ...evidence,
      file: file ? { file: file.file, status: file.status } : null,
      dependencies: deps
        ? {
            status: deps.status,
            targets: deps.targets,
            targetsPresent: deps.targetsPresent,
            checkedLinks: deps.checkedLinks,
            issues: deps.issues,
          }
        : null,
      pr: refresh
        ? {
            known,
            number: pr?.pr?.number ?? null,
            state: pr?.pr?.state ?? null,
            baseBranch: pr?.pr?.state === "OPEN" ? pr.pr.baseRefName : (pr?.defaultBaseBranch ?? null),
          }
        : null,
    },
  };
  const line = (en: string, zh: string, item: Decision) => {
    const [english, chinese] = reasons[item.code];
    return `${cliText(en, zh, env)} · ${cliText(english, chinese, env)}`;
  };
  return {
    data,
    renderText: () =>
      [
        line("Source", "源码", readiness.minimumUsable),
        line("Checkout", "检出", complete),
        line("Search", "搜索", searchable),
        line("Development", "开发", readiness.developmentReady),
        line("PR", "PR", readiness.prReady),
      ].join("\n"),
  };
}
