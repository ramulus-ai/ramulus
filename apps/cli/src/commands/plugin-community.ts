import { createHash } from "node:crypto";
import { reviewPluginRegistry } from "@ramulus/client";
import { HostRequestError } from "@ramulus/client/errors";
import { PLUGIN_HOME, PluginDigest, PluginRef, type PluginRegistryPage, pluginSourceTitle } from "@ramulus/core";
import { flagBool, flagStr } from "../framework/args.ts";
import { openLocalClient } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { cliLocale, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { communityUpdates, compareCommunityDraft, reviewedReplacement } from "./plugin-community-update.ts";
import {
  checkUnknownOperatorWrite,
  explicitPluginFlag,
  localOperatorCli,
  requireLocalPluginOperator,
} from "./plugin-operator.ts";

const commands = [
  ["list", "List community plugins from the local index", "从本地索引查看社区插件", "[--refresh | --bundled]"],
  ["updates", "Check linked drafts against the community index", "核对社区草稿的更新", "[--refresh]"],
  ["compare", "Review a community update before saving", "对比社区新版与本地草稿", "<draft>"],
  [
    "apply",
    "Save the reviewed update as a draft revision",
    "将已复核的更新保存到原稿",
    "<handle> --digest <sha256> --draft <draft> --binding <sha256> --confirm",
  ],
  ["review", "Check one plugin and review its source", "核对一个社区插件的源码", "<id> [--bundled]"],
  [
    "import",
    "Import a private draft and preview it with sample data",
    "导入私人草稿并用示例数据预览",
    "<handle> --digest <sha256> --confirm",
  ],
] as const;

const flags: FlagDoc[] = [
  { name: "refresh", type: "boolean", description: "Check GitHub for a newer index" },
  { name: "bundled", type: "boolean", description: "Use only sources included with this Host, offline" },
  { name: "digest", type: "string", description: "Reviewed source digest (sourceDigest)", required: true },
  { name: "draft", type: "string", description: "ID of the reviewed draft", required: true },
  { name: "binding", type: "string", description: "Binding from community compare", required: true },
  { name: "confirm", type: "boolean", description: "Confirm saving the reviewed draft", required: true },
];

function catalogHeading(page: PluginRegistryPage, env: NodeJS.ProcessEnv) {
  return {
    bundled: cliText("Bundled index", "随附索引", env),
    current: cliText("Checked on GitHub", "已核对 GitHub", env),
    cached: cliText("Saved index", "已保存的索引", env),
    offline: cliText("Offline · Showing the last available index", "离线 · 显示上次可用索引", env),
    limited: cliText("Rate limited · Showing the last available index", "请求受限 · 显示上次可用索引", env),
  }[page.status];
}

function catalogText(page: PluginRegistryPage, env: NodeJS.ProcessEnv) {
  const entries = page.registry.entries;
  return [
    catalogHeading(page, env),
    ...(page.indexOnly && entries.length
      ? [cliText("Review may download the selected source.", "核对时可能需要下载所选源码。", env)]
      : []),
    ...entries.map((entry) =>
      terminalText(`${entry.id}  ${entry.title} · ${entry.attribution} · ${entry.license} — ${entry.summary}`),
    ),
    ...(!entries.length ? [cliText("No plugins available.", "暂无可用插件。", env)] : []),
  ].join("\n");
}

export function registerPluginCommunityCommands(registry: CommandRegistry) {
  for (const [action, summary, zh, syntax] of commands) {
    const usage = `ramulus plugin community ${action} ${syntax}`;
    const write = action === "import" || action === "apply";
    const listing = action === "list" || action === "updates";
    registry.register({
      family: "plugin",
      subcommand: `community ${action}`,
      summary,
      helpZh: {
        summary: zh,
        flags: {
          refresh: "从 GitHub 刷新索引",
          bundled: "仅使用 Host 随附的离线源码",
          digest: "已核对的源码摘要",
          draft: "本次复核的草稿 ID",
          binding: "社区更新对比结果中的绑定摘要",
          confirm: "确认保存已复核的草稿",
        },
      },
      usage,
      flags: flags.filter((flag) => syntax.includes(`--${flag.name}`)),
      operatorOnly: true,
      mutating: write,
      requiredCapabilities: [listing ? "plugin.read" : "plugin.use"],
      handler: async ({ parsed, args, env, json, quiet }) => {
        const t = (en: string, zh: string) => (json || quiet ? en : cliText(en, zh, env));
        const recovery = (code: string) => {
          if (
            (action === "apply" || action === "compare") &&
            ["scope_changed", "draft_conflict", "consent_expired", "digest_mismatch", "registry_conflict"].includes(
              code,
            )
          )
            return t(
              "This review is no longer valid. Check plugin community updates --refresh and compare the draft again.",
              "这次复核已失效。请使用 plugin community updates --refresh 核对目录，再重新对比原稿。",
            );
          switch (code) {
            case "consent_expired":
              return t(
                "Import approval expired. Check plugin community list --refresh (or --bundled offline). If still listed, run plugin community review again.",
                "导入确认已过期。请用 plugin community list --refresh 核对目录，离线时用 --bundled。若仍在目录中，再执行 plugin community review。",
              );
            case "source_ref_invalid":
              return t(
                "Could not read the selected source. Check the connection or try a bundled plugin with --bundled.",
                "无法读取所选源码，请检查网络，或使用 --bundled 选择随附插件。",
              );
            case "scope_changed":
            case "digest_mismatch":
              return t(
                "Source verification failed. Refresh the index and review the files again.",
                "源码核对失败，请刷新目录后重新复核文件。",
              );
          }
        };
        requireLocalPluginOperator(parsed, env, json || quiet);
        const invalid = (): never => {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: usage });
        };
        const bundled = flagBool(parsed, "bundled");
        const refresh = flagBool(parsed, "refresh");
        for (const name of ["refresh", "bundled"]) {
          if (parsed.flags.has(name) && !explicitPluginFlag(parsed, name)) invalid();
        }
        const id = args[0] ?? "";
        if (args.length !== (listing ? 0 : 1) || (bundled && refresh)) invalid();
        for (const { name } of flags) if (parsed.flags.has(name) && !syntax.includes(`--${name}`)) invalid();
        if (action === "compare" && !PluginRef.safeParse(id).success) invalid();
        if (action === "review" && !pluginSourceTitle(id)) invalid();
        const digest = flagStr(parsed, "digest");
        const draftId = flagStr(parsed, "draft");
        const binding = flagStr(parsed, "binding");
        if (
          action === "apply" &&
          (!PluginRef.safeParse(draftId).success ||
            !PluginDigest.safeParse(binding).success ||
            parsed.flags.get("draft")?.length !== 1 ||
            parsed.flags.get("binding")?.length !== 1)
        )
          invalid();
        if (write) {
          if (
            !PluginRef.safeParse(id).success ||
            !PluginDigest.safeParse(digest).success ||
            parsed.flags.get("digest")?.length !== 1 ||
            !explicitPluginFlag(parsed)
          )
            invalid();
        }
        const target = await openLocalClient(env);
        try {
          const client = target.client;
          const api = client.plugins;
          if (!api || (!write && !(await api.capabilities()).features.includes("static-registry"))) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: t("Community plugins are unavailable on this Host.", "此 Host 暂不支持社区插件。"),
            });
          }
          if (write) {
            const replace =
              action === "apply"
                ? await reviewedReplacement(api, draftId ?? invalid(), id, digest ?? invalid(), binding ?? invalid())
                : undefined;
            const receipt = await client.command(
              "plugin.draft.import",
              {
                workspaceId: PLUGIN_HOME,
                handle: id,
                sourceDigest: digest ?? invalid(),
                ...(replace ? { replace } : {}),
              },
              flagStr(parsed, "command-id"),
            );
            const error = receipt.error;
            const message = error && recovery(error.code);
            assertReceiptAccepted(
              message && error ? { ...receipt, error: { ...error, message } } : receipt,
              `plugin community ${action}`,
            );
            const saved = PluginRef.safeParse(receipt.result?.draftId).data;
            return {
              receipt,
              data: receipt.result,
              quietValue: saved ?? null,
              ...(saved
                ? {
                    summary: () => ({
                      data: receipt.result,
                      text: [
                        action === "apply"
                          ? t("Draft updated. The installed version is unchanged.", "原稿已更新，已安装版本保持不变。")
                          : t(
                              "Private draft saved. Installation still needs approval.",
                              "私人草稿已保存，安装需另行确认。",
                            ),
                        t("Check the sample preview", "查看示例预览进度"),
                        `${localOperatorCli(env)} plugin check ${saved}`,
                        `commandId=${terminalText(receipt.commandId)}`,
                      ].join("\n"),
                    }),
                  }
                : {}),
            };
          }
          const page = await api.registry(PLUGIN_HOME, bundled ? "bundled" : refresh ? "refresh" : "local");
          if (action === "updates") return communityUpdates(page, env, catalogHeading(page, env));
          if (action === "compare") return await compareCommunityDraft(api, page, id, env, t);
          if (action === "list") {
            const catalog = { ...page };
            delete catalog.local;
            return {
              data: catalog,
              renderText: () => catalogText(page, env),
              quietValue: () => page.registry.entries.map((entry) => entry.id).join("\n"),
            };
          }
          const entry = page.registry.entries.find((item) => item.id === id);
          if (!entry)
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "not_found",
              message: t("Check the plugin ID in the selected index.", "请在所选索引里核对插件 ID。"),
            });
          const review = await reviewPluginRegistry(
            { api, workspaceId: PLUGIN_HOME, session: api.session },
            page,
            entry,
            async (source) => createHash("sha256").update(source).digest("hex"),
          );
          const { ticket, bundle, origin } = review;
          return {
            data: { entry, ...review },
            quietValue: ticket.handle,
            renderText: () =>
              [
                terminalText(`${entry.title} · ${entry.attribution} · ${entry.license}`),
                terminalText(entry.summary),
                origin ? terminalText(`${origin.repository} @ ${origin.commit}`) : t("Offline snapshot", "离线快照"),
                t("Actions · ", "动作 · ") + terminalText(entry.actions.join(", ")),
                ...(entry.risks.length ? [t("Permissions · ", "权限 · ") + terminalText(entry.risks.join(", "))] : []),
                ...bundle.files.map((file) =>
                  [
                    `--- ${terminalText(file.path)}`,
                    ...file.source.split("\n").map((line) => `  | ${terminalText(line)}`),
                  ].join("\n"),
                ),
                t(
                  "Import as a private draft and preview with sample data. No installation.",
                  "导入私人草稿后会用示例数据预览，不会安装。",
                ),
                t("Confirm before ", "确认截止时间 ") + new Date(ticket.expiresAt).toLocaleString(cliLocale(env)),
                `${localOperatorCli(env)} plugin community import ${ticket.handle} --digest ${ticket.sourceDigest} --confirm`,
              ].join("\n"),
          };
        } catch (error) {
          checkUnknownOperatorWrite(error, env, json || quiet);
          if (error instanceof HostRequestError) {
            const message = recovery(error.code);
            if (message) throw new HostRequestError(error.status, error.code, message);
          } else if (error instanceof Error && recovery(error.message)) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: error.message,
              message: recovery(error.message) ?? error.message,
            });
          }
          throw error;
        } finally {
          target.close();
        }
      },
    });
  }
}
