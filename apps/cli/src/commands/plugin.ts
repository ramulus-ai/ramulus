import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type PluginClient, readPublishedPlugin } from "@ramulus/client";
import {
  canContributePlugin,
  decodePluginBundle,
  decodePluginJson,
  isCompanionFsWorkspaceId,
  isHostFsWorkspaceId,
  isSpecFsWorkspaceId,
  PLUGIN_HOME,
  type PluginAutomation,
  PluginAutomationRequest,
  type PluginAutomationReview,
  PluginContribution,
  PluginDigest,
  PluginLocalId,
  PluginRef,
  type PluginRun,
  PluginSourcePath,
  type PluginTurnHook,
  PluginTurnHookRequest,
  type PluginTurnHookReview,
  pluginBundleBytes,
  pluginContributionCreate,
  pluginContributionFiles,
  pluginContributionUpdate,
  pluginDirectorySource,
  pluginRegistryLimit,
  pluginSingleSource,
  pluginSourceArchiveFiles,
  pluginSourceLimits,
  type Receipt,
  readPluginSourceZip,
  validPluginPaths,
  verifyPluginBundle,
} from "@ramulus/core";
import { loadCatalog } from "@ramulus/i18n/runtime";
import { z } from "zod";
import { flagBool, flagList, flagStr } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget, type TargetConnection } from "../framework/client.ts";
import {
  assertReceiptAccepted,
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_ERROR,
  EXIT_USAGE,
} from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { selectWorkspace } from "../framework/workspace-selector.ts";
import { cliLocale, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { registerPluginCommunityCommands } from "./plugin-community.ts";
import { checkUnknownOperatorWrite, explicitPluginFlag } from "./plugin-operator.ts";
import { registerPluginSdkCommands } from "./plugin-sdk.ts";
import { registerPluginSyncCommands } from "./plugin-sync.ts";

// A Companion turn runs in private storage, so its cwd cannot identify the user's project.
async function companionPluginWorkspace(
  target: TargetConnection,
  env: NodeJS.ProcessEnv,
  selector: string | undefined,
  mutating: boolean,
) {
  const regularId = (id: string) =>
    id !== PLUGIN_HOME && !isCompanionFsWorkspaceId(id) && !isHostFsWorkspaceId(id) && !isSpecFsWorkspaceId(id);
  const explicit = selector !== "current" && !selector?.startsWith("branch:") ? selector : undefined;
  if (explicit && regularId(explicit)) return explicit;
  // Workers have a single assignment. A general workspace snapshot cannot establish that assignment.
  const discover = !explicit && !mutating && env.RAMULUS_COMPANION_ROLE === "main";
  const candidates = discover
    ? (await target.client.snapshot()).workspaces.filter(
        (w) => !w.archived && !w.unavailable && w.role !== "companion" && regularId(w.id),
      )
    : [];
  if (discover && selector?.startsWith("branch:")) return selectWorkspace(selector, target, env, candidates);
  if (candidates.length === 1 && candidates[0]) return candidates[0].id;
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: candidates.length ? "ambiguous_workspace" : "missing_workspace",
    message: cliText(
      "Choose an authorized workspace with --workspace <id>.",
      "请用 --workspace <id> 指定已授权的工作区。",
      env,
    ),
    detail: { candidates: candidates.map((w) => w.id) },
    hint:
      env.RAMULUS_COMPANION_ROLE === "worker"
        ? "ramulus companion worker status <workerId> --json"
        : "ramulus workspace list --json",
  });
}

const actions = [
  ["capabilities", "Read Host plugin entry kinds, versions and capabilities", ""],
  ["tools", "List Agent-callable plugin actions with generation-bound command payloads", ""],
  ["list", "List available plugin actions", "[--cursor <id>]"],
  ["describe", "Describe one available action", "<installation> <action>"],
  ["guide", "Read an installed action's untrusted reference guide", "<installation> <action> --generation <n>"],
  ["hook list", "List approved turn-end actions and remaining runs", ""],
  [
    "hook review",
    "Review a read-only action after a successful local Agent turn",
    "<agent> <installation> <action> --runs <n> --hours <n> [--input <json>] [--hook <entry>]",
  ],
  ["hook approve", "Approve the reviewed Agent, action and limits", "<handle> --digest <sha256> --confirm"],
  ["hook revoke", "Revoke a turn-end action and stop active plugin work", "<authorization>"],
  ["automation list", "List scheduled plugin actions and remaining runs", ""],
  [
    "automation review",
    "Review a read-only action after successful automatic runs",
    "<schedule> <installation> <action> --runs <n> --hours <n> [--input <json>]",
  ],
  [
    "automation approve",
    "Approve the reviewed plan, plugin version and run limits",
    "<handle> --digest <sha256> --confirm",
  ],
  ["automation revoke", "Revoke a scheduled action and stop active plugin work", "<authorization>"],
  ["draft list", "List your private drafts", ""],
  ["draft history", "Read recent build stages for a private draft", "<draft>"],
  [
    "draft export",
    "Export a private draft as JSON or a source ZIP, or prepare a community contribution",
    "<draft> --revision <n> --file <path> --confirm [--community <id> (--summary <text> --attribution <author> --license <license> [--published | --catalog <catalog.json>] | --update (--published | --catalog <catalog.json>))]",
  ],
  [
    "draft import",
    "Verify a JSON bundle or Ramulus source ZIP and import a new private draft as the operator",
    "--file <path|-> --digest <sha256> --confirm",
  ],
  ["draft revision", "Read saved file digests or one package file", "<draft> --revision <n> [--path <package-path>]"],
  ["draft create", "Create a private plugin draft", "--title <title>"],
  [
    "draft checkpoint",
    "Save files or stdin and start a build",
    "<draft> --base-revision <n> [--file <path|->] [--path <package-path>]",
  ],
  [
    "draft watch",
    "Save changes to selected package files from a private local edit folder",
    "<draft> --base-revision <n> --path <package-path> [--seconds <n>]",
  ],
  ["draft cancel", "Cancel the pending build of a draft", "<draft> --revision <n>"],
  ["draft retry", "Retry an interrupted draft build", "<draft> --revision <n>"],
  [
    "draft fork",
    "Copy a saved or installed revision without permissions",
    "<draft> (--revision <n>|--installed) --title <title>",
  ],
  ["check", "Read draft build status and diagnostics", "<draft> [--revision <n>]"],
  [
    "preview",
    "Try a successful draft revision on synthetic data",
    "<draft> --revision <n> --sample [--action <id>] [--input <json>]",
  ],
  [
    "propose",
    "Ask the operator to review a specific plugin build",
    "<draft> --revision <n> --action <id> [--digest <previewDigest>]",
  ],
  [
    "keep",
    "Install a tested text-only draft on this Host",
    "<draft> --revision <n> --digest <sha256> --action <id> --run <runId> --confirm",
  ],
  [
    "install",
    "Confirm and install a reviewed plugin draft",
    "<draft> --revision <n> --digest <sha256> --action <id> [--retained-data <restore|discard>] --confirm",
  ],
  ["invoke", "Run a declared plugin action", "<installation> <action> --generation <n> [--input <json>] [--wait]"],
  [
    "operation run",
    "Run a registered operation once as the local operator after reviewing its target",
    "<installation> <action> --generation <n> --digest <sha256> --handle <handle> --confirm [--wait]",
  ],
  [
    "service start",
    "Start a trusted local service for a limited time",
    "<installation> <service> --generation <n> --seconds <60–3600> --confirm",
  ],
  ["service stop", "Stop one active service run", "<installation> <service> --generation <n> --run <runId> --confirm"],
  [
    "service reconcile",
    "Acknowledge an interrupted trusted service after checking its old process",
    "<installation> <service> --generation <n> --run <runId> --confirm",
  ],
  [
    "host trust",
    "Manage version trust and the selected tool’s Agent access",
    "<installation> <action> --binding <sha256> [--agent <id>] [--revoke] --confirm",
  ],
  ["cancel", "Stop a plugin run", "<run>"],
  ["inspect", "Read a plugin result or diagnostic", "<run>"],
] as const;
const flags: FlagDoc[] = [
  { name: "page", type: "string", description: "Use first or the previous response's page.next value" },
  { name: "hook", type: "string", description: "Also require this adopted Library turn-end hook" },
  { name: "runs", type: "integer", description: "Maximum automatic runs (1–24)" },
  { name: "hours", type: "integer", description: "Authorization lifetime in hours (1–168)" },
  {
    name: "wait",
    type: "boolean",
    description: "Read the accepted run for up to 30 seconds without repeating the action",
  },
  { name: "confirm", type: "boolean", description: "Approve this exact reviewed package" },
  { name: "binding", type: "string", description: "Reviewed systemAccess.binding from plugin describe" },
  { name: "workspace", type: "string", description: "Workspace ID" },
  { name: "title", type: "string", description: "Draft title" },
  { name: "base-revision", type: "integer", description: "Expected current draft revision" },
  { name: "revision", type: "integer", description: "Draft revision" },
  { name: "installed", type: "boolean", description: "Copy the currently installed revision as the operator" },
  { name: "generation", type: "integer", description: "Installed generation" },
  { name: "handle", type: "string", description: "One-time operation handle from plugin describe" },
  { name: "seconds", type: "integer", description: "Watch for 1 to 1800 seconds (default 300)" },
  { name: "cursor", type: "string", description: "Next page cursor" },
  {
    name: "catalog",
    type: "string",
    description: "Local fork catalog.json for a new entry or an existing plugin update",
  },
  { name: "community", type: "string", description: "Community plugin ID" },
  {
    name: "published",
    type: "boolean",
    description: "Read the published community catalog for a .patch without a local fork or uploads",
  },
  { name: "update", type: "boolean", description: "Save a Git patch against the existing plugin" },
  { name: "summary", type: "string", description: "One-line catalog description" },
  { name: "attribution", type: "string", description: "Public author or team credit" },
  { name: "license", type: "string", description: "Open-source license identifier" },
  { name: "file", type: "string[]", description: "Local source file to upload" },
  { name: "path", type: "string[]", description: "Package path for each --file, in order" },
  { name: "delete", type: "string[]", description: "Relative path to remove" },
  { name: "action", type: "string[]", description: "Action to preview or propose" },
  { name: "input", type: "string", description: "Action input as JSON" },
  { name: "sample", type: "boolean", description: "Use synthetic data" },
  { name: "retained-data", type: "string", description: "Restore or discard saved data on reinstallation" },
  { name: "digest", type: "string", description: "Exact successful build digest" },
  { name: "run", type: "string", description: "Successful sample run to keep" },
  {
    name: "agent",
    type: "string[]",
    description: "Agent ID allowed to call this tool. Repeat for the full list. Omit to clear this tool’s list",
  },
  { name: "revoke", type: "boolean", description: "Revoke system trust and all Agent grants for this version" },
];

function readSourceBytes(name: string, max: number) {
  const stdin = name === "-";
  if (!stdin && !lstatSync(name).isFile()) throw new Error("file");
  const fd = stdin ? 0 : openSync(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!stdin) {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > max) throw new Error("file");
    }
    const buffer = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset <= max) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset > max) throw new Error("file");
    return buffer.subarray(0, offset);
  } finally {
    if (!stdin) closeSync(fd);
  }
}

function readSource(name: string, max: number = pluginSourceLimits.fileBytes, preserveBom = false): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBom }).decode(readSourceBytes(name, max));
}

// Only read the named plugin below the selected fork. A stale checkout with
// both layouts is ambiguous, even when only one of them has a valid entry.
function contributionCandidates(catalog: string, slug: string) {
  const root = join(realpathSync.native(dirname(catalog)), "plugins");
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) throw Error("invalid_source");
  const candidates = [slug, `${slug}.ts`, `${slug}.tsx`].filter((name) =>
    lstatSync(join(root, name), { throwIfNoEntry: false }),
  );
  return { root, candidates };
}

function readContributionBase(catalog: string, slug: string, hash: (text: string) => Promise<string>) {
  const { root, candidates } = contributionCandidates(catalog, slug);
  const name = candidates[0];
  if (candidates.length !== 1 || !name) throw Error("invalid_source");
  const base = join(root, name);
  const files: { path: string; source: string }[] = [];
  let bytes = 0;
  const read = (path: string) => {
    const stat = lstatSync(path);
    bytes += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || bytes > pluginSourceLimits.bytes || realpathSync.native(path) !== path)
      throw Error("invalid_source");
    return readSource(path, pluginSourceLimits.fileBytes, true);
  };
  if (name !== slug) return pluginSingleSource(name, read(base), hash).then((bundle) => ({ name, bundle }));
  const visit = (prefix: string) => {
    const dir = join(base, prefix);
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir) throw Error("invalid_source");
    const entries = opendirSync(dir);
    const start = files.length;
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        const path = prefix + entry.name;
        if (files.length >= pluginSourceLimits.files || path.length > 256 || entry.name.startsWith("."))
          throw Error("invalid_source");
        if (entry.isDirectory()) visit(`${path}/`);
        else {
          PluginSourcePath.parse(path);
          files.push({ path, source: read(join(base, path)) });
        }
      }
    } finally {
      entries.closeSync();
    }
    if (files.length === start) throw Error("invalid_source");
  };
  visit("");
  return pluginDirectorySource(name, files, hash).then((bundle) => ({ name, bundle }));
}

// The catalog request carries no draft or proposed ID. An update selects
// only an entry already present in the verified public registry.
async function publishedContribution(
  api: PluginClient,
  workspaceId: string,
  slug: string,
  update: boolean,
  hash: (text: string) => Promise<string>,
) {
  if (!(await api.capabilities()).features.includes("registry-contribution")) throw Error("unsupported");
  const page = await api.registry(workspaceId, "contribution");
  const { catalog, registry } = page;
  if (page.status !== "current" || !registry.commit || !catalog) throw Error("catalog_missing");
  const baseCommit = registry.commit;
  if (!update) return { catalog, baseCommit, base: undefined };
  const entry = registry.entries.find((item) => item.id === slug);
  if (!entry) throw Error("catalog_missing");
  const bundle = await readPublishedPlugin(api, workspaceId, page, entry, hash);
  return { catalog, baseCommit, base: { name: entry.path, bundle } };
}

function pluginFailureMessage(code: string, env: Record<string, string | undefined>) {
  switch (code) {
    case "not_found":
      return cliText(
        "This item is unavailable to this session. Check the workspace and available plugins before continuing.",
        "当前会话无法使用此项。请先核对工作区和可用插件。",
        env,
      );
    case "endpoint_unavailable":
      return cliText(
        "Couldn’t verify a public address. No request was sent. Check the network or the registered URL.",
        "无法验证公网地址，未发送请求。请检查网络或已登记的网址。",
        env,
      );
    case "permission_denied":
      return cliText(
        "This session cannot perform that action. Ask the operator to review access.",
        "当前会话无权执行此操作，请联系操作者核对权限。",
        env,
      );
    case "scope_changed":
    case "generation_conflict":
    case "digest_mismatch":
      return cliText(
        "The plugin or its scope changed. Check the current revision and permissions before continuing.",
        "插件或其范围已变化，请重新核对当前修订和权限。",
        env,
      );
    case "consent_expired":
      return cliText("Approval expired. Review the current request again.", "授权已过期，请重新核对当前请求。", env);
    default:
      return undefined;
  }
}

function automationSummary(
  item: PluginAutomationReview | PluginAutomation | PluginTurnHook | PluginTurnHookReview,
  env: NodeJS.ProcessEnv,
) {
  const t = (en: string, zh: string) => cliText(en, zh, env);
  const date = new Intl.DateTimeFormat(cliLocale(env), {
    dateStyle: "medium",
    timeStyle: "medium",
    ...("timeZone" in item ? { timeZone: item.timeZone } : {}),
  });
  const number = new Intl.NumberFormat(cliLocale(env));
  const title = (s: string) => JSON.stringify(s.replace(/[\u202a-\u202e\u2066-\u2069]/gu, ""));
  const lines = [
    "agentId" in item
      ? [
          item.agentId,
          item.executor,
          ...(item.hookId
            ? [item.hookId, `r${item.hookRevision}`, t("Library revision ", "资源库修订 ") + item.entryRevision]
            : []),
        ].join(" · ")
      : [
          title(item.scheduleTitle),
          item.scheduleId,
          `r${item.scheduleRevision}`,
          item.timeZone,
          JSON.stringify(item.cadence),
          item.missedPolicy,
        ].join(" · "),
    [
      title(item.title),
      item.origin,
      item.entry,
      item.installationId,
      `g${item.generation}`,
      item.actionId,
      JSON.stringify(item.input),
    ].join(" · "),
    item.digest,
    "agentId" in item
      ? t(
          `After successful local interactive turns, read change metadata in ${item.workspaceId}. Stops on Host restart.`,
          `本机交互回合成功后读取 ${item.workspaceId} 的改动统计。Host 重启后暂停。`,
        )
      : t(
          `After automatic success, read change metadata in ${item.workspaceId}. Stops on Host restart.`,
          `计划自动执行成功后读取 ${item.workspaceId} 的改动统计。Host 重启后暂停。`,
        ),
    t(
      `Run limit ${number.format(item.maxRuns)} · Expires ${date.format(item.expiresAt)}`,
      `最多运行 ${number.format(item.maxRuns)} 次 · 截止于 ${date.format(item.expiresAt)}`,
    ),
  ];
  if ("handle" in item) {
    if (item.replacing) lines.push(t("Replaces ", "将替换 ") + item.replacing);
    lines.push(
      t("Confirm before ", "请在此时间前确认 ") + date.format(item.confirmBefore),
      `ramulus plugin ${"agentId" in item ? "hook" : "automation"} approve ${item.handle} --digest ${item.requestDigest} --workspace ${item.workspaceId} --confirm`,
    );
  } else {
    const status = {
      armed: t("Active", "生效中"),
      expired: t("Expired", "已到期"),
      spent: t("Limit reached", "次数已用完"),
      paused: t("Paused", "已暂停"),
    }[item.status];
    lines.push(
      [item.authorizationId, status, t("Remaining ", "剩余次数 ") + number.format(item.remaining)].join(" · "),
    );
    if (item.last) lines.push(t("Latest run ", "最近运行 ") + item.last.runId);
  }
  return lines.join("\n");
}

const operatorHelp: Record<string, string> = {
  "hook list": "查看已授权的回合结束动作和剩余次数",
  "hook review": "核对本机 Agent 交互回合成功后要运行的只读动作",
  "hook approve": "确认已核对的 Agent、插件动作和运行上限",
  "hook revoke": "撤销回合结束授权并停止当前插件任务",
  "automation list": "查看当前工作区的定时插件授权和剩余次数",
  "automation review": "核对计划自动执行成功后要运行的只读动作",
  "automation approve": "确认已核对的计划、插件版本和运行上限",
  "automation revoke": "撤销定时插件授权并停止当前插件任务",
  "operation run": "由本机操作者核对目标后运行一次已登记的操作",
  guide: "读取已安装动作的非可信参考指南",
  "service start": "在限定时间内启动已授信的本机服务",
  "service stop": "停止指定的一次服务运行",
  "service reconcile": "核对旧受信服务已经停止，并清除重启保护",
};

export function registerPluginCommands(registry: CommandRegistry) {
  registerPluginCommunityCommands(registry);
  registerPluginSdkCommands(registry);
  registerPluginSyncCommands(registry);
  for (const [subcommand, summary, syntax] of actions) {
    const hook = subcommand.startsWith("hook ");
    const automatic = hook || subcommand.startsWith("automation ");
    const service = subcommand.startsWith("service ");
    const operation = subcommand === "operation run";
    const approval = subcommand === "automation approve" || subcommand === "hook approve";
    const mutating = ![
      "list",
      "capabilities",
      "tools",
      "describe",
      "guide",
      "check",
      "inspect",
      "draft list",
      "draft history",
      "draft revision",
      "automation review",
      "automation list",
      "hook review",
      "hook list",
    ].includes(subcommand);
    // These routes require the operator in the Host too. Stop before
    // looking up any workspace, opening a file or refreshing the catalog.
    const operatorOnly =
      automatic ||
      subcommand === "draft export" ||
      subcommand === "draft import" ||
      operation ||
      service ||
      subcommand === "host trust" ||
      subcommand === "keep" ||
      subcommand === "install";
    registry.register({
      family: "plugin",
      operatorOnly,
      subcommand,
      summary,
      ...(subcommand === "draft export"
        ? {
            helpZh: {
              summary: "将私人草稿导出为 JSON 或源码 ZIP，或准备社区投稿",
              flags: {
                workspace: "工作区 ID",
                revision: "已复核的草稿修订",
                file: "新文件路径。用 .zip 保存原始源码目录，其他后缀保存 JSON。社区投稿用 .patch 配合 --published 或 --catalog，新增也可用 .zip",
                confirm: "确认导出当前指定版本",
                community: "社区插件标识",
                catalog: "本机 Fork 的 catalog.json，用于新增条目或更新已有插件",
                published: "读取已发布的社区目录以生成 .patch，无需本机 Fork，不会上传草稿",
                update: "对照已有插件保存 Git 补丁",
                summary: "一句话介绍",
                attribution: "作者或团队署名",
                license: "开源许可证标识",
              },
            },
          }
        : subcommand === "invoke"
          ? {
              helpZh: {
                summary: "运行已声明的插件动作",
                flags: {
                  generation: "已安装的代次",
                  input: "JSON 动作输入",
                  wait: "等待已受理的运行返回结果，最多 30 秒，不重复执行动作",
                  workspace: "工作区 ID",
                },
              },
            }
          : subcommand === "keep"
            ? {
                helpZh: {
                  summary: "在当前 Host 上安装试用成功的纯文本草稿",
                  flags: {
                    action: "要保留的动作 ID",
                    digest: "成功预览的源码摘要",
                    revision: "草稿修订",
                    run: "成功的样例运行 ID",
                    confirm: "确认这次保留",
                    workspace: "工作区 ID",
                  },
                },
              }
            : subcommand === "host trust"
              ? {
                  helpZh: {
                    summary: "管理版本授信和当前工具的 Agent 权限",
                    flags: {
                      binding: "从 plugin describe 核对过的 systemAccess.binding",
                      agent: "可调用此工具的 Agent ID，重复指定完整名单。省略则清空此工具的名单",
                      revoke: "撤销此版本的系统权限和全部 Agent 授权",
                      confirm: "确认当前版本和权限摘要",
                      workspace: "工作区 ID",
                    },
                  },
                }
              : subcommand === "install"
                ? {
                    helpZh: {
                      summary: "确认并安装已复核的插件草稿",
                      flags: {
                        action: "要安装的动作 ID",
                        digest: "成功构建的源码摘要",
                        revision: "草稿修订",
                        "retained-data": "恢复或丢弃旧状态",
                        confirm: "确认这次安装",
                        workspace: "工作区 ID",
                      },
                    },
                  }
                : automatic || service || operation || subcommand === "guide"
                  ? {
                      helpZh: {
                        summary: operatorHelp[subcommand] ?? summary,
                        flags: {
                          generation: "已安装的代次",
                          seconds: "本次运行的秒数（60 至 3600）",
                          run: "已核对的服务运行 ID",
                          hook: "额外要求已采用指定的资源库回合结束 Hook",
                          runs: "最多运行次数（1 至 24）",
                          hours: "授权小时数（1 至 168）",
                          workspace: "工作区 ID",
                          input: "JSON 动作输入",
                          handle: "plugin describe 返回的一次性操作票据",
                          wait: "等待已受理的运行返回结果，最多 30 秒，不重复执行动作",
                          digest: operation ? "已核对的安装版本摘要" : "待确认请求的摘要",
                          confirm: operation ? "确认运行已核对的操作" : "确认本次授权",
                        },
                      },
                    }
                  : {}),
      ...(subcommand === "draft import"
        ? {
            helpZh: {
              summary: "由操作者核对 JSON 源码包或 Ramulus 源码 ZIP，导入为新的私人草稿",
              flags: {
                workspace: "工作区 ID",
                file: "本机 JSON 文件或 Ramulus 源码 .zip 文件。用 - 从标准输入读取 JSON",
                digest: "已核对的源码摘要（sourceDigest）",
                confirm: "确认导入已核对的源码",
              },
            },
          }
        : {}),
      ...(subcommand === "draft fork"
        ? {
            helpZh: {
              summary: "将已保存或已安装的版本复制为独立草稿，不继承权限",
              flags: {
                workspace: "工作区 ID",
                revision: "草稿修订号",
                installed: "由操作人复制当前安装的版本",
                title: "新草稿名称",
              },
            },
          }
        : {}),
      mutating,
      flags: flags
        .map((flag) => {
          if (subcommand === "draft export" && flag.name === "file")
            return {
              ...flag,
              description:
                "New file. Use .zip for the source tree or another suffix for JSON. Community patches use .patch with --published or --catalog. New entries also accept .zip.",
            };
          if (subcommand === "draft import") {
            if (flag.name === "file")
              return {
                ...flag,
                description: "Local JSON bundle or Ramulus source .zip file. Use - for JSON on stdin.",
              };
            if (flag.name === "digest") return { ...flag, description: "Reviewed source digest (sourceDigest)" };
          }
          if (operation) {
            if (flag.name === "digest") return { ...flag, description: "Reviewed installation digest" };
            if (flag.name === "confirm")
              return { ...flag, description: "Run the operation reviewed in plugin describe" };
          }
          if (service) {
            if (flag.name === "seconds") return { ...flag, description: "Service lifetime in seconds (60–3600)" };
            if (flag.name === "run") return { ...flag, description: "Reviewed service run ID" };
            if (flag.name === "confirm") return { ...flag, description: "Confirm this service operation" };
          }
          return approval && flag.name === "confirm"
            ? { ...flag, description: hook ? "Approve this turn-end action" : "Approve this scheduled action" }
            : approval && flag.name === "digest"
              ? { ...flag, description: "Reviewed request digest" }
              : flag;
        })
        .filter(
          (flag) =>
            flag.name === "workspace" ||
            syntax.includes(`--${flag.name}`) ||
            (subcommand === "draft checkpoint" && flag.name === "delete"),
        ),
      usage: `ramulus plugin ${subcommand} ${syntax} [--workspace <id>]`,
      requiredCapabilities: [mutating ? "plugin.use" : "plugin.read"],
      handler: async ({ parsed, args, env, json, quiet }) => {
        const fromInstallation = subcommand === "draft fork" && flagBool(parsed, "installed");
        if ((operatorOnly || fromInstallation) && isAgentMode(env))
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: cliText("This plugin command requires a human operator.", "此插件命令需要由操作者本人执行。", env),
          });
        const invalid = (): never => {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_argument",
            message: `ramulus plugin ${subcommand} ${syntax}`,
          });
        };
        if (syntax.includes("--confirm") && !explicitPluginFlag(parsed)) invalid();
        if (parsed.flags.has("revoke") && !explicitPluginFlag(parsed, "revoke")) invalid();
        const target = await resolveSingleTarget(parsed, env);
        try {
          const client = target.client;
          const api = client.plugins;
          if (!api)
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: cliText("Plugin support is unavailable.", "插件功能不可用。", env),
            });
          if (subcommand === "capabilities") return { data: await api.capabilities() };
          if (operation && (!target.local || target.agentMode))
            throw new CliError({
              exitCode: EXIT_AUTH,
              code: "operator_required",
              message: cliText(
                "Run the reviewed operation on its Host as the local operator.",
                "请由本机操作者在登记该操作的 Host 上确认运行。",
                env,
              ),
            });
          if (
            automatic &&
            (!target.local ||
              !(await api.capabilities()).features.includes(hook ? "turn-end-v1" : "schedule-success-v1"))
          )
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: cliText(
                hook
                  ? "Turn-end actions require a supported local Host."
                  : "Scheduled plugins require a supported local Host.",
                hook ? "回合结束动作需要支持此功能的本机 Host。" : "定时插件需要支持此功能的本机 Host。",
                env,
              ),
            });
          const explicitWorkspace = flagStr(parsed, "workspace");
          const selector =
            target.agentMode && env.RAMULUS_COMPANION_ID
              ? await companionPluginWorkspace(target, env, explicitWorkspace, mutating)
              : (explicitWorkspace ?? (target.local ? env.RAMULUS_WORKSPACE_ID : undefined));
          const useCatalog =
            selector === undefined &&
            !target.agentMode &&
            !isAgentMode(env) &&
            (subcommand.startsWith("draft ") ||
              ["list", "describe", "check", "preview", "propose", "keep", "install"].includes(subcommand));
          if (mutating && !useCatalog && (!selector || selector === "current" || selector.startsWith("branch:")))
            invalid();
          const workspaceId = useCatalog ? PLUGIN_HOME : await selectWorkspace(selector ?? "current", target, env);
          const number = (name: string, min = 1) => {
            const raw = flagStr(parsed, name);
            if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) invalid();
            return Number(raw);
          };
          const id = () => args[0] || invalid();
          if (subcommand === "tools") return { data: await api.tools(workspaceId) };
          if (subcommand === "guide") {
            const installationId = PluginRef.safeParse(id()).data ?? invalid();
            const actionId = PluginLocalId.safeParse(args[1]).data ?? invalid();
            const guide = await api.guide(workspaceId, installationId, actionId, number("generation"));
            return {
              data: guide,
              renderText: () =>
                guide.markdown
                  ? [cliText("Untrusted plugin guide", "非可信插件指南"), terminalText(guide.markdown)].join("\n\n")
                  : cliText("This plugin action has no guide.", "此插件动作没有指南。"),
            };
          }
          const commandId = flagStr(parsed, "command-id");
          const result = (receipt: Receipt) => {
            // A missing resource and a hidden one must remain indistinguishable.
            // Preserve the receipt, exit code and recovery ID in both modes.
            const failure = receipt.error;
            const locale = flagBool(parsed, "json") || flagBool(parsed, "quiet") ? { RAMULUS_LOCALE: "en" } : env;
            const message = failure && pluginFailureMessage(failure.code, locale);
            assertReceiptAccepted(
              message && failure ? { ...receipt, error: { ...failure, message } } : receipt,
              `plugin ${subcommand}`,
            );
            return { receipt, data: receipt.result };
          };
          switch (subcommand) {
            case "hook list":
            case "automation list": {
              const rows = hook ? await api.turnHooks(workspaceId) : await api.automations(workspaceId);
              return {
                data: rows,
                renderText: () =>
                  rows.length
                    ? rows.map((item) => automationSummary(item, env)).join("\n\n")
                    : hook
                      ? cliText("No approved turn-end actions.", "暂无已授权的回合结束动作。", env)
                      : cliText("No scheduled plugin actions.", "暂无已授权的定时插件动作。", env),
              };
            }
            case "hook review":
            case "automation review": {
              const controls = {
                installationId: args[1],
                actionId: args[2],
                maxRuns: number("runs"),
                hours: number("hours"),
                input: decodePluginJson(flagStr(parsed, "input") ?? "{}", z.unknown()),
              };
              if (hook) {
                const request = PluginTurnHookRequest.safeParse({
                  ...controls,
                  agentId: id(),
                  hookId: flagStr(parsed, "hook"),
                });
                if (!request.success) return invalid();
                const review = await api.reviewTurnHook(workspaceId, request.data);
                return { data: review, renderText: () => automationSummary(review, env) };
              }
              const request = PluginAutomationRequest.safeParse({ ...controls, scheduleId: id() });
              if (!request.success) return invalid();
              const review = await api.reviewAutomation(workspaceId, request.data);
              return { data: review, renderText: () => automationSummary(review, env) };
            }
            case "hook approve":
            case "automation approve": {
              const requestDigest = PluginDigest.safeParse(flagStr(parsed, "digest")).data;
              if (!requestDigest) return invalid();
              return result(
                await client.command(
                  hook ? "plugin.hook.approve" : "plugin.automation.approve",
                  { workspaceId, handle: id(), requestDigest },
                  commandId,
                ),
              );
            }
            case "hook revoke":
            case "automation revoke":
              return result(
                await client.command(
                  hook ? "plugin.hook.revoke" : "plugin.automation.revoke",
                  { workspaceId, authorizationId: id() },
                  commandId,
                ),
              );
            case "list":
              return {
                data: {
                  ...(await api.list(workspaceId, flagStr(parsed, "cursor"))),
                  next: [
                    "plugin",
                    "describe",
                    "<installation>",
                    "<action>",
                    ...(useCatalog ? [] : ["--workspace", workspaceId]),
                    "--json",
                  ],
                },
              };
            case "describe": {
              const details = await api.describe(workspaceId, id(), args[1] || invalid());
              const { installation, action } = details;
              const entry = action.entries[0];
              if (
                installation.status !== "active" ||
                installation.unavailable ||
                installation.unavailableActions?.includes(action.id) ||
                (entry?.kind === "host" && (entry.service || details.systemAccess?.trusted === false))
              )
                return { data: details };
              if (entry?.kind === "toolRef") {
                if (
                  !details.operation ||
                  !target.local ||
                  target.agentMode ||
                  isAgentMode(env) ||
                  workspaceId === PLUGIN_HOME ||
                  installation.workspaceId !== workspaceId ||
                  installation.installationId !== id() ||
                  action.id !== args[1]
                )
                  return { data: details };
                return {
                  data: {
                    ...details,
                    next: [
                      "plugin",
                      "operation",
                      "run",
                      installation.installationId,
                      action.id,
                      "--generation",
                      String(installation.generation),
                      "--digest",
                      installation.digest,
                      "--handle",
                      details.operation.handle,
                      "--workspace",
                      workspaceId,
                      "--confirm",
                      "--wait",
                      "--json",
                    ],
                  },
                };
              }
              return {
                data: {
                  ...details,
                  next: [
                    "plugin",
                    "invoke",
                    installation.installationId,
                    action.id,
                    "--generation",
                    String(installation.generation),
                    "--input",
                    "<json>",
                    "--wait",
                    "--workspace",
                    workspaceId === PLUGIN_HOME ? "<workspace>" : workspaceId,
                    "--json",
                  ],
                },
              };
            }
            case "draft list":
              return { data: await api.drafts(workspaceId) };
            case "draft history": {
              if (args.length !== 1) invalid();
              const { buildHistory } = await api.draftActivity(workspaceId, id());
              if (!buildHistory)
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "unsupported",
                  message: cliText(
                    "This Host does not provide build history. Use plugin check.",
                    "此 Host 不支持构建记录，请使用 plugin check。",
                    env,
                  ),
                });
              return { data: { buildHistory } };
            }
            case "draft revision": {
              const paths = flagList(parsed, "path");
              if (paths.length > 1) invalid();
              return { data: await api.revision(workspaceId, id(), number("revision"), paths[0]) };
            }
            case "draft export":
            case "draft import": {
              const files = flagList(parsed, "file");
              const file = files[0] ?? invalid();
              if (target.agentMode || files.length !== 1) invalid();
              const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
              if (subcommand === "draft export") {
                if (file === "-" || args.length !== 1) invalid();

                const fields = {
                  slug: flagStr(parsed, "community"),
                  summary: flagStr(parsed, "summary"),
                  attribution: flagStr(parsed, "attribution"),
                  license: flagStr(parsed, "license"),
                };
                const update = flagBool(parsed, "update");
                const contribution =
                  !update && Object.values(fields).some((field) => field !== undefined)
                    ? (PluginContribution.safeParse(fields).data ?? invalid())
                    : undefined;
                const catalog = flagStr(parsed, "catalog");
                const published = flagBool(parsed, "published");
                const patchFile = /\.patch$/i.test(file);
                if (published && (catalog !== undefined || !patchFile || (!contribution && !update))) invalid();
                if (catalog !== undefined && ((!contribution && !update) || basename(catalog) !== "catalog.json"))
                  invalid();
                if (
                  update &&
                  ((!catalog && !published) ||
                    !patchFile ||
                    !PluginContribution.shape.slug.safeParse(fields.slug).success ||
                    fields.attribution !== undefined ||
                    fields.license !== undefined ||
                    fields.summary !== undefined)
                )
                  invalid();
                if (contribution && (patchFile ? !catalog && !published : !/\.zip$/i.test(file))) invalid();
                const revision = number("revision");
                const bundle = await api.exportSource(workspaceId, id(), revision);
                try {
                  if (update || contribution) {
                    const draft = await api.draft(workspaceId, id());
                    if (draft.revision !== revision || !canContributePlugin(draft)) throw Error("draft_conflict");
                    const systemActions = draft.actionPermissions
                      ?.filter((a) => a.uses.includes("host.full"))
                      .map((a) => a.id);
                    const data = {
                      sourceDigest: bundle.sourceDigest,
                      files: bundle.files.length,
                      ...(systemActions?.length
                        ? { systemAccess: { capability: "host.full", requiresTrust: true, actions: systemActions } }
                        : {}),
                    };
                    const warnings = systemActions?.length
                      ? [
                          cliText(
                            "This plugin includes code with full system access (host.full). Review the code before trusting this version.",
                            "此插件包含可获得完整系统权限的代码（host.full）。请先检查代码，再决定是否信任此版本。",
                            env,
                          ),
                        ]
                      : [];
                    if (patchFile && fields.slug) {
                      const remote = published
                        ? await publishedContribution(api, workspaceId, fields.slug, update, hash)
                        : undefined;
                      const raw = remote?.catalog ?? readSource(catalog ?? invalid(), pluginRegistryLimit, !update);
                      if (
                        catalog &&
                        contribution &&
                        contributionCandidates(catalog, contribution.slug).candidates.length
                      )
                        throw Error("catalog_conflict");
                      const {
                        patch,
                        changes,
                        contribution: credit,
                      } = contribution
                        ? await pluginContributionCreate(draft, bundle, contribution, raw, hash)
                        : await pluginContributionUpdate(
                            draft,
                            bundle,
                            raw,
                            remote?.base ?? (await readContributionBase(catalog ?? invalid(), fields.slug, hash)),
                            hash,
                          );
                      if (!patch) throw Error("unchanged");
                      if (remote) {
                        const current = await api.draft(workspaceId, id());
                        if (
                          !canContributePlugin(current) ||
                          current.revision !== revision ||
                          current.title !== draft.title ||
                          current.sourceDigest !== draft.sourceDigest ||
                          current.previewDigest !== draft.previewDigest
                        )
                          throw Error("draft_conflict");
                      }
                      writeFileSync(file, patch, { flag: "wx", mode: 0o600 });
                      return {
                        data: {
                          ...data,
                          contribution: credit,
                          changes,
                          ...(remote ? { baseCommit: remote.baseCommit } : {}),
                        },
                        warnings,
                      };
                    }
                    const entries = await pluginContributionFiles(
                      draft,
                      bundle,
                      contribution ?? invalid(),
                      hash,
                      catalog === undefined ? undefined : readSource(catalog, pluginRegistryLimit),
                    );
                    const { zipSync } = await import("fflate");
                    writeFileSync(file, zipSync(entries, { level: 0 }), { flag: "wx", mode: 0o600 });
                    return { data, warnings };
                  } else if (/\.zip$/i.test(file)) {
                    const entries = await pluginSourceArchiveFiles(bundle, hash);
                    const { zipSync } = await import("fflate");
                    const bytes = zipSync(entries, { level: 0, mtime: new Date(2000, 0, 1) });
                    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
                  } else {
                    await verifyPluginBundle(bundle, hash);
                    writeFileSync(file, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
                  }
                } catch (error) {
                  if (error instanceof Error && error.message === "draft_conflict")
                    throw new CliError({
                      exitCode: EXIT_CONFLICT,
                      code: "draft_conflict",
                      message: cliText(
                        "Review the latest local draft and preview before exporting.",
                        "请先核对最新的本地草稿和预览，再重新导出。",
                        env,
                      ),
                    });
                  if (published && !(error instanceof Error && error.message === "catalog_conflict"))
                    throw new CliError({
                      exitCode: EXIT_ERROR,
                      code: "export_failed",
                      message:
                        error instanceof Error && error.message === "unchanged"
                          ? cliText(
                              "The source matches the published plugin. No patch was saved.",
                              "源码与已发布版本一致，未保存补丁。",
                              env,
                            )
                          : cliText(
                              "Could not prepare a patch from the published catalog. Check the plugin ID, preview and new file name, or replace --published with --catalog <catalog.json> from a local fork.",
                              "无法基于已发布目录生成补丁。请核对插件标识、预览和新文件名，或将 --published 换成本机 Fork 的 --catalog <catalog.json>。",
                              env,
                            ),
                    });
                  throw new CliError({
                    exitCode: EXIT_ERROR,
                    code: "export_failed",
                    message: update
                      ? error instanceof Error && error.message === "unchanged"
                        ? cliText(
                            "The source matches the local fork. No patch was saved.",
                            "源码与本机 Fork 一致，未保存补丁。",
                            env,
                          )
                        : cliText(
                            "Check the plugin ID, catalog.json, the previous source in plugins/ and the new .patch file name.",
                            "请核对插件标识、catalog.json、plugins/ 下的原版源码和新补丁文件名。",
                            env,
                          )
                      : error instanceof Error && error.message === "catalog_conflict"
                        ? cliText(
                            "That plugin ID already exists. Use --update for a new .patch file or choose another ID.",
                            "已有同名插件，更新时请使用 --update 和新的 .patch 文件名，或改用其他标识。",
                            env,
                          )
                        : catalog !== undefined
                          ? cliText(
                              "Check catalog.json, the current preview and the new ZIP or patch file name.",
                              "请检查 catalog.json、当前预览和新的 ZIP 或补丁文件名。",
                              env,
                            )
                          : contribution
                            ? cliText(
                                "Check the current private preview and choose a new ZIP file.",
                                "请核对当前私人草稿的预览并使用新的 ZIP 文件名。",
                                env,
                              )
                            : cliText(
                                "Cannot save this source bundle. Choose a new file.",
                                "无法保存源码包，请使用新的文件名。",
                                env,
                              ),
                  });
                }
                return { data: { sourceDigest: bundle.sourceDigest, files: bundle.files.length } };
              }
              if (args.length) invalid();
              const digest = PluginDigest.safeParse(flagStr(parsed, "digest")).data ?? invalid();
              let raw: string;
              try {
                if (/\.zip$/i.test(file)) {
                  const bytes = readSourceBytes(file, pluginBundleBytes);
                  raw = JSON.stringify(await readPluginSourceZip(bytes, basename(file), hash, await import("fflate")));
                } else {
                  raw = readSource(file, pluginBundleBytes);
                }
                const bundle = decodePluginBundle(raw);
                if (bundle.sourceDigest !== digest) throw Error();
                await verifyPluginBundle(bundle, hash);
              } catch {
                throw new CliError({
                  exitCode: EXIT_USAGE,
                  code: "invalid_argument",
                  message: cliText("Check the file and its source digest.", "请检查文件和源码摘要。", env),
                });
              }
              const ticket = await api.prepareSource(workspaceId, raw);
              if (ticket.sourceDigest !== digest) invalid();
              return result(
                await client.command(
                  "plugin.draft.import",
                  { workspaceId, handle: ticket.handle, sourceDigest: digest },
                  commandId,
                ),
              );
            }
            case "draft create":
              return result(
                await client.command(
                  "plugin.draft.create",
                  { workspaceId, title: flagStr(parsed, "title") || invalid() },
                  commandId,
                ),
              );
            case "draft cancel":
            case "draft retry":
              return result(
                await client.command(
                  subcommand === "draft cancel" ? "plugin.draft.cancel" : "plugin.draft.retry",
                  { workspaceId, draftId: id(), revision: number("revision") },
                  commandId,
                ),
              );
            case "draft fork": {
              if (args.length !== 1 || (fromInstallation && flagStr(parsed, "revision") !== undefined)) invalid();
              const draftId = id();
              const title = flagStr(parsed, "title") || invalid();
              if (!fromInstallation)
                return result(
                  await client.command(
                    "plugin.draft.fork",
                    { workspaceId, draftId, revision: number("revision"), title },
                    commandId,
                  ),
                );
              const { installation, authoring } = await api.details(workspaceId, draftId);
              if (
                installation.workspaceId !== workspaceId ||
                installation.installationId !== draftId ||
                authoring?.draftId !== draftId ||
                !authoring.installed
              ) {
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "not_found",
                  message: cliText(
                    "The installed source is unavailable to this session.",
                    "当前会话无法读取安装版的源码。",
                    env,
                  ),
                });
              }
              const { revision, sourceDigest } = authoring.installed;
              return result(
                await client.command(
                  "plugin.draft.fork",
                  {
                    workspaceId,
                    draftId,
                    revision,
                    title,
                    installed: {
                      expectedGeneration: installation.generation,
                      digest: installation.digest,
                      sourceDigest,
                    },
                  },
                  commandId,
                ),
              );
            }
            case "draft watch": {
              const paths = flagList(parsed, "path");
              const seconds = flagStr(parsed, "seconds") === undefined ? 300 : number("seconds");
              const { validWatchPaths } = await import("./plugin-files.ts");
              if (!target.local || commandId || seconds > 1800 || args.length !== 1 || !validWatchPaths(paths))
                invalid();
              const { watchDraft } = await import("./plugin-watch.ts");
              const stop = new AbortController();
              const cancel = () => stop.abort();
              process.once("SIGINT", cancel);
              process.once("SIGTERM", cancel);
              try {
                return {
                  data: await watchDraft({
                    client,
                    env,
                    workspaceId,
                    draftId: id(),
                    baseRevision: number("base-revision", 0),
                    paths,
                    seconds,
                    signal: stop.signal,
                    emit: (event) => {
                      process.stderr.write(`${JSON.stringify(event)}\n`);
                    },
                  }),
                };
              } finally {
                process.off("SIGINT", cancel);
                process.off("SIGTERM", cancel);
              }
            }
            case "draft checkpoint": {
              const draftId = id();
              const baseRevision = number("base-revision", 0);
              const files: Array<{ path: string; blobId: string }> = [];
              const deletes = flagList(parsed, "delete");
              const names = flagList(parsed, "file");
              const paths = flagList(parsed, "path");
              if (
                deletes.length > pluginSourceLimits.files ||
                new Set(deletes).size !== deletes.length ||
                names.length > pluginSourceLimits.files ||
                names.filter((n) => n === "-").length > 1 ||
                (paths.length && paths.length !== names.length)
              )
                invalid();
              const staged = new Map<string, string>();
              let bytes = 0;
              for (const [index, filename] of names.entries()) {
                const path = paths[index] ?? (filename === "-" ? "plugin.ts" : basename(filename));
                if (!PluginSourcePath.safeParse(path).success || staged.has(path)) invalid();
                let source: string;
                try {
                  source = readSource(filename);
                } catch {
                  throw new CliError({
                    exitCode: EXIT_USAGE,
                    code: "invalid_source",
                    message: cliText(
                      "Provide a readable UTF-8 file up to 256 KiB or pipe the source using --file -.",
                      "请提供不超过 256 KiB 的 UTF-8 文件，或使用 --file - 传入源码。",
                      env,
                    ),
                  });
                }
                bytes += Buffer.byteLength(source);
                if (bytes > pluginSourceLimits.bytes) invalid();
                staged.set(path, source);
              }
              // An explicit command ID must produce the same payload on a retry, even
              // if the first attempt already advanced the draft. The Host always
              // checks the final revision and the caller's base transactionally.
              const head = baseRevision && !commandId ? await api.editingBase(workspaceId, draftId) : undefined;
              if (head && head.revision !== baseRevision) invalid();
              const pathsAfter = new Set(head?.files.map((f) => f.path));
              for (const path of deletes)
                if ((!pathsAfter.delete(path) && (!baseRevision || head)) || staged.has(path)) invalid();
              for (const path of staged.keys()) pathsAfter.add(path);
              if (pathsAfter.size > pluginSourceLimits.files) {
                const excess = pathsAfter.size - pluginSourceLimits.files;
                throw new CliError({
                  exitCode: EXIT_USAGE,
                  code: "quota_exceeded",
                  message: cliText(
                    `This revision has ${pathsAfter.size} files. Remove ${excess} to stay within the limit of ${pluginSourceLimits.files}.`,
                    `此修订有 ${pathsAfter.size} 个文件，最多 ${pluginSourceLimits.files} 个，请移除 ${excess} 个文件。`,
                    env,
                  ),
                });
              }
              if (!validPluginPaths([...pathsAfter])) invalid();
              for (const [path, source] of staged) {
                const { blobId } = await api.upload(workspaceId, draftId, source);
                files.push({ path, blobId });
              }
              if (!files.length && !deletes.length) invalid();
              return result(
                await client.command(
                  "plugin.draft.checkpoint",
                  {
                    workspaceId,
                    draftId,
                    baseRevision,
                    files,
                    deletes,
                    ...(head?.sourceDigest
                      ? {
                          editingBase: {
                            hostId: head.hostId,
                            dataEpoch: head.dataEpoch,
                            sourceDigest: head.sourceDigest,
                          },
                        }
                      : {}),
                  },
                  commandId,
                ),
              );
            }
            case "check": {
              const data = await api.draft(workspaceId, id());
              if (flagStr(parsed, "revision") && data.revision !== number("revision", 0))
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "draft_conflict",
                  message: cliText("The draft revision changed.", "草稿修订已变化。", env),
                });
              const issue = data.diagnostic;
              if (issue?.code !== "incompatible_contract" || issue.hint !== "split_host") return { data };
              if (json || quiet || flagBool(parsed, "full")) return { data };
              const messages = await loadCatalog(cliLocale(env));
              const location = terminalText([issue.file, issue.line, issue.column].filter(Boolean).join(":"));
              const lines = [
                [data.draftId, `r${data.revision}`, data.status, issue.code, location].filter(Boolean).join(" · "),
                messages["plugins.splitHost"],
              ];
              if (data.previewRevision) lines.push(`${messages["plugins.previous"]} · r${data.previewRevision}`);
              return { data, renderText: () => lines.join("\n") };
            }
            case "preview": {
              const requested = flagList(parsed, "action");
              if (requested.length > 1) invalid();
              const raw = flagStr(parsed, "input");
              return result(
                await client.command(
                  "plugin.preview.start",
                  {
                    workspaceId,
                    draftId: id(),
                    revision: number("revision"),
                    mode: "sample",
                    ...(requested[0] ? { actionId: requested[0] } : {}),
                    ...(raw !== undefined ? { input: decodePluginJson(raw, z.unknown()) } : {}),
                  },
                  commandId,
                ),
              );
            }
            case "propose": {
              const requestedActions = flagList(parsed, "action");
              if (!requestedActions.length) invalid();
              const draftId = id();
              const revision = number("revision");
              let digest: string;
              if (parsed.flags.has("digest")) {
                digest = flagStr(parsed, "digest") || invalid();
              } else {
                // Proposals only request review. Keep/activate still need the
                // operator's explicit digest. Never pick an older good build.
                const draft = await api.draft(workspaceId, draftId);
                if (
                  draft.status !== "ready" ||
                  draft.revision !== revision ||
                  draft.previewRevision !== revision ||
                  !draft.previewDigest
                ) {
                  throw new CliError({
                    exitCode: EXIT_ERROR,
                    code: "draft_conflict",
                    message: cliText(
                      "Check the draft and propose its current ready revision.",
                      "请检查草稿，提交当前已构建成功的修订版。",
                      env,
                    ),
                  });
                }
                digest = draft.previewDigest;
              }
              return result(
                await client.command(
                  "plugin.propose",
                  { workspaceId, draftId, digest, revision, requestedActions },
                  commandId,
                ),
              );
            }
            case "keep": {
              const requestedActions = flagList(parsed, "action");
              const digest = PluginDigest.safeParse(flagStr(parsed, "digest")).data ?? invalid();
              const actionId = requestedActions[0] ?? invalid();
              const runId = flagStr(parsed, "run") ?? invalid();
              if (requestedActions.length !== 1 || args.length !== 1) invalid();
              return result(
                await client.command(
                  "plugin.keep",
                  {
                    workspaceId,
                    draftId: id(),
                    revision: number("revision"),
                    digest,
                    actionId,
                    runId,
                  },
                  commandId,
                ),
              );
            }
            case "install": {
              const requestedActions = flagList(parsed, "action");
              const digest = PluginDigest.safeParse(flagStr(parsed, "digest")).data ?? invalid();
              if (!requestedActions.length || args.length !== 1) invalid();
              const retained = flagStr(parsed, "retained-data") as "restore" | "discard" | undefined;
              if (retained !== undefined && retained !== "restore" && retained !== "discard") invalid();
              const revision = number("revision");
              const draftId = id();
              const proposalReceipt = await client.command(
                "plugin.propose",
                { workspaceId, draftId, revision, digest, requestedActions },
                commandId,
              );
              const proposal = assertReceiptAccepted(proposalReceipt, `plugin ${subcommand}`);
              const proposalId = proposal.result?.proposalId;
              if (typeof proposalId !== "string")
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "invalid_receipt",
                  message: "Host did not return a plugin proposal.",
                  commandId: proposal.commandId,
                });
              const reviewed = await api.proposal(workspaceId, proposalId);
              if (
                reviewed.draftId !== draftId ||
                reviewed.revision !== revision ||
                reviewed.digest !== digest ||
                reviewed.workspaceId !== workspaceId ||
                JSON.stringify(reviewed.requestedActions) !== JSON.stringify(requestedActions)
              )
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "scope_changed",
                  message: cliText(
                    "The reviewed plugin changed before installation.",
                    "确认中的插件在安装前发生了变化。",
                    env,
                  ),
                });
              if (reviewed.stateKeys || reviewed.stateChange || reviewed.systemReview || reviewed.stateConflict)
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "review_required",
                  commandId: proposal.commandId,
                  message: cliText(
                    "Open this draft in Workbench Plugins to review saved data or system access before installing.",
                    "请在工作台的「插件」中打开这份草稿，核对已保存的数据或系统权限后再安装。",
                    env,
                  ),
                });
              const preparedReceipt = await client.command(
                "plugin.prepare",
                {
                  workspaceId,
                  proposalId,
                  expectedGeneration: reviewed.expectedGeneration,
                  digest,
                  ...(retained ? { retainedData: retained } : {}),
                },
                undefined,
              );
              const prepared = assertReceiptAccepted(preparedReceipt, `plugin ${subcommand}`);
              const operationId = prepared.result?.operationId;
              if (typeof operationId !== "string")
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "invalid_receipt",
                  message: "Host did not return an installation operation.",
                  commandId: prepared.commandId,
                });
              const activated = await client.command(
                "plugin.activate",
                {
                  workspaceId,
                  operationId,
                  expectedGeneration: reviewed.expectedGeneration,
                  digest,
                },
                undefined,
              );
              const finalReceipt = assertReceiptAccepted(activated, `plugin ${subcommand}`);
              return {
                receipt: finalReceipt,
                data: {
                  ...finalReceipt.result,
                  proposalId,
                  operationId,
                  proposalCommandId: proposal.commandId,
                  prepareCommandId: prepared.commandId,
                },
              };
            }
            case "operation run":
            case "invoke": {
              let receipt: Receipt;
              if (operation) {
                // A new description would mint a ticket for a potentially different target.
                if (
                  workspaceId === PLUGIN_HOME ||
                  args.length !== 2 ||
                  ["generation", "digest", "handle"].some((name) => parsed.flags.get(name)?.length !== 1)
                )
                  return invalid();
                receipt = await client.command(
                  "plugin.operation.run",
                  {
                    workspaceId,
                    installationId: PluginRef.safeParse(id()).data ?? invalid(),
                    actionId: PluginLocalId.safeParse(args[1]).data ?? invalid(),
                    expectedGeneration: number("generation"),
                    digest: PluginDigest.safeParse(flagStr(parsed, "digest")).data ?? invalid(),
                    handle: PluginRef.safeParse(flagStr(parsed, "handle")).data ?? invalid(),
                  },
                  commandId,
                );
              } else {
                const input = decodePluginJson(flagStr(parsed, "input") ?? "{}", z.unknown());
                receipt = await client.command(
                  "plugin.invoke",
                  {
                    workspaceId,
                    installationId: id(),
                    actionId: args[1] || invalid(),
                    generation: number("generation"),
                    input,
                    resourceRefs: [],
                  },
                  commandId,
                );
              }
              const accepted = result(receipt);
              const runId = accepted.data?.runId;
              if (!runId) return accepted;
              // After admission a read failure must not lose the original
              // receipt or cause an invocation to be replayed.
              const next = ["plugin", "inspect", runId, "--workspace", workspaceId, "--json"];
              let run: PluginRun | undefined;
              if (flagBool(parsed, "wait")) {
                const signal = AbortSignal.timeout(30000);
                try {
                  for (let ms = 80; !signal.aborted; ms = Math.min(ms * 2, 1000)) {
                    const observed = await api.run(workspaceId, runId, signal);
                    if (observed.runId !== runId || observed.workspaceId !== workspaceId) break;
                    run = observed;
                    if (run.status !== "queued" && run.status !== "running")
                      return { ...accepted, data: { ...accepted.data, run } };
                    await delay(ms, undefined, { signal });
                  }
                } catch {
                  /* Inspect the same run on reconnect. */
                }
              }
              return { ...accepted, data: { ...accepted.data, ...(run ? { run } : {}), next } };
            }
            case "service start":
            case "service stop":
            case "service reconcile": {
              if (!target.local || args.length !== 2) invalid();
              const installationId = id();
              const serviceId = args[1] ?? invalid();
              const expectedGeneration = number("generation");
              const scope = { workspaceId, installationId, expectedGeneration, serviceId };
              const { installation, action, systemAccess } = await api.describe(workspaceId, installationId, serviceId);
              const entry = action.entries[0];
              const access = systemAccess ?? invalid();
              if (installation.generation !== expectedGeneration || entry?.kind !== "host" || !entry.service) invalid();
              const approved = { ...scope, digest: installation.digest, binding: access.binding };
              if (subcommand === "service start") {
                const seconds = number("seconds", 60);
                if (seconds > 3600 || !access.trusted || access.service || access.serviceIssue === "outcome_unknown")
                  invalid();
                return result(await client.command("plugin.service.start", { ...approved, seconds }, commandId));
              }
              const runId = flagStr(parsed, "run") ?? invalid();
              if (subcommand === "service stop") {
                if (access.service?.runId !== runId) invalid();
                return result(await client.command("plugin.service.stop", { ...scope, runId }, commandId));
              }
              if (access.serviceIssue !== "outcome_unknown" || access.serviceIssueRunId !== runId) invalid();
              return result(await client.command("plugin.service.reconcile", { ...approved, runId }, commandId));
            }
            case "host trust": {
              if (!target.local || target.agentMode || args.length !== 2 || parsed.flags.get("binding")?.length !== 1)
                invalid();
              const binding = PluginDigest.safeParse(flagStr(parsed, "binding")).data ?? invalid();
              const revoke = parsed.flags.has("revoke");
              const requestedAgents = flagList(parsed, "agent");
              if (requestedAgents.length !== (parsed.flags.get("agent")?.length ?? 0)) invalid();
              if (revoke && requestedAgents.length) invalid();
              if (new Set(requestedAgents).size !== requestedAgents.length) invalid();
              const agents = requestedAgents.map((agent) => PluginRef.safeParse(agent).data ?? invalid());
              const installationId = args[0] ?? invalid();
              const actionId = args[1] ?? invalid();
              const details = await api.describe(workspaceId, installationId, actionId);
              const access = details.systemAccess;
              const entry = details.action.entries[0];
              if (
                !access ||
                details.action.id !== actionId ||
                details.installation.installationId !== installationId ||
                entry?.kind !== "host" ||
                details.installation.status !== "active"
              ) {
                throw new CliError({
                  exitCode: EXIT_ERROR,
                  code: "unsupported",
                  message: cliText(
                    "Only an active native Host plugin can be trusted.",
                    "只有处于启用状态的本机 Host 插件可以授信。",
                    env,
                  ),
                });
              }
              if (binding !== access.binding)
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "scope_changed",
                  message: cliText(
                    "The version or permissions have changed. Review plugin describe again before confirming.",
                    "版本或权限已变化，请重新运行 plugin describe 核对后再确认。",
                    env,
                  ),
                });
              if (agents.length && (entry.service || agents.some((agent) => !access.eligible.includes(agent)))) {
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "scope_changed",
                  message: cliText(
                    "One or more Agents are no longer eligible for this tool. Read the current description and try again.",
                    "有 Agent 已不再符合此工具的授信条件，请重新读取当前描述后再试。",
                    env,
                  ),
                });
              }
              const receipt = await client.command(
                "plugin.host.trust",
                {
                  workspaceId,
                  actionId,
                  installationId: details.installation.installationId,
                  expectedGeneration: details.installation.generation,
                  digest: details.installation.digest,
                  binding,
                  trusted: !revoke,
                  agents,
                },
                commandId,
              );
              const accepted = assertReceiptAccepted(receipt, `plugin ${subcommand}`);
              return {
                receipt: accepted,
                data: {
                  ...accepted.result,
                  installationId: details.installation.installationId,
                  generation: details.installation.generation,
                  actionId,
                  trusted: !revoke,
                  agents,
                },
              };
            }
            case "cancel":
              return result(await client.command("plugin.cancel", { workspaceId, runId: id() }, commandId));
            case "inspect":
              return { data: await api.run(workspaceId, id()) };
          }
        } catch (error) {
          if (operatorOnly && target.local) checkUnknownOperatorWrite(error, env, json || quiet);
          throw error;
        } finally {
          target.close();
        }
      },
    });
  }
}
