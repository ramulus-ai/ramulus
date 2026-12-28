import {
  type PluginModelAccount,
  type PluginModelReview,
  type PluginModelState,
  type PluginModelUsage,
  pluginReviewContent,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";

type Selection = Extract<PluginModelReview, { kind: "selection" }>;
type Approval = Extract<PluginModelReview, { kind: "review" }> & { excerpt: string; instruction: string };
function rangeText(from: number, to: number, locale: string) {
  const first = from.toLocaleString(locale);
  return from === to ? first : `${first}–${to.toLocaleString(locale)}`;
}
type Props = { delegate: boolean; target: PluginTarget; runId: string; state: PluginModelState; refresh: () => void };

function ReviewUsage({ usage }: { usage?: PluginModelUsage | undefined }) {
  const t = useT(),
    locale = useLocale();
  if (!usage) return null;
  return (
    <span className="plugin-caption num">
      {t("usage.metric.tokens")} ·{" "}
      {t("usage.rowMetaTokens", {
        input: usage.inputTokens?.toLocaleString(locale) ?? "—",
        output: usage.outputTokens.toLocaleString(locale),
      })}
    </span>
  );
}

export function ModelOutcome({
  status,
  usage,
}: {
  status: "completed" | "declined" | "unknown";
  usage?: PluginModelUsage | undefined;
}) {
  const t = useT();
  return (
    <span className={status === "completed" ? "plugin-caption" : "plugin-warning"} role="status">
      {t(
        status === "completed"
          ? "plugins.modelCompleted"
          : status === "declined"
            ? "plugins.modelDeclined"
            : "plugins.modelUnknown",
      )}
      {status === "completed" && usage ? (
        <>
          {" "}
          <ReviewUsage usage={usage} />
        </>
      ) : null}
    </span>
  );
}

export function ModelReview({ delegate, target, runId, state, refresh }: Props) {
  const optIn = delegate ? { delegate: "pi" as const } : {};
  const t = useT(),
    locale = useLocale(),
    overlays = useOverlays();
  const { busy, perform, failure, clearFailure } = usePluginMutation();
  const warning = useRef<HTMLSpanElement>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [account, setAccount] = useState<PluginModelAccount | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(24);
  const [model, setModel] = useState("");
  const [from, setFrom] = useState("1"),
    [to, setTo] = useState("");
  const [instruction, setInstruction] = useState(() => t("plugins.modelPrompt"));
  const [transformId, setTransformId] = useState("");
  const [required, setRequired] = useState(true);
  const [review, setReview] = useState<Approval | null>(null);
  const [expired, setExpired] = useState(false);
  const { workspaceId, api, session } = target;
  const disabled = busy || !target.online || session.aborted;
  const lines = selection?.diff.split("\n") ?? [];
  const start = Number(from),
    end = Number(to);
  const excerpt = lines.slice(start - 1, end).join("\n");
  const content = pluginReviewContent(instruction.trim(), excerpt, delegate);
  const bytes = new TextEncoder().encode(content).byteLength;
  const valid =
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start > 0 &&
    end >= start &&
    end <= lines.length &&
    end - start < 200 &&
    bytes <= 8192 &&
    !!excerpt.trim() &&
    !!instruction.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(instruction.trim().replaceAll("\n", ""));
  useEffect(() => {
    if (failure || expired) warning.current?.scrollIntoView?.({ block: "nearest" });
  }, [failure, expired]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(
      () => {
        setReview(null);
        setExpired(true);
      },
      Math.max(0, Math.min(60000, review.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [review]);
  const load = () =>
    void perform(async () => {
      const next = await api.reviewModel(workspaceId, { kind: "selection", runId, ...optIn }, session);
      if (session.aborted || next.kind !== "selection") return;
      if (delegate !== !!next.reviewer) throw Error("scope_changed");
      setSelection(next);
      setTransformId("");
      setRequired(true);
      setAccount(null);
      setModels([]);
      setModel("");
      setExpired(false);
      const rows = next.diff.split("\n");
      const first = rows.findIndex((line) => line.startsWith("@@"));
      const begin = Math.max(0, first);
      setFrom(String(begin + 1));
      setTo(String(Math.min(begin + 50, rows.length)));
    });
  const select = (c: PluginModelAccount) =>
    void perform(async () => {
      setAccount(null);
      setTransformId("");
      setRequired(true);
      setModel("");
      setModels([]);
      setFilter("");
      setLimit(24);
      const next = await api.reviewModel(
        workspaceId,
        { kind: "models", runId, ...optIn, accountId: c.id, revision: c.revision },
        session,
      );
      if (session.aborted || next.kind !== "models") return;
      setAccount(c);
      setModels(next.models);
      if (next.models.length === 1) setModel(next.models[0] ?? "");
    });
  const preview = () =>
    void perform(async () => {
      if (!selection || !account || !model || !valid) return;
      const approval = await api.reviewModel(
        workspaceId,
        {
          kind: "review",
          ...(transformId ? { transform: { actionId: transformId, required } } : {}),
          ...optIn,
          runId,
          accountId: account.id,
          revision: account.revision,
          model,
          instruction: instruction.trim(),
          from: start,
          to: end,
          version: selection.version,
        },
        session,
      );
      if (session.aborted) return;
      if (
        approval.kind !== "review" ||
        approval.account.id !== account.id ||
        approval.account.revision !== account.revision ||
        approval.account.recipient !== account.recipient ||
        approval.model !== model ||
        approval.from !== start ||
        approval.to !== end ||
        approval.version !== selection.version ||
        approval.reviewer?.revision !== selection.reviewer?.revision ||
        approval.reviewer?.version !== selection.reviewer?.version ||
        (approval.transform?.actionId ?? "") !== transformId ||
        (approval.transform &&
          (approval.transform.required !== required ||
            (approval.transform.status === "skipped" && approval.transform.excerpt !== excerpt))) ||
        approval.content !== pluginReviewContent(instruction.trim(), approval.transform?.excerpt ?? excerpt, delegate)
      )
        throw Error("scope_changed");
      setExpired(false);
      setReview({ ...approval, instruction: instruction.trim(), excerpt: approval.transform?.excerpt ?? excerpt });
    });
  const submit = () =>
    void perform(async () => {
      if (!review) return;
      const approved = await overlays.confirm({
        title: t("common.send"),
        body: [
          ...(review.reviewer ? [t("plugins.piReview"), review.reviewer.version] : []),
          ...(review.transform?.status === "skipped" ? [t("plugins.modelSkipped")] : []),
          review.account.label,
          review.model,
          review.account.recipient,
          t("plugins.modelBudget"),
        ].join(" · "),
        danger: true,
      });
      if (!approved || session.aborted) return;
      if (review.expiresAt <= Date.now()) {
        setReview(null);
        setExpired(true);
        return;
      }
      try {
        await sendPlugin(target, "plugin.model.send", {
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
  if (state.status === "received")
    return (
      <div className="plugin-stack plugin-review">
        <strong>
          <bdi>{state.path}</bdi> · <bdi>{state.model}</bdi> · {rangeText(state.from, state.to, locale)} ·{" "}
          <code>{state.version.slice(0, 12)}</code>
        </strong>
        <pre className="plugin-source" dir="auto">
          {state.answer}
        </pre>
        {state.usage ? <ReviewUsage usage={state.usage} /> : null}
      </div>
    );
  if (state.status === "sending") return <span role="status">{t("plugins.modelSending")}</span>;
  if (state.status !== "available")
    return state.status === "completed" && state.usage ? (
      <ModelOutcome status={state.status} usage={state.usage} />
    ) : (
      <ModelOutcome status={state.status} />
    );
  if (failure === "outcome_unknown")
    return (
      <div className="plugin-line">
        <ModelOutcome status="unknown" />
        <button type="button" className="btn sm" disabled={disabled} onClick={refresh}>
          {t("right.refresh")}
        </button>
      </div>
    );
  const filtered = models.filter((s) => s.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <div className="plugin-stack plugin-review">
      {!selection || !selection.accounts.length ? (
        <div className="plugin-line">
          {selection ? <span className="plugin-grow">{t("plugins.modelMissing")}</span> : null}
          <button type="button" className="btn sm" disabled={disabled} onClick={load}>
            {t(selection ? "right.refresh" : delegate ? "plugins.piReview" : "plugins.modelReview")}
          </button>
        </div>
      ) : review ? (
        <>
          <strong>
            <bdi>{review.account.label}</bdi> · <bdi>{review.model}</bdi>
          </strong>
          <code>{review.account.recipient}</code>
          <span>
            <bdi>{selection.path}</bdi> · {rangeText(review.from, review.to, locale)} ·{" "}
            <code>{review.version.slice(0, 12)}</code>
          </span>
          {review.reviewer ? (
            <strong>
              {t("plugins.piReview")} · {review.reviewer.version} · <code>{review.reviewer.revision.slice(0, 12)}</code>
            </strong>
          ) : null}
          <span className="plugin-caption">{t("plugins.modelInstruction")}</span>
          <span className="plugin-instruction" dir="auto">
            {review.instruction}
          </span>
          {review.transform ? (
            <span role="status" className={review.transform.status === "applied" ? "plugin-caption" : "plugin-warning"}>
              <code>{review.transform.actionId}</code> ·{" "}
              {t(review.transform.status === "applied" ? "plugins.modelTransformed" : "plugins.modelSkipped")}
            </span>
          ) : null}
          <pre className="plugin-source plugin-excerpt" dir="ltr">
            {review.excerpt}
          </pre>
          {review.reviewer ? (
            <Disclosure summary={t("plugins.fullMessages")} variant="section" className="plugin-messages">
              <div className="plugin-stack">
                <pre className="plugin-source" dir="ltr">
                  {review.reviewer.role}
                </pre>
                <pre className="plugin-source" dir="auto">
                  {review.content}
                </pre>
              </div>
            </Disclosure>
          ) : null}
          <span className="plugin-caption">{t("plugins.modelBudget")}</span>
          <div className="plugin-line">
            <button className="btn sm" type="button" disabled={disabled} onClick={() => setReview(null)}>
              {t("wizard.back")}
            </button>
            <button className="btn primary sm" type="button" disabled={disabled} onClick={submit}>
              {t("common.send")}
            </button>
          </div>
        </>
      ) : (
        <>
          {selection.reviewer ? (
            <strong>
              {t("plugins.piReview")} · {selection.reviewer.version}
            </strong>
          ) : null}
          {!account ? <span className="plugin-caption">{t("plugins.modelAccount")}</span> : null}
          <WizardOptionGroup layout="grid" label="Magpie">
            {selection.accounts.map((c) => (
              <WizardOptionCard
                compact
                key={c.id}
                title={<bdi>{c.label}</bdi>}
                selected={account?.id === c.id}
                disabled={disabled}
                onSelect={() => select(c)}
              />
            ))}
          </WizardOptionGroup>
          {account ? (
            <>
              <code>{account.recipient}</code>
              {models.length > 6 ? (
                <input
                  className="input"
                  aria-label={t("model.search")}
                  placeholder={t("model.search")}
                  value={filter}
                  disabled={disabled}
                  onChange={(e) => {
                    setFilter(e.target.value);
                    setLimit(24);
                    setModel("");
                  }}
                />
              ) : null}
              {filtered.length ? (
                <div className="plugin-staged">
                  <WizardOptionGroup layout="grid" label={t("model.label")}>
                    {filtered.slice(0, limit).map((id) => (
                      <WizardOptionCard
                        compact
                        key={id}
                        title={<bdi>{id}</bdi>}
                        selected={model === id}
                        disabled={disabled}
                        onSelect={() => setModel(id)}
                      />
                    ))}
                  </WizardOptionGroup>
                  {filtered.length > limit ? (
                    <button type="button" className="btn sm" onClick={() => setLimit((n) => n + 24)}>
                      {t("tree.showMore")}
                    </button>
                  ) : null}
                </div>
              ) : (
                <span role="status">{t(models.length ? "model.noMatch" : "model.empty")}</span>
              )}
              {model ? (
                <>
                  <bdi>{selection.path}</bdi>
                  <pre className="plugin-source" dir="ltr">
                    {lines.map((line, i) => `${(i + 1).toLocaleString(locale)}  ${line}`).join("\n")}
                  </pre>
                  <div className="plugin-line">
                    {(
                      [
                        ["plugins.modelFrom", from, setFrom],
                        ["plugins.modelTo", to, setTo],
                      ] as const
                    ).map(([key, text, set]) => (
                      <label key={key} className="plugin-grow plugin-stack">
                        {t(key)}
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={5}
                          className="input"
                          value={text}
                          disabled={disabled}
                          onChange={(e) => {
                            if (/^\d*$/.test(e.target.value)) set(e.target.value);
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <label className="plugin-stack">
                    {t("plugins.modelInstruction")}
                    <textarea
                      className="input"
                      rows={3}
                      value={instruction}
                      disabled={disabled}
                      maxLength={512}
                      onChange={(e) => setInstruction(e.target.value)}
                    />
                  </label>
                  {selection.transforms?.length ? (
                    <>
                      <div className="plugin-line">
                        <span>{t("plugins.modelTransform")}</span>
                        {selection.transforms.map((id) => (
                          <button
                            className={transformId === id ? "btn sm primary" : "btn sm"}
                            type="button"
                            key={id}
                            disabled={disabled}
                            aria-label={`${t("plugins.modelTransform")} · ${id}`}
                            aria-pressed={id === transformId}
                            onClick={() => {
                              clearFailure();
                              setTransformId(id === transformId ? "" : id);
                              setRequired(true);
                            }}
                          >
                            <bdi>{id}</bdi>
                          </button>
                        ))}
                      </div>
                      {transformId ? (
                        <WizardToggleList>
                          <WizardToggleRow
                            title={t("plugins.modelRequireTransform")}
                            checked={required}
                            onChange={(next) => {
                              clearFailure();
                              setRequired(next);
                            }}
                            disabled={disabled}
                          />
                        </WizardToggleList>
                      ) : null}
                    </>
                  ) : null}
                  <span className={valid ? "plugin-caption" : "plugin-warning"}>{t("plugins.modelLimits")}</span>
                  <button type="button" className="btn sm primary" disabled={disabled || !valid} onClick={preview}>
                    {t("plugins.checkMessage")}
                  </button>
                </>
              ) : null}
            </>
          ) : null}
        </>
      )}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure || expired ? (
        <span ref={warning} className="plugin-warning" role="status">
          {t(
            expired && !failure
              ? "plugins.reviewExpired"
              : failure === "incompatible_contract" && transformId && required
                ? "plugins.modelProcessingFailed"
                : "plugins.modelChanged",
          )}
        </span>
      ) : null}
    </div>
  );
}
