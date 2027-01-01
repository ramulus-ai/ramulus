import { createHash } from "node:crypto";
import { type PluginClient, reviewPluginRegistry } from "@ramulus/client";
import { HostRequestError } from "@ramulus/client/errors";
import {
  overwrittenPluginEdits,
  PLUGIN_HOME,
  type PluginEditingBase,
  type PluginRegistryCopy,
  type PluginRegistryPage,
  type PluginSourceAccess,
  type PluginSourceBundle,
  pluginRepository,
  pluginSourceChanges,
  samePluginSource,
  verifyPluginBundle,
} from "@ramulus/core";
import { CliError, EXIT_CONFLICT, EXIT_NOT_FOUND } from "../framework/envelope.ts";
import { cliLocale, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { localOperatorCli } from "./plugin-operator.ts";

const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
type Translate = (en: string, zh: string) => string;
const prefix = (env: NodeJS.ProcessEnv) => `${localOperatorCli(env)} plugin community`;

// Only a checked index can establish whether a registry entry was updated or removed.
// Multiple copies can have the same title or ID. Only the draft identifies the target.
function updateState(
  page: PluginRegistryPage,
  copy: PluginRegistryCopy,
): "available" | "current" | "edited" | "removed" | "unverified" {
  if (copy.removed) return "removed";
  if (!page.checkedAt || (page.status !== "cached" && page.status !== "current")) return "unverified";
  const entry = page.registry.entries.find((e) => e.id === copy.entryId);
  if (!entry) return "unverified";
  if (entry.sourceDigest === copy.sourceDigest) return "current";
  if (entry.sourceDigest === copy.baselineDigest) return "edited";
  return "available";
}

export function communityUpdates(page: PluginRegistryPage, env: NodeJS.ProcessEnv, heading: string) {
  const items = (page.local?.copies ?? []).map((copy) => ({
    draftId: copy.draftId,
    entryId: copy.entryId,
    title: copy.title,
    revision: copy.revision,
    status: updateState(page, copy),
  }));
  const t: Translate = (en, zh) => cliText(en, zh, env);
  const labels = {
    available: t("Update available", "有新版"),
    current: t("Draft matches the index", "草稿与目录一致"),
    edited: t("Local edits only", "仅本地有改动"),
    removed: t("Removed from the index. Local copy kept.", "已从目录下架，保留本机副本。"),
    unverified: t("Update status unavailable", "暂时无法核对更新"),
  };
  return {
    data: { status: page.status, checkedAt: page.checkedAt, retryAt: page.retryAt, items },
    renderText: () =>
      [
        heading,
        ...items.flatMap((item) => [
          terminalText(
            `${item.title} · ${item.entryId} · ${item.draftId} · r${item.revision} · ${labels[item.status]}`,
          ),
          ...(item.status === "available" ? [`${prefix(env)} compare ${item.draftId}`] : []),
        ]),
        ...(!items.length ? [t("No linked community drafts.", "没有关联社区来源的草稿。")] : []),
        ...(items.some((i) => i.status === "removed")
          ? [`https://github.com/${pluginRepository}/security/advisories`]
          : []),
        ...(page.retryAt
          ? [t("Try again after ", "请在此时间后重试 ") + new Date(page.retryAt).toLocaleString(cliLocale(env))]
          : page.status !== "current"
            ? [`${prefix(env)} updates --refresh`]
            : []),
      ].join("\n"),
  };
}

// This fingerprint detects a stale review. The Host owns ticket validity, source
// identity, write authority, the exact revision and local overwrite protection.
function replacement(head: PluginEditingBase, draftId: string, handle: string, digest: string) {
  if (head.workspaceId !== PLUGIN_HOME || head.draftId !== draftId || !head.sourceDigest) throw Error("draft_conflict");
  const { hostId, dataEpoch, revision, sourceDigest } = head;
  const replace = { draftId, hostId, dataEpoch, revision, sourceDigest };
  const binding = createHash("sha256")
    .update(JSON.stringify([replace, handle, digest]))
    .digest("hex");
  return { replace, binding };
}

export async function reviewedReplacement(
  api: PluginClient,
  draftId: string,
  handle: string,
  digest: string,
  binding: string,
) {
  const head = await api.editingBase(PLUGIN_HOME, draftId, api.session);
  const checked = replacement(head, draftId, handle, digest);
  if (checked.binding !== binding) throw Error("draft_conflict");
  return checked.replace;
}

function fileChanges(base: PluginSourceBundle, next: PluginSourceBundle) {
  const changes = pluginSourceChanges(base.files, next.files);
  return [...changes.deletes, ...changes.files.map((file) => file.path)].sort().map((path) => ({
    path,
    before: base.files.find((f) => f.path === path)?.source,
    after: next.files.find((f) => f.path === path)?.source,
  }));
}

export async function compareCommunityDraft(
  api: PluginClient,
  page: PluginRegistryPage,
  draftId: string,
  env: NodeJS.ProcessEnv,
  t: Translate,
) {
  const copy = page.local?.copies.find((c) => c.draftId === draftId);
  if (!copy)
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: t("Choose a draft from plugin community updates.", "请从 plugin community updates 选择草稿。"),
    });
  const status = updateState(page, copy);
  const entry = page.registry.entries.find((e) => e.id === copy.entryId);
  if (status !== "available" || !entry)
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: status === "removed" ? "source_ref_invalid" : "no_update",
      message:
        status === "removed"
          ? t("The entry was removed. Your local copy is unchanged.", "社区已下架此插件，保留原稿。")
          : t(
              "No update to compare in this index. Check plugin community updates --refresh.",
              "当前目录没有可对比的新版，请用 plugin community updates --refresh 核对。",
            ),
    });
  const { session } = api;
  const draft = await api.draft(PLUGIN_HOME, draftId, session);
  const from = draft.sourceOrigin;
  if (
    draft.workspaceId !== PLUGIN_HOME ||
    draft.draftId !== draftId ||
    draft.revision !== copy.revision ||
    draft.sourceDigest !== copy.sourceDigest ||
    from?.kind !== "registry" ||
    from.repository !== pluginRepository ||
    from.path !== copy.entryId ||
    from.commit !== copy.commit ||
    from.sourceDigest !== copy.baselineDigest ||
    from.ownerId !== page.registry.ownerId ||
    from.repositoryId !== page.registry.repositoryId
  )
    throw Error("draft_conflict");
  const review = await reviewPluginRegistry({ api, workspaceId: PLUGIN_HOME, session }, page, entry, hash);
  const { ticket, bundle, origin } = review;
  try {
    if (!origin || !samePluginSource(from, origin)) throw Error("scope_changed");
    const read = async (revision: number, digest: string) => {
      const bundle = await api.exportSource(PLUGIN_HOME, draftId, revision, session);
      await verifyPluginBundle(bundle, hash);
      if (bundle.sourceDigest !== digest) throw Error("draft_conflict");
      return bundle;
    };
    const base = await read(copy.revision, copy.sourceDigest);
    const original = from.revision === copy.revision ? base : await read(from.revision, from.sourceDigest);
    const overwritten = overwrittenPluginEdits(original.files, base.files, bundle.files);
    const changes = fileChanges(base, bundle);
    if (!changes.length) throw Error("draft_conflict");
    let actions: PluginSourceAccess["actions"] | undefined;
    let incompatible = false;
    if (ticket.compareAccess && draft.previewRevision === draft.revision) {
      try {
        const access = await api.compareSource(
          PLUGIN_HOME,
          {
            handle: ticket.handle,
            draftId,
            revision: copy.revision,
            baseDigest: copy.sourceDigest,
            sourceDigest: ticket.sourceDigest,
          },
          session,
        );
        actions = access.actions;
      } catch (error) {
        if (
          !(error instanceof HostRequestError) ||
          !["type_error", "dependency_unsupported", "incompatible_contract"].includes(error.code)
        )
          throw error;
        incompatible = true;
      }
    }
    const head = await api.editingBase(PLUGIN_HOME, draftId, session);
    if (head.revision !== copy.revision || head.sourceDigest !== copy.sourceDigest) throw Error("draft_conflict");
    const { binding } = replacement(head, draftId, ticket.handle, ticket.sourceDigest);
    const saveCopy = incompatible || overwritten.length > 0;
    const next = saveCopy
      ? `import ${ticket.handle} --digest ${ticket.sourceDigest} --confirm`
      : `apply ${ticket.handle} --digest ${ticket.sourceDigest} --draft ${draftId} --binding ${binding} --confirm`;
    const command = `${prefix(env)} ${next}`;
    return {
      data: {
        draftId,
        revision: copy.revision,
        entry,
        origin,
        ticket,
        overwritten,
        changes,
        actions: actions ?? null,
        ...(saveCopy ? {} : { binding }),
        command,
      },
      renderText: () =>
        [
          terminalText(`${entry.title} · ${entry.attribution} · ${entry.license}`),
          terminalText(`${draftId} · r${copy.revision} · ${from.commit} → ${origin.commit}`),
          t("Actions · ", "动作 · ") + terminalText(entry.actions.join(", ")),
          ...(entry.risks.length ? [t("Permissions · ", "权限 · ") + terminalText(entry.risks.join(", "))] : []),
          ...(actions
            ? actions.map((a) =>
                terminalText(`${a.id} · ${JSON.stringify(a.before ?? null)} → ${JSON.stringify(a.after ?? null)}`),
              )
            : [
                t(
                  "Permission comparison unavailable. Review the source before installing.",
                  "无法逐项对比权限，安装前请复核源码。",
                ),
              ]),
          ...changes.flatMap(({ path, before, after }) => [
            terminalText(path),
            ...(before === undefined ? [] : before.split("\n").map((line) => `- ${terminalText(line)}`)),
            ...(after === undefined ? [] : after.split("\n").map((line) => `+ ${terminalText(line)}`)),
          ]),
          ...(overwritten.length
            ? [t("Keep your edits in ", "保留以下文件的本地改动 ") + terminalText(overwritten.join(", "))]
            : []),
          ...(saveCopy
            ? [
                incompatible
                  ? t(
                      "This Host could not compile the update. Save a separate draft for repair.",
                      "当前 Host 无法编译新版，可另存为草稿后修复。",
                    )
                  : t("Preview the update as a separate draft.", "将新版另存为草稿并预览。"),
              ]
            : [
                t(
                  "Update this draft and preview it. The installed version stays active.",
                  "更新原稿并预览，已安装版本继续使用。",
                ),
              ]),
          t("Confirm before ", "确认截止时间 ") + new Date(ticket.expiresAt).toLocaleString(cliLocale(env)),
          command,
        ].join("\n"),
    };
  } catch (error) {
    await api.releaseSource(PLUGIN_HOME, ticket, session).catch(() => {});
    throw error;
  }
}
