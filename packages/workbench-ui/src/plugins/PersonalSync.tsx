import {
  type PluginSyncDecision,
  type PluginSyncItem,
  type PluginSyncQuery,
  type PluginSyncReply,
  pluginSyncFiles,
  verifyPluginBundle,
} from "@ramulus/core";
import { useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { hasUnsavedSource } from "./DraftSource.tsx";
import { PluginDiff } from "./PluginDiff.tsx";

type Reply<K extends PluginSyncReply["type"]> = Extract<PluginSyncReply, { type: K }>;
function FileDiff({ path, before, after }: { path: string; before?: string | undefined; after?: string | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Disclosure
      open={open}
      onToggle={setOpen}
      mono
      summary={<bdi>{path}</bdi>}
      trailing={t(
        before === undefined
          ? "plugins.reviewAdd"
          : after === undefined
            ? "plugins.reviewRemove"
            : "plugins.fileModified",
      )}
    >
      {open ? <PluginDiff before={before ?? ""} after={after ?? ""} /> : null}
    </Disclosure>
  );
}
function Changes({ item }: { item: PluginSyncItem }) {
  const t = useT();
  const sources = (side: "local" | "remote") =>
    new Map(pluginSyncFiles(item.id, item[side]).map((file) => [file.path, file.source]));
  const push = item.action === "push";
  const before = sources(push ? "remote" : "local"),
    after = sources(push ? "local" : "remote");
  return (
    <div className="plugin-entry plugin-stack">
      <strong dir="auto">
        {item.local?.title ?? item.remote?.title} · {t(`plugins.sync.${item.action}`)}
      </strong>
      {[...new Set([...before.keys(), ...after.keys()])]
        .sort()
        .map((path) =>
          before.get(path) === after.get(path) ? null : (
            <FileDiff key={path} path={path} before={before.get(path)} after={after.get(path)} />
          ),
        )}
    </div>
  );
}

export function PersonalSync({
  target,
  select,
  refresh,
  disabled,
}: {
  target: PluginTarget;
  select: (draftId: string) => void;
  refresh: () => void;
  disabled: boolean;
}) {
  const t = useT(),
    locale = useLocale();
  const overlays = useOverlays();
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  const [status, setStatus] = useState<Reply<"status">>();
  const [account, setAccount] = useState<Reply<"account">>();
  const [page, setPage] = useState(1);
  const [browse, setBrowse] = useState<Reply<"browse">>();
  const [review, setReview] = useState<Reply<"review">>();
  const [drafts, setDrafts] = useState<{ draftId: string; title: string; revision: number }[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const { session, workspaceId, api } = target;
  if (storeBuild || !target.operator || target.remoteName || !target.online) return null;
  const binding = status?.binding;
  const locked = busy || disabled;
  const read = async (request: PluginSyncQuery) => {
    const value = await api.personalSync(workspaceId, request, session);
    session.throwIfAborted();
    return value;
  };
  const accounts = async (n: number) => {
    const value = await read({ type: "account", page: n });
    if (value.type !== "account") throw Error("invalid_source");
    setAccount((current) =>
      n > 1 && current?.account.id === value.account.id
        ? { ...value, repositories: [...current.repositories, ...value.repositories] }
        : value,
    );
    setPage(n);
  };
  const reset = () => {
    setAccount(undefined);
    setBrowse(undefined);
    setReview(undefined);
    setSelected([]);
    setDrafts([]);
    setStatus(undefined);
    clearFailure();
  };
  const load = async (auto = true) => {
    reset();
    const next = await read({ type: "status" });
    if (next.type !== "status") throw Error("invalid_source");
    if (next.binding) {
      setDrafts(next.drafts);
      setSelected(
        next.links
          .filter((l) => next.drafts.some((d) => d.draftId === l.draftId) && !hasUnsavedSource(target, l.draftId))
          .slice(0, 8)
          .map((l) => l.draftId),
      );
    }
    setStatus(next);
    if (!next.binding && auto) await accounts(1);
  };
  const compare = (request: PluginSyncQuery) =>
    void perform(async () => {
      const value = await read(request);
      if (value.type === "browse") {
        setBrowse(value);
        return;
      }
      if (value.type !== "review" || value.bindingId !== binding?.bindingId) throw Error("scope_changed");
      for (const item of value.items) {
        if (item.local) await verifyPluginBundle(item.local, hashSource);
        if (item.remote) await verifyPluginBundle(item.remote, hashSource);
      }
      session.throwIfAborted();
      setReview(value);
    });
  const dirty = (id: string) => hasUnsavedSource(target, id);
  const decide = (decision: PluginSyncDecision) =>
    void perform(async () => {
      if (decision.type === "bind" || decision.type === "create") {
        const name = decision.type === "create" ? "ramulus-plugins" : decision.repository.name;
        if (
          !(await overlays.confirm({
            title: t(decision.type === "create" ? "plugins.sync.create" : "plugins.sync.bind"),
            body: [`${decision.account.login}/${name}`, t("plugins.sync.bindNotice")].join(" · "),
          }))
        )
          return;
      }
      if (decision.type === "apply") {
        if (!review || review.items.some((item) => item.draftId && dirty(item.draftId))) throw Error("draft_conflict");
        if (
          review.items.some((i) => i.action === "push") &&
          !(await overlays.confirm({
            title: t("plugins.sync.push"),
            body: `${binding?.account.login}/${binding?.repository.name} · ${t("plugins.sync.audience")}`,
          }))
        )
          return;
        if (review.items.some((item) => item.draftId && dirty(item.draftId))) throw Error("draft_conflict");
        setReview(undefined);
      }
      const result = await sendPlugin(target, "plugin.sync", { workspaceId, decision });
      refresh();
      if (result.draftId) {
        reset();
        select(result.draftId);
        return;
      }
      await load(false);
    });
  if (!status)
    return (
      <div className="plugin-stack">
        <button type="button" className="btn sm" disabled={locked} onClick={() => void perform(() => load())}>
          {t(busy ? "common.loading" : "plugins.sync.open")}
        </button>
        {failure ? <span role="status">{t("plugins.sync.unavailable")}</span> : null}
      </div>
    );
  const blocked = review?.items.some(
    (item) => item.action === "removed" || item.action === "conflict" || (item.draftId && dirty(item.draftId)),
  );
  const info = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  return (
    <div className="plugin-stack plugin-entry">
      <div className="plugin-line">
        <strong className="plugin-grow">{t("plugins.sync.open")}</strong>
        <button type="button" className="btn sm" disabled={busy} onClick={reset}>
          {t("common.close")}
        </button>
      </div>
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure ? (
        <span role="status" className="plugin-warning">
          {t(
            failure === "outcome_unknown"
              ? "plugins.unknown"
              : failure === "draft_conflict" || failure === "consent_expired"
                ? "plugins.reviewStale"
                : "plugins.sync.unavailable",
          )}
        </span>
      ) : null}
      {!binding ? (
        <>
          <span>{t("plugins.sync.bindNotice")}</span>
          {account ? (
            <>
              <bdi dir="ltr">{account.account.login}</bdi>
              {account.repositories.map((repo) => (
                <button
                  type="button"
                  key={repo.id}
                  className="btn sm"
                  disabled={locked}
                  onClick={() => decide({ type: "bind", account: account.account, repository: repo })}
                >
                  {repo.name}
                </button>
              ))}
              {account.more ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => void perform(() => accounts(page + 1))}
                >
                  {t("plugins.moreEntries")}
                </button>
              ) : null}
              {!account.repositories.some((r) => r.name === "ramulus-plugins") ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => decide({ type: "create", account: account.account })}
                >
                  {t("plugins.sync.create")}
                </button>
              ) : null}
            </>
          ) : (
            <button type="button" className="btn sm" disabled={locked} onClick={() => void perform(() => accounts(1))}>
              {t("plugins.sync.bind")}
            </button>
          )}
        </>
      ) : (
        <>
          <RepoLink owner={binding.account.login} repo={binding.repository.name} />
          <span className="plugin-caption">
            {t("plugins.pull.private")} · <bdi dir="ltr">{binding.repository.branch}</bdi>
          </span>
          {review ? (
            <>
              <code dir="ltr">{review.commit.slice(0, 12)}</code>
              {review.items.map((item) => (
                <Changes key={item.id} item={item} />
              ))}
              {review.items.some((item) => item.action === "push") ? (
                <span className="plugin-warning">{t("plugins.sync.audience")}</span>
              ) : null}
              <div className="plugin-line">
                {!blocked ? (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={locked}
                    onClick={() => decide({ type: "apply", handle: review.handle, bindingId: binding.bindingId })}
                  >
                    {t("common.confirm")}
                  </button>
                ) : null}
                <button type="button" className="btn sm" disabled={busy} onClick={() => setReview(undefined)}>
                  {t("common.cancel")}
                </button>
              </div>
            </>
          ) : browse ? (
            <>
              <div className="plugin-line">
                <button type="button" className="btn sm" disabled={busy} onClick={() => setBrowse(undefined)}>
                  {t("shell.back")}
                </button>
                <code dir="ltr">{browse.commit.slice(0, 12)}</code>
              </div>
              {browse.entries.map((id) => (
                <div className="plugin-line" key={id}>
                  <bdi className="plugin-grow">{id}</bdi>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() =>
                      compare({ type: "restore", id, bindingId: binding.bindingId, commit: browse.commit })
                    }
                  >
                    {t("plugins.sync.copy")}
                  </button>
                </div>
              ))}
              {!browse.entries.length ? <span>{t("plugins.empty")}</span> : null}
              <div className="plugin-line">
                {browse.history.map((commit) => (
                  <button
                    key={commit}
                    type="button"
                    className="btn sm"
                    aria-pressed={browse.commit === commit}
                    disabled={locked}
                    onClick={() => compare({ type: "browse", commit, bindingId: binding.bindingId })}
                  >
                    {commit.slice(0, 12)}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              {!drafts.length ? <span>{t("plugins.emptyDrafts")}</span> : null}
              <WizardOptionGroup mode="check" label={t("plugins.drafts")}>
                {drafts.map((d) => {
                  const link = status.links.find((l) => l.draftId === d.draftId);
                  const checked = selected.includes(d.draftId);
                  return (
                    <WizardOptionCard
                      key={d.draftId}
                      compact
                      mode="check"
                      selected={checked}
                      title={d.title}
                      description={
                        dirty(d.draftId)
                          ? t("plugins.sync.dirty")
                          : link
                            ? `${info.format(link.at)} · ${link.commit.slice(0, 12)}`
                            : d.draftId.slice(-6)
                      }
                      disabled={locked || (!checked && (dirty(d.draftId) || selected.length >= 8))}
                      onSelect={() =>
                        setSelected(checked ? selected.filter((id) => id !== d.draftId) : [...selected, d.draftId])
                      }
                    />
                  );
                })}
              </WizardOptionGroup>
              {status.links.map((link) => (
                <div className="plugin-line" key={link.draftId}>
                  <bdi>{link.id}</bdi>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() => decide({ type: "stop", bindingId: binding.bindingId, draftId: link.draftId })}
                  >
                    {t("plugins.sync.stop")}
                  </button>
                </div>
              ))}
              <div className="plugin-line">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={locked || !selected.length || selected.some(dirty)}
                  onClick={() => compare({ type: "compare", drafts: selected, bindingId: binding.bindingId })}
                >
                  {t("plugins.sync.compare")}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => compare({ type: "browse", bindingId: binding.bindingId })}
                >
                  {t("plugins.sync.browse")}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked}
                  onClick={() => decide({ type: "disconnect", bindingId: binding.bindingId })}
                >
                  {t("plugins.sync.unlink")}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
function RepoLink({ owner, repo }: { owner: string; repo: string }) {
  const { platform } = useShell();
  return (
    <button
      type="button"
      className="btn sm"
      onClick={() => openExternalUrl(`https://github.com/${owner}/${repo}`, platform)}
    >
      <bdi dir="ltr">
        {owner}/{repo}
      </bdi>
    </button>
  );
}
