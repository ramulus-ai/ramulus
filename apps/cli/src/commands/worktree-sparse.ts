import type { HostClient } from "@ramulus/client/host-client";
import {
  additionalSparsePaths,
  type CommandOf,
  type Receipt,
  type WorktreeDependencyCheck,
  type WorktreeSparseCheckoutMode,
  type WorktreeSparseFile,
  WorktreeSparseFilePath,
} from "@ramulus/core";
import { flagBool, flagStr, type ParsedArgs } from "../framework/args.ts";
import { isAgentMode, requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import {
  assertReceiptAccepted,
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_USAGE,
  formatErrorEnvelope,
} from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { assessWorktree } from "./worktree-readiness.ts";

const workspaceFlag: FlagDoc = { name: "workspace", type: "string", description: "Repository root Workspace ID" };
const fileFlag: FlagDoc = { name: "file", type: "string", description: "One repository-relative file to check" };
const pathFlag: FlagDoc = { name: "path", type: "string[]", description: "Repository-relative directory (repeatable)" };
const packageFlag: FlagDoc = {
  name: "package",
  type: "string[]",
  description: "Package name or directory and its local dependencies (repeatable)",
};
export const sparseCreationFlags: FlagDoc[] = [
  { ...pathFlag, name: "sparse-path", description: "Experimental · Directory to check out (repeatable)" },
  { ...packageFlag, name: "sparse-package", description: "Experimental · Package and local dependencies (repeatable)" },
];
export const sparseCreationHelpZh: Record<string, string> = {
  "sparse-path": "实验性 · 限定检出的仓库目录，可重复指定",
  "sparse-package": "实验性 · 包名或目录及其本地依赖，可重复指定",
};

function values(parsed: ParsedArgs, name: string, env: NodeJS.ProcessEnv): string[] {
  return (parsed.flags.get(name) ?? []).map((value) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "missing_argument",
        message: cliText(`--${name} requires a value`, `请为 --${name} 提供参数值`, env),
      });
    }
    return value;
  });
}

function sparseFile(parsed: ParsedArgs, env: NodeJS.ProcessEnv): string | undefined {
  const files = values(parsed, "file", env);
  if (files.length > 1 || (files.length && !WorktreeSparseFilePath.safeParse(files[0]).success))
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_sparse_path",
      message: cliText("Provide one repository-relative file.", "请提供一个相对仓库根目录的文件路径。", env),
    });
  return files[0];
}

/** Omit absent fields to preserve regular creation and receipt replay on older Hosts. */
export function sparseCreationOptions(parsed: ParsedArgs, creating: boolean, env: NodeJS.ProcessEnv) {
  const paths = values(parsed, "sparse-path", env);
  const packages = values(parsed, "sparse-package", env);
  if (!creating && (paths.length || packages.length)) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_sparse_selection",
      message: cliText(
        "Use --new-worktree with --sparse-path or --sparse-package.",
        "请将 --sparse-path 或 --sparse-package 与 --new-worktree 一起使用。",
        env,
      ),
    });
  }
  return { ...(paths.length ? { sparsePaths: paths } : {}), ...(packages.length ? { sparsePackages: packages } : {}) };
}

function workspace(args: string[], parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  const ids = [...args, ...values(parsed, "workspace", env)];
  const id = ids[0] ?? env.RAMULUS_WORKSPACE_ID;
  if (!id || ids.length > 1) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_workspace",
      message: cliText("Specify one Workspace ID.", "请指定一个工作区 ID。", env),
    });
  }
  return id;
}

function dependencyResult(check: WorktreeDependencyCheck, env: NodeJS.ProcessEnv) {
  const states = {
    blocked: cliText("Review the inputs and links before installing", "安装前请检查输入文件和链接", env),
    missing_links: cliText("Local links are missing", "缺少本地依赖链接", env),
    links_verified: cliText("Local workspace links verified", "本地工作区链接已核对", env),
    no_local_links: cliText("No required local links to check", "没有需要检查的本地链接", env),
  };
  const labels = {
    unsupported: cliText("Unsupported pnpm layout or selection", "不支持的 pnpm 布局或选择范围", env),
    missing_input: cliText("Missing input", "缺少输入文件或目录", env),
    changed_input: cliText("Input differs from HEAD", "输入文件与 HEAD 不一致", env),
    unsafe_path: cliText("Check directory or symlink", "请检查目录或符号链接", env),
    missing_link: cliText("Missing link", "缺少链接", env),
    wrong_link: cliText("Unexpected link target", "链接指向错误", env),
    unreadable: cliText("Cannot inspect", "无法检查", env),
  };
  return {
    data: check,
    renderText: () =>
      [
        states[check.status],
        `${cliText("Commit", "提交", env)} ${terminalText(check.commit)}`,
        ...check.issues.map(
          (issue) =>
            `${labels[issue.kind]}  ${terminalText(issue.path)}${issue.expected ? ` → ${terminalText(issue.expected)}` : ""}`,
        ),
        ...(check.install ? [terminalText(check.install.command)] : []),
      ].join("\n"),
  };
}

function fileResult(check: WorktreeSparseFile, env: NodeJS.ProcessEnv) {
  const labels = {
    excluded: cliText("Folder to add", "可补齐的目录", env),
    present: cliText("File already present", "文件已存在", env),
    local_change: cliText("Review local changes or deletions", "请检查本地修改或删除记录", env),
    untracked: cliText(
      "File absent from HEAD. Check the path or build steps.",
      "当前提交中没有此文件。请检查路径或生成步骤。",
      env,
    ),
    unsafe: cliText("Check the file type and symbolic links", "请检查文件类型和符号链接", env),
    unsupported: cliText("This checkout cannot be expanded by file", "当前检出范围不支持按文件扩展", env),
  };
  return {
    data: check,
    renderText: () =>
      [
        `${labels[check.status]}  ${terminalText(check.status === "excluded" ? check.directory : check.file)}`,
        `${cliText("Commit", "提交", env)} ${terminalText(check.commit)}`,
      ].join("\n"),
  };
}

function samePackageSelection(
  before: WorktreeDependencyCheck,
  after: Pick<WorktreeDependencyCheck, "commit" | "targets">,
) {
  return (
    before.commit === after.commit &&
    before.targets.length === after.targets.length &&
    before.targets.every((path, index) => path === after.targets[index])
  );
}

// Keep the final inspection visible even in output v2, which normally summarizes
// a mutation by its receipt. A successful add alone says nothing about links.
function ensured(
  workspaceId: string,
  check: ReturnType<typeof fileResult> | ReturnType<typeof dependencyResult>,
  addedPaths: string[],
  receipt: Receipt | null,
  env: NodeJS.ProcessEnv,
  checkoutMode?: WorktreeSparseCheckoutMode,
) {
  const ready = "file" in check.data ? check.data.status === "present" : check.data.status !== "blocked";
  const data = { workspaceId, ready, readyFor: ready ? "source" : null, checkoutMode, ...check.data, addedPaths };
  return {
    data,
    receipt,
    summary: () => ({ data }),
    quietValue: data.status,
    renderText: () =>
      [
        ...addedPaths.map((path) => `${cliText("Added", "已添加", env)}  ${terminalText(path)}`),
        check.renderText(),
      ].join("\n"),
  };
}

async function prepareDependencies(
  client: HostClient,
  workspaceId: string,
  packages: string[],
  commit: string,
  commandId: string | undefined,
  env: NodeJS.ProcessEnv,
  expected?: WorktreeDependencyCheck,
) {
  const inspect = requireHostMethod(client, "worktreeDependencies");
  const receipt = assertReceiptAccepted(
    await client.command("worktree.deps.prepare", { workspaceId, packages, commit }, commandId),
    "worktree deps prepare",
  );
  const result = receipt.result;
  const incomplete = () =>
    new CliError({
      code: "worktree_verification_incomplete",
      exitCode: EXIT_CONFLICT,
      commandId: receipt.commandId,
      detail: { workspaceId, receipt },
      message: cliText("Recheck dependencies before retrying.", "请先复查依赖状态，再决定是否重试。", env),
    });
  if (!result || result.workspaceId !== workspaceId || result.commit !== commit) throw incomplete();
  if (result.status === "review_required") {
    const data = { workspaceId, commit, status: result.status, reason: result.reason } as const;
    return {
      data,
      receipt,
      summary: () => ({ data }),
      renderText: () =>
        `${cliText("Preparation needs review", "依赖准备需要检查", env)} · ${terminalText(result.reason ?? "")}`,
    };
  }
  if (result.status !== "prepared" && result.status !== "reused") throw incomplete();
  const check = await inspect(workspaceId, packages).catch(() => null);
  if (
    !check ||
    check.commit !== commit ||
    (expected && !samePackageSelection(expected, check)) ||
    (check.status !== "links_verified" && check.status !== "no_local_links")
  )
    throw incomplete();
  const count = Number(result.repairedLinks);
  const data = {
    workspaceId,
    ...check,
    preparation: result.status,
    ...(result.status === "prepared" && Number.isSafeInteger(count) && count > 0 ? { repairedLinks: count } : {}),
  };
  return { data, receipt, summary: () => ({ data }), renderText: dependencyResult(check, env).renderText };
}

async function ensureInputs(
  client: HostClient,
  id: string,
  file: string | undefined,
  packages: string[],
  commandId: string | undefined,
  env: NodeJS.ProcessEnv,
) {
  let receipt: Receipt | null = null;
  const add = async (review: NonNullable<CommandOf<"worktree.sparse.add">["review"]>) =>
    assertReceiptAccepted(
      await client.command(
        "worktree.sparse.add",
        { workspaceId: id, paths: [], review, ...(packages.length ? { sparsePackages: packages } : {}) },
        commandId,
      ),
      "worktree ensure",
    );
  const checkAddition = ({ result }: Receipt) => {
    if (result?.workspaceId !== id || result.sparseMode !== "sparse" || (file && result.checkedFile !== file))
      throw new Error("inconsistent_receipt");
  };
  try {
    if (file) {
      const inspect = requireHostMethod(client, "workspaceSparseFile");
      const before = await inspect(id, file);
      if (
        before.file !== file ||
        (before.status === "excluded" &&
          (!file.includes("/") || before.directory !== file.slice(0, file.lastIndexOf("/"))))
      ) {
        throw new CliError({
          exitCode: EXIT_CONFLICT,
          code: "invalid_sparse_path",
          message: cliText("The Host returned a different file or folder.", "主机返回的文件或目录与请求不符。", env),
        });
      }
      if (before.status !== "excluded") return ensured(id, fileResult(before, env), [], null, env);
      receipt = await add({ file, currentPaths: before.currentPaths, commit: before.commit });
      checkAddition(receipt);
      const after = await inspect(id, file);
      if (after.status !== "present" || after.file !== file || after.commit !== before.commit)
        throw new Error("file_unverified");
      return ensured(id, fileResult(after, env), [before.directory], receipt, env);
    }

    const links = requireHostMethod(client, "worktreeDependencies");
    const inspectScope = requireHostMethod(client, "workspaceSparseCheckout");
    const scope = await inspectScope(id);
    if (scope.mode === "full")
      return ensured(id, dependencyResult(await links(id, packages), env), [], null, env, scope.mode);
    if (!scope.coneMode) {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: "sparse_checkout_non_cone",
        message: cliText(
          "Preserve the existing Git patterns. Check the package manually.",
          "已保留现有 Git 模式，请手动检查包。",
          env,
        ),
      });
    }
    // Reuse the graph already read for dependency checks. Older Hosts can
    // still supply the plan separately at the inspected revision.
    const before = await links(id, packages);
    const inspection = () => ensured(id, dependencyResult(before, env), [], null, env, scope.mode);
    if (
      before.status === "blocked" &&
      (!before.issues.length ||
        before.issues.length >= 64 ||
        before.issues.some((issue) => issue.kind !== "missing_input"))
    )
      return inspection();
    let paths = before.paths;
    if (!paths) {
      const plan = await requireHostMethod(client, "workspaceSparsePlan")(id, { packages, ref: before.commit });
      if (!samePackageSelection(before, plan)) {
        throw new CliError({
          exitCode: EXIT_CONFLICT,
          code: "sparse_ref_changed",
          message: cliText("The package selection changed. Check it again.", "包选择范围已变化，请重新检查。", env),
        });
      }
      paths = plan.paths;
    }
    const additions = additionalSparsePaths(scope.paths, paths);
    if (!additions.length) return inspection();
    // A missing ancestor of an excluded package is expected. Missing
    // lockfiles, included manifests and unrelated inputs need investigation.
    if (
      before.issues.some(
        (issue) =>
          issue.kind === "missing_input" &&
          !additions.some(
            (dir) => dir === issue.path || dir.startsWith(`${issue.path}/`) || issue.path === `${dir}/package.json`,
          ),
      )
    ) {
      return inspection();
    }
    receipt = await add({ commit: before.commit, currentPaths: scope.paths });
    checkAddition(receipt);
    // A replayed receipt does not establish the checkout's current scope.
    const [actual, after] = await Promise.all([inspectScope(id), links(id, packages)]);
    if (
      actual.mode !== "sparse" ||
      !actual.coneMode ||
      additionalSparsePaths(actual.paths, [...scope.paths, ...paths]).length ||
      !samePackageSelection(before, after)
    ) {
      throw new Error("package_unverified");
    }
    return ensured(id, dependencyResult(after, env), additions, receipt, env, actual.mode);
  } catch (error) {
    // Never report an accepted mutation as failed, or replay it when a
    // follow-up read fails. Preserve the original command ID for recovery.
    if (!receipt) throw error;
    throw new CliError({
      code: "worktree_verification_incomplete",
      exitCode: EXIT_CONFLICT,
      commandId: receipt.commandId,
      detail: { workspaceId: id, receipt },
      message: cliText(
        "The Host accepted the addition. Verify the file or dependency links before continuing.",
        "主机已接受添加请求。请先核对文件或依赖链接，再继续操作。",
        env,
      ),
    });
  }
}

export function registerSparseCommands(registry: CommandRegistry): void {
  registry.register({
    family: "worktree",
    subcommand: "readiness",
    summary:
      "Experimental · Check source, checkout, search, development and PR readiness without changing the Worktree",
    usage: "ramulus worktree readiness [workspaceId] [--file <path> | --package <importer> ...] [--refresh] [--json]",
    flags: [
      workspaceFlag,
      fileFlag,
      packageFlag,
      { name: "refresh", type: "boolean", description: "Look up the PR on GitHub and check the local merge" },
    ],
    helpZh: {
      summary: "实验性 · 只读检查源码、检出范围、搜索、开发和 PR 准备情况",
      flags: {
        workspace: "仓库根工作区 ID",
        file: "相对仓库根目录的文件路径",
        package: "引用依赖的包名或目录，可重复指定",
        refresh: "查询 GitHub 上的 PR 并检查本地合并冲突",
      },
    },
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const id = workspace(args, parsed, env);
      const file = sparseFile(parsed, env);
      const packages = values(parsed, "package", env);
      if (file && packages.length)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_sparse_selection",
          message: cliText("Choose either --file or --package.", "请在 --file 和 --package 中选择一项。", env),
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        return await assessWorktree(target.client, id, file, packages, flagBool(parsed, "refresh"), env);
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "worktree",
    subcommand: "ensure",
    view: "summary",
    summary:
      "Experimental · Ensure a file or package is in scope. Add --prepare for offline pnpm setup. Check data.ready.",
    helpZh: {
      summary: "实验性 · 补齐文件或包。加 --prepare 可离线准备 pnpm 依赖。data.ready 为真后，再运行目标检查。",
      flags: {
        workspace: "仓库根工作区 ID",
        file: "相对仓库根目录的文件路径",
        package: "包名或目录，可重复指定",
        prepare: "为选中的包离线准备 pnpm 依赖，不下载、不运行脚本",
      },
    },
    usage: "ramulus worktree ensure [workspaceId] (--file <path> | --package <name-or-dir> ... [--prepare]) [--json]",
    flags: [
      workspaceFlag,
      fileFlag,
      packageFlag,
      {
        name: "prepare",
        type: "boolean",
        description: "Prepare package dependencies offline without downloads or scripts",
      },
    ],
    examples: [
      "ramulus worktree ensure --package apps/web --prepare --json",
      "ramulus worktree ensure --file fixtures/data.json --json",
    ],
    requiredCapabilities: ["workspace.read", "worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const id = workspace(args, parsed, env);
      const file = sparseFile(parsed, env);
      const packages = values(parsed, "package", env);
      const preparation = parsed.flags.get("prepare");
      if (preparation && (file || preparation.length !== 1 || !/^(true|false|0|1)$/.test(String(preparation[0])))) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_dependency_selection",
          message: cliText("Use --prepare once with --package.", "请仅在指定 --package 时使用一次 --prepare。", env),
        });
      }
      const prepare = flagBool(parsed, "prepare");
      const ids = values(parsed, "command-id", env);
      const commandId = ids.at(-1);
      if (prepare && (ids.length > 1 || (commandId && commandId.length < 8))) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_command_id",
          message: cliText(
            "Use one --command-id with at least 8 characters.",
            "--command-id 只能指定一次，且至少需要 8 个字符。",
            env,
          ),
        });
      }
      if (!!file === !!packages.length) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_sparse_selection",
          message: cliText(
            "Select one workspace and either a file or packages.",
            "请指定一个工作区，并选择一个文件或一组包。",
            env,
          ),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        // The preparation ID is stable whether the first step needs a Git write or not.
        const expansionId = prepare && commandId ? `${commandId}-expand` : commandId;
        const inputs = await ensureInputs(target.client, id, file, packages, expansionId, env);
        const { data: check, receipt: expansionReceipt } = inputs;
        if (!prepare || !check.ready || !("targets" in check)) return inputs;

        const outcome = await prepareDependencies(
          target.client,
          id,
          packages,
          check.commit,
          commandId,
          env,
          check,
        ).catch((error: unknown) => {
          if (!expansionReceipt) throw error;
          // Preserve the failing command's ID and exit code, especially unknown outcomes.
          const { exitCode, envelope } = formatErrorEnvelope("worktree ensure", error);
          throw new CliError({
            ...envelope.error,
            exitCode,
            detail: { ...envelope.error.detail, workspaceId: id, expansionReceipt, addedPaths: check.addedPaths },
          });
        });
        // The regular install recipe is for operators. Return just the verified outcome to the Agent.
        const result = outcome.data;
        const ready = result.status !== "review_required";
        const data = {
          workspaceId: id,
          commit: check.commit,
          ready,
          readyFor: ready ? "package_check" : null,
          checkoutMode: check.checkoutMode,
          targets: check.targets,
          addedPaths: check.addedPaths,
          ...(expansionReceipt ? { expansionCommandId: expansionReceipt.commandId } : {}),
          status: result.status,
          ...(result.status === "review_required"
            ? { reason: result.reason }
            : { preparation: result.preparation, repairedLinks: result.repairedLinks }),
        };
        return {
          data,
          receipt: outcome.receipt,
          summary: () => ({ data }),
          quietValue: ready ? "ready" : result.status,
          renderText: () =>
            ready ? cliText("Ready to run the package check", "可以运行包检查了", env) : outcome.renderText(),
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "worktree",
    subcommand: "deps check",
    summary: "Experimental · Check committed pnpm inputs and direct workspace links in a checkout",
    usage: "ramulus worktree deps check [workspaceId] --package <name-or-dir> ... [--json]",
    flags: [workspaceFlag, packageFlag],
    helpZh: {
      summary: "实验性 · 检查工作树中已提交的 pnpm 输入和直接工作区链接",
      flags: {
        workspace: "仓库根工作区 ID",
        package: "包名或目录，可重复指定",
      },
    },
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const id = workspace(args, parsed, env);
      const packages = values(parsed, "package", env);
      if (!packages.length)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: cliText("Provide --package.", "请提供 --package。", env),
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const check = await requireHostMethod(target.client, "worktreeDependencies")(id, packages);
        return dependencyResult(check, env);
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "worktree",
    subcommand: "deps prepare",
    summary: "Experimental · Prepare selected Worktree packages from the local pnpm store without scripts or downloads",
    usage: "ramulus worktree deps prepare [workspaceId] --package <name-or-dir> ... [--from <commit>] [--json]",
    flags: [
      workspaceFlag,
      packageFlag,
      { name: "from", type: "string", description: "Expected full commit from the package check" },
    ],
    helpZh: {
      summary: "实验性 · 使用本地 pnpm store 准备选定工作树包，不运行脚本或下载",
      flags: {
        workspace: "仓库根工作区 ID",
        package: "包名或目录，可重复指定",
        from: "包检查返回的完整提交哈希",
      },
    },
    requiredCapabilities: ["workspace.read", "worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const workspaceId = workspace(args, parsed, env);
      const packages = values(parsed, "package", env);
      const refs = values(parsed, "from", env);
      if (!packages.length || refs.length > 1 || (refs[0] && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(refs[0]))) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_dependency_selection",
          message: cliText("Provide --package and optionally a full commit.", "请提供包名，可选填完整提交哈希。", env),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const commit =
          refs[0] ?? (await requireHostMethod(target.client, "worktreeDependencies")(workspaceId, packages)).commit;
        return await prepareDependencies(
          target.client,
          workspaceId,
          packages,
          commit,
          flagStr(parsed, "command-id"),
          env,
        );
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "worktree",
    subcommand: "deps install",
    operatorOnly: true,
    summary: "Experimental · Start one reviewed pnpm install in a Host terminal without changing bootstrap trust",
    usage:
      "ramulus worktree deps install <workspaceId> --package <name-or-dir> ... --from <commit> [--offline] [--ignore-scripts] [--json]",
    flags: [
      workspaceFlag,
      packageFlag,
      { name: "from", type: "string", description: "Full reviewed commit from deps check or sparse plan" },
      { name: "offline", type: "boolean", description: "Require packages to be present in the local store" },
      { name: "ignore-scripts", type: "boolean", description: "Skip lifecycle scripts for this install" },
    ],
    helpZh: {
      summary: "实验性 · 在 Host 终端启动一次经复核的 pnpm 安装，不改变 bootstrap 信任设置",
      flags: {
        workspace: "目标工作区 ID",
        package: "包名或目录，可重复指定",
        from: "依赖检查或稀疏计划返回的完整复核提交哈希",
        offline: "要求所需包已存在于本地 store",
        "ignore-scripts": "跳过本次安装的生命周期脚本",
      },
    },
    requiredCapabilities: ["worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "human_only",
          message: cliText(
            "Only an operator can start a one-time dependency install.",
            "仅操作员可启动一次性依赖安装。",
            env,
          ),
        });
      }
      const workspaceId = workspace(args, parsed, env);
      const packages = values(parsed, "package", env);
      const refs = values(parsed, "from", env);
      const commit = refs[0];
      if (
        (!args.length && !parsed.flags.has("workspace")) ||
        !packages.length ||
        refs.length !== 1 ||
        !commit ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
      ) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_dependency_selection",
          message: cliText(
            "Provide the target Workspace, --package and the full reviewed --from commit.",
            "请提供目标工作区、--package 和已核对的完整 --from 提交哈希。",
            env,
          ),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.deps.install",
            {
              workspaceId,
              packages,
              commit,
              offline: flagBool(parsed, "offline"),
              ignoreScripts: flagBool(parsed, "ignore-scripts"),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree deps install",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () =>
            [
              cliText("Install started. Check the terminal exit code.", "安装已启动，请检查终端退出码。", env),
              terminalText(receipt.result?.command ?? ""),
              `ramulus terminal wait ${terminalText(receipt.result?.terminalId ?? "")} --exit --json`,
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "worktree",
    subcommand: "sparse plan",
    summary:
      "Experimental · Preview tracked directories or a local package dependency graph without creating a Worktree",
    usage:
      "ramulus worktree sparse plan [workspaceId] [--package <name-or-dir>] [--path <dir>] [--from <ref>] [--json]",
    flags: [
      workspaceFlag,
      packageFlag,
      pathFlag,
      { name: "from", type: "string", description: "Git revision to inspect (default HEAD)" },
    ],
    helpZh: {
      summary: "实验性 · 预览已跟踪目录或本地包依赖图，不创建工作树",
      flags: {
        workspace: "仓库根工作区 ID",
        package: "包名或目录及其本地依赖，可重复指定",
        path: "相对仓库根目录的目录，可重复指定",
        from: "要检查的 Git 修订，默认使用 HEAD",
      },
    },
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = workspace(args, parsed, env);
      const packages = values(parsed, "package", env);
      const paths = values(parsed, "path", env);
      const ref = values(parsed, "from", env).at(-1);
      if (!packages.length && !paths.length) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: cliText("Provide --path or --package.", "请提供 --path 或 --package。", env),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const plan = await requireHostMethod(target.client, "workspaceSparsePlan")(workspaceId, {
          packages,
          paths,
          ...(ref ? { ref } : {}),
        });
        const section = (label: string, items: string[]) =>
          [label, ...items.map((item) => `  ${terminalText(item)}`)].join("\n");
        return {
          data: plan,
          renderText: () =>
            [
              `${cliText("Commit", "提交", env)} ${terminalText(plan.commit)}`,
              ...(plan.targets.length ? [section(cliText("Target packages", "目标包目录", env), plan.targets)] : []),
              ...(plan.dependencies.length
                ? [section(cliText("Local dependencies", "本地依赖目录", env), plan.dependencies)]
                : []),
              section(cliText("Checkout directories", "检出目录", env), plan.paths),
              ...(plan.install
                ? [
                    section(cliText("Filtered install in the target checkout", "目标工作树的按包安装命令", env), [
                      plan.install.command,
                    ]),
                  ]
                : []),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "sparse inspect",
    summary: "Experimental · Inspect the current Git checkout scope for a Workspace",
    usage: "ramulus worktree sparse inspect [workspaceId] [--file <path>] [--json]",
    flags: [workspaceFlag, fileFlag],
    helpZh: {
      summary: "实验性 · 检查工作区当前 Git 检出范围",
      flags: {
        workspace: "仓库根工作区 ID",
        file: "要检查的相对仓库根目录文件",
      },
    },
    requiredCapabilities: ["workspace.read"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = workspace(args, parsed, env);
      const file = sparseFile(parsed, env);
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (file) {
          const check = await requireHostMethod(target.client, "workspaceSparseFile")(workspaceId, file);
          return fileResult(check, env);
        }
        const state = await requireHostMethod(target.client, "workspaceSparseCheckout")(workspaceId);
        return {
          data: state,
          renderText: () =>
            state.mode === "full"
              ? cliText("Full checkout", "完整检出", env)
              : [
                  state.coneMode
                    ? cliText("Sparse directories", "稀疏检出目录", env)
                    : cliText("Sparse patterns", "稀疏检出模式", env),
                  ...state.paths.map((path) => `  ${terminalText(path)}`),
                ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "sparse add",
    summary: "Experimental · Expand a sparse checkout with directories or packages and their local dependencies",
    usage:
      "ramulus worktree sparse add [workspaceId] ([--package <name-or-dir>] [--path <dir>] ... | --file <path> --from <commit>) [--json]",
    flags: [
      workspaceFlag,
      pathFlag,
      packageFlag,
      fileFlag,
      { name: "from", type: "string", description: "Full commit from sparse inspect --file" },
    ],
    helpZh: {
      summary: "实验性 · 扩展稀疏检出，加入目录或包及其本地依赖",
      flags: {
        workspace: "仓库根工作区 ID",
        path: "相对仓库根目录的目录，可重复指定",
        package: "包名或目录及其本地依赖，可重复指定",
        file: "要按复核提交加入的相对仓库根目录文件",
        from: "sparse inspect --file 返回的完整提交哈希",
      },
    },
    requiredCapabilities: ["worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const workspaceId = workspace(args, parsed, env);
      const paths = values(parsed, "path", env);
      const packages = values(parsed, "package", env);
      const file = sparseFile(parsed, env);
      const refs = values(parsed, "from", env);
      const commit = refs[0];
      if (
        (file || refs.length) &&
        (!file ||
          !file.includes("/") ||
          paths.length ||
          packages.length ||
          refs.length !== 1 ||
          !commit ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      ) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_sparse_selection",
          message: cliText(
            "Use --file with the inspected --from commit only.",
            "请将 --file 单独与检查得到的 --from 完整提交哈希一起使用。",
            env,
          ),
        });
      }
      if (!file && !paths.length && !packages.length) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: cliText("Provide --path or --package.", "请提供 --path 或 --package。", env),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        let review: CommandOf<"worktree.sparse.add">["review"];
        if (file) {
          const check = await requireHostMethod(target.client, "workspaceSparseFile")(workspaceId, file);
          if (check.status !== "excluded" || check.commit !== commit || check.file !== file) {
            throw new CliError({
              exitCode: EXIT_CONFLICT,
              code: "sparse_ref_changed",
              message: cliText(
                "Check the file again with sparse inspect --file.",
                "请用 sparse inspect --file 重新检查文件。",
                env,
              ),
            });
          }
          review = { file, commit: check.commit, currentPaths: check.currentPaths };
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.sparse.add",
            {
              workspaceId,
              paths,
              ...(review ? { review } : {}),
              ...(packages.length ? { sparsePackages: packages } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "worktree sparse add",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "worktree",
    subcommand: "sparse set",
    summary: "Experimental · Replace the sparse checkout directories or restore a full checkout",
    usage: "ramulus worktree sparse set [workspaceId] (--path <dir> ... | --full)",
    flags: [workspaceFlag, pathFlag, { name: "full", type: "boolean", description: "Restore the complete checkout" }],
    helpZh: {
      summary: "实验性 · 替换稀疏检出目录，或恢复完整检出",
      flags: {
        workspace: "仓库根工作区 ID",
        path: "相对仓库根目录的目录，可重复指定",
        full: "恢复完整检出",
      },
    },
    requiredCapabilities: ["worktree.manage"],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const workspaceId = workspace(args, parsed, env);
      const paths = values(parsed, "path", env);
      const full = flagBool(parsed, "full");
      if (full === paths.length > 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_sparse_selection",
          message: cliText("Choose either --path or --full.", "请在 --path 和 --full 之间选择一种。", env),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.sparse.set",
            { workspaceId, mode: full ? "full" : "sparse", paths },
            flagStr(parsed, "command-id"),
          ),
          "worktree sparse set",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });
}
