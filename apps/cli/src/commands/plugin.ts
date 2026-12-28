import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodePluginBundle,
  decodePluginJson,
  type PluginAutomation,
  PluginAutomationRequest,
  type PluginAutomationReview,
  PluginDigest,
  PluginRef,
  type PluginRun,
  PluginSourcePath,
  type PluginTurnHook,
  PluginTurnHookRequest,
  type PluginTurnHookReview,
  pluginBundleBytes,
  pluginSourceLimits,
  type Receipt,
  validPluginPaths,
  verifyPluginBundle,
} from "@ramulus/core";
import { z } from "zod";
import { flagBool, flagList, flagStr } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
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

const actions = [
  ["capabilities", "Read Host plugin entry kinds, versions and capabilities", ""],
  ["tools", "List Agent-callable plugin actions with generation-bound command payloads", ""],
  ["list", "List workspace plugin actions", "[--cursor <id>]"],
  ["describe", "Describe one available action", "<installation> <action>"],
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
    "Save private source to a new file as the operator",
    "<draft> --revision <n> --file <path> --confirm",
  ],
  [
    "draft import",
    "Check a source bundle and import a new private draft as the operator",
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
  ["draft fork", "Copy a saved draft revision without permissions", "<draft> --revision <n> --title <title>"],
  ["check", "Read draft build status and diagnostics", "<draft> [--revision <n>]"],
  [
    "preview",
    "Try a successful draft revision on synthetic data",
    "<draft> --revision <n> --sample [--action <id>] [--input <json>]",
  ],
  [
    "propose",
    "Ask the operator to review a specific plugin build",
    "<draft> --revision <n> --digest <sha256> --action <id>",
  ],
  [
    "keep",
    "Keep a successful simple draft in this workspace",
    "<draft> --revision <n> --digest <sha256> --action <id> --run <runId> --confirm",
  ],
  [
    "install",
    "Confirm and install a reviewed plugin draft",
    "<draft> --revision <n> --digest <sha256> --action <id> [--retained-data <restore|discard>] --confirm",
  ],
  ["invoke", "Run a declared plugin action", "<installation> <action> --generation <n> [--input <json>] [--wait]"],
  [
    "service reconcile",
    "Acknowledge an interrupted trusted service after checking its old process",
    "<installation> <service> --generation <n> --confirm",
  ],
  [
    "host trust",
    "Trust or revoke a plugin's native Host runtime",
    "<installation> <action> [--agent <id>] [--revoke] --confirm",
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
  { name: "workspace", type: "string", description: "Workspace ID" },
  { name: "title", type: "string", description: "Draft title" },
  { name: "base-revision", type: "integer", description: "Expected current draft revision" },
  { name: "revision", type: "integer", description: "Draft revision" },
  { name: "generation", type: "integer", description: "Installed generation" },
  { name: "seconds", type: "integer", description: "Watch for 1 to 1800 seconds (default 300)" },
  { name: "cursor", type: "string", description: "Next page cursor" },
  { name: "file", type: "string[]", description: "Local source file to upload" },
  { name: "path", type: "string[]", description: "Package path for each --file, in order" },
  { name: "delete", type: "string[]", description: "Relative path to remove" },
  { name: "action", type: "string[]", description: "Action to preview or propose" },
  { name: "input", type: "string", description: "Action input as JSON" },
  { name: "sample", type: "boolean", description: "Use synthetic data" },
  { name: "retained-data", type: "string", description: "Restore or discard saved data on reinstallation" },
  { name: "digest", type: "string", description: "Exact successful build digest" },
  { name: "run", type: "string", description: "Successful sample run to keep" },
  { name: "agent", type: "string[]", description: "Agent ID to allow for a trusted Host plugin" },
  { name: "revoke", type: "boolean", description: "Revoke native Host trust instead of granting it" },
];

function readSource(name: string, max: number = pluginSourceLimits.fileBytes): string {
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
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    if (!stdin) closeSync(fd);
  }
}

function pluginFailureMessage(code: string, env: Record<string, string | undefined>) {
  switch (code) {
    case "not_found":
      return cliText(
        "This item is unavailable to this session. Check the workspace and available plugins before continuing.",
        "当前会话无法使用此项。请先核对工作区和可用插件。",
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

const automationHelp: Record<string, string> = {
  "hook list": "查看已授权的回合结束动作和剩余次数",
  "hook review": "核对本机 Agent 交互回合成功后要运行的只读动作",
  "hook approve": "确认已核对的 Agent、插件动作和运行上限",
  "hook revoke": "撤销回合结束授权并停止当前插件任务",
  "automation list": "查看当前工作区的定时插件授权和剩余次数",
  "automation review": "核对计划自动执行成功后要运行的只读动作",
  "automation approve": "确认已核对的计划、插件版本和运行上限",
  "automation revoke": "撤销定时插件授权并停止当前插件任务",
  "service reconcile": "核对旧受信服务已经停止，并清除重启保护",
};

export function registerPluginCommands(registry: CommandRegistry) {
  for (const [subcommand, summary, syntax] of actions) {
    const hook = subcommand.startsWith("hook ");
    const automatic = hook || subcommand.startsWith("automation ");
    const approval = subcommand === "automation approve" || subcommand === "hook approve";
    const mutating = ![
      "list",
      "capabilities",
      "tools",
      "describe",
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
      subcommand === "service reconcile" ||
      subcommand === "host trust" ||
      subcommand === "keep" ||
      subcommand === "install";
    registry.register({
      family: "plugin",
      operatorOnly,
      subcommand,
      summary,
      ...(subcommand === "invoke"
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
                summary: "把成功的文本样例保留在当前工作区",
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
                  summary: "授予或撤销插件的本机 Host 权限",
                  flags: {
                    agent: "允许使用此插件的 Agent ID，可重复指定",
                    revoke: "撤销本机 Host 授信",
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
              : automatic
                ? {
                    helpZh: {
                      summary: automationHelp[subcommand] ?? summary,
                      flags: {
                        hook: "额外要求已采用指定的资源库回合结束 Hook",
                        runs: "最多运行次数（1 至 24）",
                        hours: "授权小时数（1 至 168）",
                        workspace: "工作区 ID",
                        input: "JSON 动作输入",
                        digest: "待确认请求的摘要",
                        confirm: "确认本次授权",
                      },
                    },
                  }
                : {}),
      mutating,
      flags: flags
        .map((flag) =>
          approval && flag.name === "confirm"
            ? { ...flag, description: hook ? "Approve this turn-end action" : "Approve this scheduled action" }
            : approval && flag.name === "digest"
              ? { ...flag, description: "Reviewed request digest" }
              : flag,
        )
        .filter(
          (flag) =>
            flag.name === "workspace" ||
            syntax.includes(`--${flag.name}`) ||
            (subcommand === "draft checkpoint" && flag.name === "delete"),
        ),
      usage: `ramulus plugin ${subcommand} ${syntax} [--workspace <id>]`,
      requiredCapabilities: [mutating ? "plugin.use" : "plugin.read"],
      handler: async ({ parsed, args, env }) => {
        if (operatorOnly && isAgentMode(env))
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: cliText("This plugin command requires a human operator.", "此插件命令需要由操作者本人执行。", env),
          });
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
          const invalid = (): never => {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_argument",
              message: `ramulus plugin ${subcommand} ${syntax}`,
            });
          };
          if (subcommand === "capabilities") return { data: await api.capabilities() };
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
          const selector = flagStr(parsed, "workspace") ?? (target.local ? env.RAMULUS_WORKSPACE_ID : undefined);
          if (mutating && (!selector || selector === "current" || selector.startsWith("branch:"))) invalid();
          const workspaceId = await selectWorkspace(selector ?? "current", target, env);
          if (subcommand === "tools") return { data: await api.tools(workspaceId) };
          const number = (name: string, min = 1) => {
            const raw = flagStr(parsed, name);
            if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) invalid();
            return Number(raw);
          };
          const id = () => args[0] || invalid();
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
              if (!flagBool(parsed, "confirm") || !requestDigest) return invalid();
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
                  next: ["plugin", "describe", "<installation>", "<action>", "--workspace", workspaceId, "--json"],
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
                entry?.kind === "toolRef" ||
                (entry?.kind === "host" && (entry.service || details.systemAccess?.trusted === false))
              )
                return { data: details };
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
                    workspaceId,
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
              if (target.agentMode || files.length !== 1 || !flagBool(parsed, "confirm")) invalid();
              const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
              if (subcommand === "draft export") {
                if (file === "-" || args.length !== 1) invalid();
                const bundle = await api.exportSource(workspaceId, id(), number("revision"));
                try {
                  await verifyPluginBundle(bundle, hash);
                  writeFileSync(file, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
                } catch {
                  throw new CliError({
                    exitCode: EXIT_ERROR,
                    code: "export_failed",
                    message: cliText(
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
                raw = readSource(file, pluginBundleBytes);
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
            case "draft fork":
              return result(
                await client.command(
                  "plugin.draft.fork",
                  {
                    workspaceId,
                    draftId: id(),
                    revision: number("revision"),
                    title: flagStr(parsed, "title") || invalid(),
                  },
                  commandId,
                ),
              );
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
              return { data };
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
              return result(
                await client.command(
                  "plugin.propose",
                  {
                    workspaceId,
                    draftId: id(),
                    digest: flagStr(parsed, "digest") || invalid(),
                    revision: number("revision"),
                    requestedActions,
                  },
                  commandId,
                ),
              );
            }
            case "keep": {
              const requestedActions = flagList(parsed, "action");
              const digest = PluginDigest.safeParse(flagStr(parsed, "digest")).data ?? invalid();
              const actionId = requestedActions[0] ?? invalid();
              const runId = flagStr(parsed, "run") ?? invalid();
              if (requestedActions.length !== 1 || !flagBool(parsed, "confirm") || args.length !== 1) invalid();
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
              if (!requestedActions.length || !flagBool(parsed, "confirm") || args.length !== 1) invalid();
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
            case "invoke": {
              const input = decodePluginJson(flagStr(parsed, "input") ?? "{}", z.unknown());
              const accepted = result(
                await client.command(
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
                ),
              );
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
            case "service reconcile": {
              if (args.length !== 2 || !flagBool(parsed, "confirm")) invalid();
              const installationId = id();
              const actionId = args[1] ?? invalid();
              const details = await api.describe(workspaceId, installationId, actionId);
              const access = details.systemAccess ?? invalid();
              const runId = access.serviceIssueRunId ?? invalid();
              if (access.serviceIssue !== "outcome_unknown") invalid();
              if (details.installation.generation !== number("generation")) invalid();
              return result(
                await client.command(
                  "plugin.service.reconcile",
                  {
                    workspaceId,
                    installationId,
                    expectedGeneration: details.installation.generation,
                    serviceId: actionId,
                    runId,
                    digest: details.installation.digest,
                    binding: access.binding,
                  },
                  commandId,
                ),
              );
            }
            case "host trust": {
              if (args.length !== 2 || !flagBool(parsed, "confirm")) invalid();
              const revoke = flagBool(parsed, "revoke");
              const requestedAgents = flagList(parsed, "agent");
              if (revoke && requestedAgents.length) invalid();
              if (new Set(requestedAgents).size !== requestedAgents.length) invalid();
              const agents = requestedAgents.map((agent) => PluginRef.safeParse(agent).data ?? invalid());
              const installationId = args[0] ?? invalid();
              const actionId = args[1] ?? invalid();
              const details = await api.describe(workspaceId, installationId, actionId);
              const access = details.systemAccess;
              const entry = details.action.entries[0];
              if (!access || entry?.kind !== "host" || details.installation.status !== "active") {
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
              if (!revoke && agents.some((agent) => !access.eligible.includes(agent))) {
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "scope_changed",
                  message: cliText(
                    "One or more Agents are no longer eligible for this plugin. Read the current description and try again.",
                    "有 Agent 已不再符合此插件的授信条件，请重新读取当前描述后再试。",
                    env,
                  ),
                });
              }
              const receipt = await client.command(
                "plugin.host.trust",
                {
                  workspaceId,
                  installationId: details.installation.installationId,
                  expectedGeneration: details.installation.generation,
                  digest: details.installation.digest,
                  binding: access.binding,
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
        } finally {
          target.close();
        }
      },
    });
  }
}
