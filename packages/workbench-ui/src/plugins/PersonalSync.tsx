import {
  type PluginSyncDecision,
  type PluginSyncItem,
  type PluginSyncQuery,
  type PluginSyncReply,
  pluginSyncFiles,
  verifyPluginBundle,
} from "@ramulus/core";
import { type ReactNode, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { hasUnsavedSource } from "./DraftSource.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { SourceDependencies } from "./VersionChanges.tsx";

const loginCommand = "gh auth login --hostname github.com --web";

function SyncProblem({ failure }: { failure: string }) {
  const t = useT();
  const { openSettings, platform } = useShell();
  const overlays = useOverlays();
  const message =
    failure === "github_cli_missing"
      ? "plugins.sync.missing"
      : failure === "github_login_required"
        ? "plugins.sync.login"
        : failure === "github_unavailable"
          ? "plugins.sync.network"
          : failure === "outcome_unknown"
            ? "plugins.unknown"
            : failure === "draft_conflict" || failure === "consent_expired"
              ? "plugins.reviewStale"
              : failure === "github_repo_empty"
                ? "plugins.sync.emptyRepo"
                : "plugins.sync.unavailable";
  return (
    <div className="plugin-stack">
      <span role="status" className={failure === "github_login_required" ? undefined : "plugin-warning"}>
        {t(message)}
      </span>
      {failure === "github_cli_missing" ? (
        <div className="plugin-line">
          <button type="button" className="btn sm" onClick={() => openSettings("nativeCli", "nativeCli.gh")}>
            {t("nativeCli.title")}
          </button>
        </div>
      ) : failure === "github_login_required" ? (
        <div className="plugin-line">
          <code dir="ltr">{loginCommand}</code>
          <button
            type="button"
            className="btn sm"
            onClick={async () => {
              const copied = await copyClientText(loginCommand, platform);
              overlays.toast(t(copied ? "set.copied" : "common.copyFailed"), { kind: copied ? "ok" : "err" });
            }}
          >
            {t("set.copyCommand")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

type Reply<K extends PluginSyncReply["type"]> = Extract<PluginSyncReply, { type: K }>;
function CommitHistory({
  browse,
  disabled,
  visit,
}: {
  browse: Reply<"browse">;
  disabled: boolean;
  visit: (commit: string, cursor: Reply<"browse">["cursor"]) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const { commit, history, cursor, more } = browse;
  const { tip, page } = cursor;
  // Keep the selected snapshot visible across pages and unrelated branch commits.
  const inPage = history.some((entry) => entry.commit === commit);
  return (
    <>
      <label className="plugin-stack">
        {t("plugins.history")}
        <select
          className="input"
          value={commit}
          disabled={disabled || !history.length}
          onChange={(event) => visit(event.currentTarget.value, cursor)}
        >
          {!inPage ? <option value={commit}>{commit.slice(0, 12)}</option> : null}
          {history.map((entry) => (
            <option key={entry.commit} value={entry.commit}>
              {entry.at === undefined ? null : `${date.format(entry.at)} · `}
              {entry.commit.slice(0, 12)}
            </option>
          ))}
        </select>
      </label>
      {page > 1 || more ? (
        <div className="plugin-line">
          <button
            type="button"
            className="btn sm"
            disabled={disabled || page === 1}
            onClick={() => visit(commit, { tip, page: page - 1 })}
          >
            {t("plugins.sync.newer")}
          </button>
          <span className="plugin-caption num" role="status">
            {t("plugins.sync.page", { n: page.toLocaleString(locale) })}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={disabled || !more}
            onClick={() => visit(commit, { tip, page: page + 1 })}
          >
            {t("plugins.sync.older")}
          </button>
        </div>
      ) : null}
    </>
  );
}

function Repositories({
  result,
  disabled,
  next,
  decide,
}: {
  result: Reply<"account">;
  disabled: boolean;
  next: () => void;
  decide: (decision: PluginSyncDecision) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(6);
  const { account, repositories, more } = result;
  const dedicated = repositories.find((r) => r.name.toLowerCase() === "ramulus-plugins");
  const options = repositories.filter(
    (r) => r !== dedicated && r.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const option = (repository: (typeof repositories)[number]) => (
    <button
      key={repository.id}
      type="button"
      className="btn sm"
      disabled={disabled}
      onClick={() => decide({ type: "bind", account, repository })}
    >
      <bdi dir="ltr">{repository.name}</bdi>
    </button>
  );
  return (
    <>
      <div className="plugin-line">
        <bdi className="plugin-grow" dir="ltr">
          {account.login}
        </bdi>
        {dedicated ? (
          option(dedicated)
        ) : !more ? (
          <button
            type="button"
            className="btn sm"
            disabled={disabled}
            onClick={() => decide({ type: "create", account })}
          >
            {t("plugins.sync.create")}
          </button>
        ) : null}
      </div>
      {repositories.length > 6 || more ? (
        <input
          type="search"
          className="input"
          aria-label={t("plugins.sync.filter")}
          placeholder={t("plugins.sync.filter")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(6);
          }}
        />
      ) : null}
      {options.slice(0, limit).map(option)}
      {query && !options.length && !more ? <span role="status">{t("library.noMatches")}</span> : null}
      {options.length > limit || more ? (
        <button
          type="button"
          className="btn sm"
          disabled={disabled}
          onClick={() => {
            // Look for the dedicated repository without making the user
            // expand every row of a 100-repository page first.
            if (more && (!dedicated || options.length <= limit)) next();
            setLimit(limit + 6);
          }}
        >
          {t("plugins.moreEntries")}
        </button>
      ) : null}
    </>
  );
}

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
function Changes({ item, children }: { item: PluginSyncItem; children?: ReactNode }) {
  const t = useT();
  const sources = (side: "local" | "remote") =>
    new Map(pluginSyncFiles(item, side).map((file) => [file.path, file.source]));
  const push = item.action === "push";
  const before = sources(push ? "remote" : "local"),
    after = sources(push ? "local" : "remote");
  return (
    <div className="plugin-entry plugin-stack">
      <strong dir="auto">
        {item.local?.title ?? item.remote?.title} · {t(`plugins.sync.${item.action}`)}
      </strong>
      <SourceDependencies from={push ? item.remote : item.local} to={push ? item.local : item.remote} />
      {[...new Set([...before.keys(), ...after.keys()])]
        .sort()
        .map((path) =>
          before.get(path) === after.get(path) ? null : (
            <FileDiff key={path} path={path} before={before.get(path)} after={after.get(path)} />
          ),
        )}
      {children}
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
  const [requestedRepo, setRequestedRepo] = useState<Extract<PluginSyncDecision, { type: "bind" }>>();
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
  const accounts = async (n: number): Promise<void> => {
    const value = await read({ type: "account", page: n });
    if (value.type !== "account") throw Error("invalid_source");
    // GitHub CLI can switch accounts between two page requests. Never treat
    // the tail of a different account's list as its complete set of choices.
    if (n > 1 && account?.account.id !== value.account.id) {
      setAccount(undefined);
      await accounts(1);
      return;
    }
    setAccount((current) =>
      n > 1 && current?.account.id === value.account.id
        ? {
            ...value,
            repositories: [...new Map([...current.repositories, ...value.repositories].map((r) => [r.id, r])).values()],
          }
        : value,
    );
    setPage(n);
  };
  const reset = () => {
    setAccount(undefined);
    setRequestedRepo(undefined);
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
        setReview(undefined);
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
      // Creation can succeed remotely even when its reply is lost. Drop the
      // old picker so the next attempt checks the binding and the repository list.
      if (decision.type === "create") setAccount(undefined);
      if (decision.type === "bind") setRequestedRepo(decision);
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
        {failure ? <SyncProblem failure={failure} /> : null}
      </div>
    );
  const blocked = review?.items.some(
    (item) => item.action === "removed" || item.action === "conflict" || (item.draftId && dirty(item.draftId)),
  );
  const info = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const linkActions = (link: Reply<"status">["links"][number]) =>
    binding && (
      <div className="plugin-line">
        <RepoLink owner={binding.account.login} repo={binding.repository.name} commit={link.commit} />
        <button
          type="button"
          className="btn sm"
          disabled={locked}
          onClick={() => decide({ type: "stop", bindingId: binding.bindingId, draftId: link.draftId })}
        >
          {t("plugins.sync.stop")}
        </button>
      </div>
    );
  return (
    <div className="plugin-stack plugin-entry">
      <div className="plugin-line">
        <strong className="plugin-grow">{t("plugins.sync.open")}</strong>
        <button type="button" className="btn sm" disabled={busy} onClick={reset}>
          {t("common.close")}
        </button>
      </div>
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure ? <SyncProblem failure={failure} /> : null}
      {!binding && failure === "github_repo_empty" && requestedRepo ? (
        <div className="plugin-line">
          <button type="button" className="btn sm ghost" onClick={clearFailure}>
            {t("shell.back")}
          </button>
          <RepoLink owner={requestedRepo.account.login} repo={requestedRepo.repository.name} />
          <button type="button" className="btn sm primary" disabled={locked} onClick={() => decide(requestedRepo)}>
            {t("common.retry")}
          </button>
        </div>
      ) : !binding ? (
        <>
          {account || (!busy && !failure) ? <span>{t("plugins.sync.bindNotice")}</span> : null}
          {account ? (
            <Repositories
              key={account.account.id}
              result={account}
              disabled={locked}
              next={() => void perform(() => accounts(page + 1))}
              decide={decide}
            />
          ) : (
            <button type="button" className="btn sm" disabled={locked} onClick={() => void perform(() => load())}>
              {t(failure?.startsWith("github_") ? "common.retry" : "plugins.sync.bind")}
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
                <Changes key={item.id} item={item}>
                  {item.action === "conflict" && item.remote ? (
                    <div className="plugin-line">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={locked}
                        onClick={() =>
                          compare({ type: "restore", id: item.id, bindingId: binding.bindingId, commit: review.commit })
                        }
                      >
                        {t("plugins.sync.copy")}
                      </button>
                    </div>
                  ) : null}
                </Changes>
              ))}
              {!blocked && review.items.some((item) => item.action === "push") ? (
                <span className="plugin-warning">{t("plugins.sync.audience")}</span>
              ) : null}
              <div className="plugin-line">
                {review.items.some((item) => item.action === "removed") ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={locked}
                    onClick={() => compare({ type: "browse", bindingId: binding.bindingId })}
                  >
                    {t("plugins.sync.browse")}
                  </button>
                ) : null}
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
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    clearFailure();
                    setBrowse(undefined);
                  }}
                >
                  {t("shell.back")}
                </button>
                {browse.commit !== browse.cursor.tip || browse.cursor.page > 1 || failure ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={locked}
                    onClick={() => compare({ type: "browse", bindingId: binding.bindingId })}
                  >
                    {t("plugins.sync.latest")}
                  </button>
                ) : null}
              </div>
              <CommitHistory
                browse={browse}
                disabled={locked}
                visit={(commit, cursor) => compare({ type: "browse", bindingId: binding.bindingId, commit, cursor })}
              />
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
            </>
          ) : (
            <>
              {!drafts.length ? <span>{t("plugins.emptyDrafts")}</span> : null}
              <WizardOptionGroup mode="check" label={t("plugins.drafts")}>
                {drafts.map((d) => {
                  const link = status.links.find((l) => l.draftId === d.draftId);
                  const checked = selected.includes(d.draftId);
                  return (
                    <fieldset className="plugin-line plugin-sync-choice" aria-label={d.title} key={d.draftId}>
                      <div className="plugin-grow">
                        <WizardOptionCard
                          compact
                          mode="check"
                          selected={checked}
                          title={d.title}
                          description={
                            dirty(d.draftId) ? (
                              t("plugins.sync.dirty")
                            ) : link ? (
                              <>
                                <bdi dir="ltr">{link.id}</bdi> · {info.format(link.at)}
                              </>
                            ) : (
                              d.draftId.slice(-6)
                            )
                          }
                          disabled={locked || (!checked && (dirty(d.draftId) || selected.length >= 8))}
                          onSelect={() =>
                            setSelected(checked ? selected.filter((id) => id !== d.draftId) : [...selected, d.draftId])
                          }
                        />
                      </div>
                      {link && linkActions(link)}
                    </fieldset>
                  );
                })}
              </WizardOptionGroup>
              {status.links
                .filter((link) => !drafts.some((d) => d.draftId === link.draftId))
                .map((link) => (
                  <div className="plugin-line" key={link.draftId}>
                    <bdi className="plugin-grow">{link.id}</bdi>
                    {linkActions(link)}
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
function RepoLink({ owner, repo, commit }: { owner: string; repo: string; commit?: string }) {
  const t = useT();
  const name = `${owner}/${repo}`;
  const { platform } = useShell();
  return (
    <button
      type="button"
      className="btn sm"
      title={commit ? t("plugins.sync.viewCommit", { commit }) : name}
      onClick={() => openExternalUrl(`https://github.com/${name}${commit ? `/commit/${commit}` : ""}`, platform)}
    >
      <bdi dir="ltr">{commit ? <code>{commit.slice(0, 12)}</code> : name}</bdi>
      <Icon name="externalLink" cls="xs" />
    </button>
  );
}
