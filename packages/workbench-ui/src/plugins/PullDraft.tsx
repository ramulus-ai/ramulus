import { PluginPullRequest, type PluginPullReview, type PluginPullTarget, type PluginRun } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";

// Only the operator's trusted panel can choose a Vault account and inspect
// remote branches. A guest cannot request credentials, trigger reads or submit.
export function PullDraft({ run, target, refresh }: { run: PluginRun; target: PluginTarget; refresh: () => void }) {
  const t = useT();
  const overlays = useOverlays();
  const { busy, failure, perform } = usePluginMutation();
  const { workspaceId } = target;
  const { runId, pull } = run;
  const result = run.result as { title?: unknown; body?: unknown } | undefined;
  const [title, setTitle] = useState(() => (typeof result?.title === "string" ? result.title.slice(0, 150) : ""));
  const [body, setBody] = useState(() => (typeof result?.body === "string" ? result.body.slice(0, 8192) : ""));
  const [base, setBase] = useState("main");
  const [destination, setDestination] = useState<PluginPullTarget | null>(null);
  const [chosen, setChosen] = useState<string>("");
  const [review, setReview] = useState<PluginPullReview | null>(null);
  const [expired, setExpired] = useState(false);
  const account = destination?.accounts.find((a) => a.id === chosen);
  const unknown = pull?.status === "unknown" || review?.status === "unknown";
  const query = PluginPullRequest.safeParse({
    runId,
    title: title.trim(),
    body: body.trim(),
    base,
    head: destination?.head,
    repo: destination?.repo,
    headSha: destination?.headSha,
    accountId: account?.id,
    revision: account?.revision,
  });
  const lookup = PluginPullRequest.safeParse({
    runId,
    base,
    head: destination?.head,
    repo: destination?.repo,
    headSha: destination?.headSha,
    accountId: account?.id,
    revision: account?.revision,
    lookupOnly: true,
    title: "",
    body: "",
  });
  useEffect(() => {
    if (review?.status !== "review") return;
    const timer = setTimeout(
      () => {
        setReview(null);
        setExpired(true);
      },
      Math.max(0, Math.min(300000, review.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [review]);
  const disabled = busy || target.session.aborted || !target.online;
  if (pull?.status === "submitting")
    return (
      <div className="plugin-line" role="status">
        <span className="spin" />
        {t("wt.pr.creating")}
      </div>
    );
  if (pull?.status === "confirmed" && review?.status !== "existing")
    return (
      <strong role="status">
        {t("wt.pr.created")} · #{pull.number}
      </strong>
    );
  const url = pull?.status === "created" ? pull.url : review?.status === "existing" ? review.url : null;
  if (url)
    return (
      <div className="plugin-stack">
        <strong role="status">{t("wt.pr.created")}</strong>
        <a href={url} className="plugin-caption" target="_blank" rel="noreferrer noopener">
          {url}
        </a>
      </div>
    );
  const load = () =>
    void perform(async () => {
      const next = await target.api.pullTarget(workspaceId, runId, target.session);
      if (target.session.aborted) return;
      setDestination(next);
      setReview(null);
      setExpired(false);
      setChosen(next.accounts.length === 1 ? (next.accounts[0]?.id ?? "") : "");
    });
  const compare = (lookupOnly = false) =>
    void perform(async () => {
      const request = lookupOnly ? lookup : query;
      if (!request.success) return;
      const response = await target.api.reviewPull(workspaceId, request.data, target.session);
      if (!target.session.aborted) {
        setReview(response);
        setExpired(false);
      }
    });
  const confirm = () =>
    void perform(async () => {
      if (review?.status !== "review") return;
      const approved = await overlays.confirm({
        title: t("wt.pr.draft"),
        body: [
          `GitHub · @${review.login}`,
          review.repo,
          `${review.head} → ${review.base}`,
          t(`plugins.pull.${review.visibility}`),
          review.requestDigest.slice(0, 12),
        ].join(" · "),
        danger: true,
      });
      if (!approved || target.session.aborted) return;
      if (review.expiresAt <= Date.now()) {
        setExpired(true);
        setReview(null);
        return;
      }
      try {
        await sendPlugin(target, "plugin.pull.create", {
          workspaceId,
          runId,
          handle: review.handle,
          requestDigest: review.requestDigest,
        });
      } finally {
        setReview(null);
        refresh();
      }
    });

  return (
    <div className="plugin-stack plugin-review">
      {review?.status === "absent" ? (
        <span role="status" className="plugin-caption">
          {t("plugins.pullAbsent")}
        </span>
      ) : null}
      {unknown ? (
        <strong role="status" className="plugin-warning">
          {t("plugins.pullUnknown")}
        </strong>
      ) : null}
      {pull?.status === "declined" || expired ? (
        <span role="status" className="plugin-warning">
          {t("plugins.pullChanged")}
        </span>
      ) : null}
      {!destination || destination.accounts.length === 0 ? (
        <>
          {destination ? (
            <span role="status" className="plugin-caption">
              {t("plugins.pullAccountMissing")}
            </span>
          ) : null}
          <button className="btn sm" disabled={disabled} type="button" onClick={load}>
            {t(destination ? "right.refresh" : "plugins.pullDraft")}
          </button>
        </>
      ) : review?.status === "review" ? (
        <>
          <strong>
            GitHub · @{review.login} · {t(`plugins.pull.${review.visibility}`)}
          </strong>
          <bdi>{review.repo}</bdi>
          <div className="plugin-line">
            <bdi>{review.head}</bdi>
            <code title={review.headSha}>{review.headSha.slice(0, 12)}</code> → <bdi>{review.base}</bdi>
            <code title={review.baseSha}>{review.baseSha.slice(0, 12)}</code>
          </div>
          <strong>
            <bdi>{review.title}</bdi>
          </strong>
          <pre className="plugin-source" dir="auto">
            {review.body}
          </pre>
          <span className="plugin-caption">{t("changes.commitsCount", { n: review.commits.length })}</span>
          <pre className="plugin-source" dir="ltr">
            {review.commits.join("\n")}
          </pre>
          <pre className="plugin-source plugin-pr-diff" dir="ltr">
            {review.diff.split("\n", 2001).length > 2000
              ? review.diff
              : Array.from(review.diff.matchAll(/^[^\n]*\n|^[^\n]+$/gm), ({ 0: line, index }) => (
                  <span
                    key={index}
                    className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}
                  >
                    {line}
                  </span>
                ))}
          </pre>
          <span className="plugin-caption">{t("plugins.pullSeparate")}</span>
          <div className="plugin-line">
            <button className="btn sm" type="button" disabled={disabled} onClick={() => setReview(null)}>
              {t("wizard.back")}
            </button>
            <button type="button" className="btn sm primary" disabled={disabled} onClick={confirm}>
              {t("wt.pr.draft")}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="plugin-line">
            <strong className="plugin-grow">
              <bdi>{destination.repo}</bdi>
            </strong>
            <button className="btn xs" type="button" onClick={load} disabled={disabled}>
              {t("right.refresh")}
            </button>
          </div>
          <div className="plugin-line">
            <bdi>{destination.head}</bdi>
            <code title={destination.headSha}>{destination.headSha.slice(0, 12)}</code>
          </div>
          <WizardOptionGroup layout="grid" label="GitHub">
            {destination.accounts.map((c) => (
              <WizardOptionCard
                key={c.id}
                compact
                title={<bdi>{c.label}</bdi>}
                selected={c.id === chosen}
                disabled={disabled}
                onSelect={() => setChosen(c.id)}
              />
            ))}
          </WizardOptionGroup>
          <label className="plugin-line">
            {t("wt.pr.baseBranch")}
            <input
              type="text"
              className="input plugin-grow"
              disabled={disabled}
              value={base}
              maxLength={180}
              onChange={(e) => setBase(e.target.value)}
            />
          </label>
          {!unknown ? (
            <>
              <label className="plugin-stack">
                {t("wt.pr.prTitle")}
                <input
                  className="input"
                  disabled={disabled}
                  maxLength={150}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label className="plugin-stack">
                {t("wt.pr.prBody")}
                <textarea
                  className="input"
                  disabled={disabled}
                  rows={4}
                  maxLength={8192}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </label>
            </>
          ) : null}
          {unknown ? null : <span className="plugin-caption">{t("plugins.pullCompareHint")}</span>}
          <div className="plugin-line">
            {!unknown ? (
              <button
                type="button"
                className="btn sm primary"
                disabled={disabled || !query.success || base === destination.head}
                onClick={() => compare()}
              >
                {t("plugins.pullCompare")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={disabled || !lookup.success || base === destination.head}
              onClick={() => compare(true)}
            >
              {t("plugins.pullCheck")}
            </button>
          </div>
        </>
      )}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure ? (
        <span className="plugin-warning" role="status">
          {t("plugins.pullUnavailable")}
        </span>
      ) : null}
    </div>
  );
}
