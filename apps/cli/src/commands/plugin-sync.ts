import { createHash } from "node:crypto";
import { HostRequestError } from "@ramulus/client/errors";
import {
  PLUGIN_HOME,
  PluginRef,
  type PluginSyncBinding,
  type PluginSyncDecision,
  PluginSyncQuery,
  type PluginSyncReply,
  type PluginSyncReview,
  pluginSyncFiles,
  verifyPluginBundle,
} from "@ramulus/core";
import { flagStr } from "../framework/args.ts";
import { openLocalClient } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { cliLocale, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import {
  checkUnknownOperatorWrite,
  explicitPluginFlag,
  localOperatorCli,
  requireLocalPluginOperator,
} from "./plugin-operator.ts";

const commands = [
  [
    "status",
    "",
    "Show the local binding and eligible drafts without contacting GitHub",
    "查看本机绑定和可同步草稿，不连接 GitHub",
  ],
  ["repos", "[--page <n>]", "List private repositories owned by your GitHub account", "列出本人拥有的 GitHub 私库"],
  [
    "bind",
    "<owner/repo> [--page <n>] --confirm",
    "Connect an existing private repository without uploading",
    "绑定已有私库，不上传源码",
  ],
  [
    "create",
    "<owner> --confirm",
    "Create and connect a private ramulus-plugins repository",
    "创建并绑定专用私库 ramulus-plugins",
  ],
  ["review", "<draft> [draft...]", "Review up to eight drafts before syncing", "核对本次同步的草稿，最多八份"],
  [
    "history",
    "[commit] [--tip <sha> --page <n>]",
    "Browse private plugins at a commit and page through history",
    "查看私库中某次提交的插件和历史记录",
  ],
  ["restore", "<plugin> <commit>", "Review a version to restore as a separate draft", "核对要恢复为独立草稿的版本"],
  [
    "apply",
    "<handle> --binding <id> --confirm",
    "Confirm the exact sync or restore you reviewed",
    "确认已核对的同步或恢复",
  ],
  [
    "stop",
    "<draft> --binding <id> --confirm",
    "Stop syncing a draft and keep both copies",
    "停止同步一份草稿，保留两端内容",
  ],
  ["disconnect", "--binding <id> --confirm", "Disconnect locally and keep all copies", "本机解绑，保留两端内容"],
] as const;
const flags: FlagDoc[] = [
  { name: "binding", type: "string", description: "Binding ID from status or review" },
  { name: "page", type: "integer", description: "Page number, starting at 1" },
  { name: "tip", type: "string", description: "Full branch tip from the history cursor" },
  { name: "confirm", type: "boolean", description: "Confirm this decision" },
];
type Reply<K extends PluginSyncReply["type"]> = Extract<PluginSyncReply, { type: K }>;

function reviewText(review: PluginSyncReview, binding: PluginSyncBinding, env: NodeJS.ProcessEnv) {
  const t = (en: string, zh: string) => cliText(en, zh, env);
  const labels = {
    push: t("Upload to GitHub", "上传到 GitHub"),
    pull: t("Update local draft", "更新本机草稿"),
    same: t("Already in sync", "内容一致"),
    copy: t("Restore a new draft", "恢复为新草稿"),
    removed: t("Missing on GitHub. Local copy kept.", "GitHub 中已不存在，已保留本机副本。"),
    conflict: t("Conflict. Both copies kept.", "存在冲突，保留两端内容。"),
  };
  const lines = [
    `${binding.account.login}/${binding.repository.name} · ${terminalText(binding.repository.branch)} · ${review.commit}`,
  ];
  if (review.items.some((i) => i.action === "push"))
    lines.push(t("Repository collaborators can read uploaded source.", "仓库协作者也能读取上传的源码。"));
  for (const item of review.items) {
    lines.push("", [labels[item.action], item.id, item.draftId].filter(Boolean).join(" · "));
    const files = (side: "local" | "remote") => new Map(pluginSyncFiles(item, side).map((f) => [f.path, f.source]));
    const before = files(item.action === "push" ? "remote" : "local");
    const after = files(item.action === "push" ? "local" : "remote");
    for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const from = before.get(path),
        to = after.get(path);
      if (from === to) continue;
      lines.push(terminalText(path));
      // Quote control characters and retain the final newline in the reviewed bytes.
      if (from !== undefined) for (const line of from.split("\n")) lines.push(`- ${terminalText(line)}`);
      if (to !== undefined) for (const line of to.split("\n")) lines.push(`+ ${terminalText(line)}`);
    }
    if (item.action === "conflict")
      lines.push(`${localOperatorCli(env)} plugin sync restore ${item.id} ${review.commit}`);
  }
  if (!review.items.some((i) => i.action === "conflict" || i.action === "removed")) {
    lines.push(
      "",
      t("Confirm before ", "确认截止时间 ") + new Date(review.expiresAt).toLocaleString(cliLocale(env)),
      `${localOperatorCli(env)} plugin sync apply ${review.handle} --binding ${binding.bindingId} --confirm`,
    );
  }
  return lines.join("\n");
}

function syncIssue(code: string, env: NodeJS.ProcessEnv) {
  const t = (en: string, zh: string) => cliText(en, zh, env);
  switch (code) {
    case "github_cli_missing":
      return t(
        "To sync, install GitHub CLI on this Host from https://cli.github.com/ and sign in. Local drafts still work.",
        "要同步，请在本机从 https://cli.github.com/ 安装 GitHub CLI 并登录。本地草稿仍可使用。",
      );
    case "github_login_required":
      return t(
        "Local drafts still work. To sync, sign in on this Host with gh auth login --hostname github.com --web",
        "本地草稿仍可使用。要同步，请在本机运行 gh auth login --hostname github.com --web",
      );
    case "github_config_invalid":
      return t(
        "Use absolute paths for GH_CONFIG_DIR and XDG_CONFIG_HOME when set. Restart this Host to retry.",
        "若设置了 GH_CONFIG_DIR 或 XDG_CONFIG_HOME，请改用绝对路径，重启本机 Host 后重试。",
      );
    case "github_repo_empty":
      return t(
        "Add a README to the default branch on GitHub, then bind again.",
        "请在 GitHub 默认分支添加 README，再重新绑定。",
      );
    case "github_unavailable":
      return t("GitHub is unavailable. Check your connection and retry.", "暂时无法连接 GitHub，请检查网络后重试。");
    case "consent_expired":
    case "draft_conflict":
    case "scope_changed":
      return t("Review the current account, binding and versions again.", "请重新核对账号、绑定和版本。");
  }
}

export function registerPluginSyncCommands(registry: CommandRegistry) {
  for (const [name, syntax, summary, zh] of commands) {
    const mutating = syntax.includes("--confirm");
    const usage = `ramulus plugin sync ${name} ${syntax}`.trim();
    registry.register({
      family: "plugin",
      subcommand: `sync ${name}`,
      summary,
      usage,
      operatorOnly: true,
      mutating,
      requiredCapabilities: [mutating ? "plugin.use" : "plugin.read"],
      flags: flags.filter((flag) => syntax.includes(`--${flag.name}`)),
      helpZh: {
        summary: zh,
        flags: {
          binding: "状态或复核结果中的绑定 ID",
          page: "页码，从 1 开始",
          tip: "历史游标中的完整分支提交",
          confirm: "确认本次操作",
        },
      },
      handler: async ({ parsed, args, env, json, quiet }) => {
        const locale = json || quiet ? { RAMULUS_LOCALE: "en" } : env;
        const t = (en: string, zh: string) => cliText(en, zh, locale);
        const invalid = (): never => {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: usage });
        };
        requireLocalPluginOperator(parsed, env, json || quiet);
        const counts = { status: 0, repos: 0, bind: 1, create: 1, restore: 2, apply: 1, stop: 1, disconnect: 0 };
        if (
          name === "review"
            ? args.length < 1 || args.length > 8
            : name === "history"
              ? args.length > 1
              : args.length !== counts[name]
        )
          invalid();
        for (const key of ["binding", "page", "tip"]) {
          const values = parsed.flags.get(key);
          if (values && (values.length !== 1 || !flagStr(parsed, key))) invalid();
        }
        if (mutating && !explicitPluginFlag(parsed)) invalid();
        const pageArg = flagStr(parsed, "page");
        const page = Number(pageArg ?? "1");
        if (
          !Number.isSafeInteger(page) ||
          page < 1 ||
          String(page) !== (pageArg ?? "1") ||
          (name !== "history" && page > 100)
        )
          invalid();
        const tip = flagStr(parsed, "tip");
        if (name === "history" && page > 1 && !tip) invalid();
        const bindingId = flagStr(parsed, "binding");
        if (syntax.includes("--binding") && !PluginRef.safeParse(bindingId).success) invalid();
        const first = args[0] ?? "";
        if ((name === "apply" || name === "stop") && !PluginRef.safeParse(first).success) invalid();
        const prefix = `${localOperatorCli(env)} plugin sync`;
        const mismatch = (): never => {
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "scope_changed",
            message: t(
              "The review does not match your selection. Review it again.",
              "复核结果与所选内容不符，请重新核对。",
            ),
          });
        };

        const target = await openLocalClient(env);
        try {
          const { client } = target;
          const api = client.plugins;
          if (!api || !(await api.capabilities()).features.includes("personal-github"))
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: t("This Host does not support personal sync.", "此 Host 不支持个人同步。"),
            });
          const read = async <K extends PluginSyncReply["type"]>(request: PluginSyncQuery, expected: K) => {
            const query = PluginSyncQuery.safeParse(request);
            if (!query.success) return invalid();
            const response = await api.personalSync(PLUGIN_HOME, query.data);
            if (response.type !== expected) return mismatch();
            return response as Reply<K>;
          };
          const send = async (decision: PluginSyncDecision) => {
            const receipt = await client.command(
              "plugin.sync",
              { workspaceId: PLUGIN_HOME, decision },
              flagStr(parsed, "command-id"),
            );
            const error = receipt.error;
            const message = error && syncIssue(error.code, locale);
            assertReceiptAccepted(
              message && error ? { ...receipt, error: { ...error, message } } : receipt,
              `plugin sync ${name}`,
            );
            return {
              receipt,
              data: receipt.result,
              quietValue: receipt.result?.draftId ?? receipt.result?.commit ?? receipt.result?.bindingId ?? null,
            };
          };
          if (name === "apply") return await send({ type: "apply", bindingId: bindingId ?? invalid(), handle: first });
          if (name === "stop") return await send({ type: "stop", bindingId: bindingId ?? invalid(), draftId: first });
          if (name === "disconnect") return await send({ type: "disconnect", bindingId: bindingId ?? invalid() });
          if (name === "repos" || name === "bind" || name === "create") {
            const data = await read({ type: "account", page }, "account");
            const owner = data.account.login;
            const hasDedicated = data.repositories.some((repo) => repo.name.toLowerCase() === "ramulus-plugins");
            if (name === "repos")
              return {
                data,
                renderText: () => {
                  const lines = [owner];
                  if (data.repositories.length) {
                    lines.push(
                      t(
                        "Connect one private repository. No drafts will be uploaded.",
                        "选择一个私库绑定，不会上传草稿。",
                      ),
                    );
                    for (const repo of data.repositories) {
                      lines.push(
                        `${owner}/${repo.name} · ${terminalText(repo.branch)}`,
                        `${prefix} bind ${owner}/${repo.name} --page ${page} --confirm`,
                      );
                    }
                  } else {
                    lines.push(
                      page === 1 && !data.more
                        ? t("No eligible private repositories.", "暂无可绑定的私库。")
                        : t("No eligible private repositories on this page.", "本页没有可绑定的私库。"),
                    );
                  }
                  if (page === 1 && !data.more && !hasDedicated)
                    lines.push(
                      t(
                        "Create and connect a private ramulus-plugins repository",
                        "创建并绑定专用私库 ramulus-plugins",
                      ),
                      `${prefix} create ${owner} --confirm`,
                    );
                  if (data.more && page < 100) lines.push(`${prefix} repos --page ${page + 1}`);
                  else if (!data.repositories.length && page > 1) lines.push(`${prefix} repos`);
                  return lines.join("\n");
                },
              };
            const repository = data.repositories.find((repo) => `${owner}/${repo.name}` === first);
            if (name === "bind" && repository) return await send({ type: "bind", account: data.account, repository });
            if (name === "create" && first === owner && !hasDedicated)
              return await send({ type: "create", account: data.account });
            const repos = `${prefix} repos${page > 1 ? ` --page ${page}` : ""}`;
            throw new CliError({
              exitCode: EXIT_CONFLICT,
              code: "scope_changed",
              message: t(`Check the account and repository with ${repos}`, `请先核对账号与仓库，运行 ${repos}`),
            });
          }
          const data = await read({ type: "status" }, "status");
          const binding = data.binding;
          if (name === "status")
            return {
              data,
              quietValue: binding?.bindingId ?? null,
              renderText: () =>
                binding
                  ? [
                      `${binding.account.login}/${binding.repository.name} · ${binding.bindingId}`,
                      ...data.drafts.map((d) => {
                        const link = data.links.find((l) => l.draftId === d.draftId);
                        return [
                          d.draftId,
                          terminalText(d.title),
                          `r${d.revision}`,
                          ...(link ? [link.id, link.commit, new Date(link.at).toLocaleString(cliLocale(env))] : []),
                        ].join(" · ");
                      }),
                    ].join("\n")
                  : t(
                      `No private repository connected. Run ${prefix} repos`,
                      `尚未绑定私库。查看可用仓库请运行 ${prefix} repos`,
                    ),
            };
          if (!binding)
            throw new CliError({
              exitCode: EXIT_CONFLICT,
              code: "not_bound",
              message: t("Connect a private repository first.", "请先绑定私库。"),
            });
          const bound = { bindingId: binding.bindingId };
          if (name === "history") {
            const history = await read(
              {
                type: "browse",
                ...bound,
                ...(first ? { commit: first } : {}),
                ...(tip ? { cursor: { tip, page } } : {}),
              },
              "browse",
            );
            if (
              (first && history.commit !== first) ||
              (tip && (history.cursor.tip !== tip || history.cursor.page !== page))
            )
              return mismatch();
            return {
              data: history,
              renderText: () =>
                [
                  history.commit,
                  ...history.entries.map((id) => `${prefix} restore ${id} ${history.commit}`),
                  ...history.history.map((row) => `${prefix} history ${row.commit}`),
                  ...(history.more
                    ? [`${prefix} history --tip ${history.cursor.tip} --page ${history.cursor.page + 1}`]
                    : []),
                ].join("\n"),
            };
          }
          const review = await read(
            name === "restore"
              ? { type: "restore", id: first, commit: args[1] ?? invalid(), ...bound }
              : { type: "compare", drafts: args, ...bound },
            "review",
          );
          if (review.bindingId !== binding.bindingId) return mismatch();
          if (name === "restore") {
            const [item] = review.items;
            if (
              review.commit !== args[1] ||
              review.items.length !== 1 ||
              item?.id !== first ||
              item.action !== "copy" ||
              !item.remote ||
              item.draftId ||
              item.local
            )
              return mismatch();
          } else if (
            review.items.length !== args.length ||
            review.items.some((item, index) => item.draftId !== args[index] || !item.local || item.action === "copy")
          )
            return mismatch();
          for (const item of review.items) {
            for (const side of ["local", "remote"] as const) {
              const bundle = item[side];
              try {
                if (bundle) await verifyPluginBundle(bundle, async (s) => createHash("sha256").update(s).digest("hex"));
                pluginSyncFiles(item, side);
              } catch {
                return mismatch();
              }
            }
          }
          return {
            data: { ...review, binding },
            quietValue: review.items.some((i) => i.action === "removed" || i.action === "conflict")
              ? null
              : review.handle,
            renderText: () => reviewText(review, binding, env),
          };
        } catch (error) {
          checkUnknownOperatorWrite(error, env, json || quiet);
          if (error instanceof HostRequestError) {
            const message = syncIssue(error.code, locale);
            if (message) throw new HostRequestError(error.status, error.code, message);
          }
          throw error;
        } finally {
          target.close();
        }
      },
    });
  }
}
