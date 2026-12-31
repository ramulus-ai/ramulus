import {
  type PluginModelAccount,
  type PluginModelReview,
  type PluginModelState,
  type PluginModelUsage,
  pluginReviewContent,
} from "@ramulus/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";

type Selection = Extract<PluginModelReview, { kind: "selection" }>;
type Hook = Extract<PluginModelReview, { kind: "hook" }>;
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

type CompletedReview = Extract<PluginModelState, { status: "completed" }>;

function EventOutcome({ eventHook }: Pick<CompletedReview, "eventHook">) {
  const t = useT();
  if (!eventHook) return null;
  return (
    <span
      className={eventHook === "unknown" || eventHook === "skipped" ? "plugin-warning" : "plugin-caption"}
      role="status"
    >
      {t(
        eventHook === "delivered"
          ? "plugins.modelEventsSent"
          : eventHook === "unknown"
            ? "plugins.modelCallbackUnknown"
            : eventHook === "unavailable"
              ? "plugins.modelEventsUnavailable"
              : "plugins.modelEventsSkipped",
      )}
    </span>
  );
}

function UsageOutcome({ usageHook }: Pick<CompletedReview, "usageHook">) {
  const t = useT();
  if (!usageHook) return null;
  return (
    <span className={usageHook === "unknown" ? "plugin-warning" : "plugin-caption"} role="status">
      {t(
        usageHook === "delivered"
          ? "plugins.modelCountsSent"
          : usageHook === "pending"
            ? "plugins.modelCountsPending"
            : usageHook === "unknown"
              ? "plugins.modelCallbackUnknown"
              : "plugins.modelCountsSkipped",
      )}
    </span>
  );
}

export function ModelOutcome({
  status,
  usage,
  eventHook,
  responseHook,
  usageHook,
}: Pick<CompletedReview, "usage" | "eventHook" | "responseHook" | "usageHook"> & {
  status: "completed" | "declined" | "unknown";
}) {
  const t = useT();
  if (status === "completed")
    return (
      <div className="plugin-stack plugin-review">
        <span className="plugin-caption" role="status">
          {t("plugins.modelCompleted")}
        </span>
        <EventOutcome eventHook={eventHook} />
        {responseHook ? (
          <span className={responseHook === "applied" ? "plugin-caption" : "plugin-warning"}>
            {t(
              responseHook === "applied"
                ? "plugins.modelReplyProcessed"
                : responseHook === "unknown"
                  ? "plugins.modelCallbackUnknown"
                  : "plugins.modelReplySkipped",
            )}
          </span>
        ) : null}
        <ReviewUsage usage={usage} />
        <UsageOutcome usageHook={usageHook} />
      </div>
    );
  return (
    <span className="plugin-warning" role="status">
      {t(status === "declined" ? "plugins.modelDeclined" : "plugins.modelUnknown")}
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
  const approvalPanel = useRef<HTMLDivElement>(null);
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
  const [eventId, setEventId] = useState("");
  const [responseId, setResponseId] = useState("");
  const [usageId, setUsageId] = useState("");
  const resetCallbacks = () => {
    setEventId("");
    setResponseId("");
    setUsageId("");
  };
  const [required, setRequired] = useState(true);
  const [hook, setHook] = useState<Hook | null>(null);
  const [processing, setProcessing] = useState(false);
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
  useLayoutEffect(() => {
    if (!review && !hook) return;
    const panel = approvalPanel.current;
    if (!panel) return;
    // A shorter step can reset the sheet's scroll position. Fit both the
    // disclosure and the decision, starting at the top for long messages.
    const body = panel.closest(".dlg-b");
    const revealDecision = () => {
      const block = body && panel.offsetHeight + 24 > body.clientHeight ? "start" : "nearest";
      panel.scrollIntoView?.({ block, behavior: "instant" });
    };
    revealDecision();
    if (!body || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealDecision);
    observer.observe(body);
    return () => observer.disconnect();
  }, [review, hook]);
  useEffect(() => {
    const pending = review ?? hook;
    if (!pending) return;
    const timer = setTimeout(
      () => {
        setReview(null);
        setHook(null);
        setExpired(true);
      },
      Math.max(0, Math.min(60000, pending.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [review, hook]);
  const load = () =>
    void perform(async () => {
      setSelection(null);
      setAccount(null);
      setHook(null);
      setReview(null);
      setProcessing(false);
      setExpired(false);
      const next = await api.reviewModel(workspaceId, { kind: "selection", runId, ...optIn }, session);
      if (session.aborted || next.kind !== "selection") return;
      if (delegate !== !!next.reviewer) throw Error("scope_changed");
      setSelection(next);
      resetCallbacks();
      setTransformId("");
      setRequired(true);
      setModels([]);
      setModel("");
      const rows = next.diff.split("\n");
      const first = rows.findIndex((line) => line.startsWith("@@"));
      const begin = Math.max(0, first);
      setFrom(String(begin + 1));
      setTo(String(Math.min(begin + 50, rows.length)));
    });
  const select = (c: PluginModelAccount) =>
    void perform(async () => {
      resetCallbacks();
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
      const trusted = selection.hooks?.includes(transformId);
      let hookRunId: string | undefined;
      if (hook) {
        if (!trusted || hook.expiresAt <= Date.now()) {
          setHook(null);
          setExpired(true);
          return;
        }
        setProcessing(true);
        try {
          const result = await sendPlugin(target, "plugin.model.process", {
            workspaceId,
            runId,
            handle: hook.handle,
            requestDigest: hook.requestDigest,
          });
          if (!result.runId) throw Error("outcome_unknown");
          hookRunId = result.runId;
        } catch (error) {
          setHook(null);
          throw error;
        }
      } else setProcessing(false);
      const approval = await api
        .reviewModel(
          workspaceId,
          {
            kind: "review",
            ...(eventId || responseId || usageId
              ? {
                  callbacks: {
                    ...(eventId ? { onEvent: eventId } : {}),
                    ...(responseId ? { onResponse: responseId } : {}),
                    ...(usageId ? { onUsage: usageId } : {}),
                  },
                }
              : {}),
            ...(transformId
              ? { transform: { actionId: transformId, required, ...(hookRunId ? { hookRunId } : {}) } }
              : {}),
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
        )
        .finally(() => {
          if (hook) setHook(null);
        });
      if (session.aborted) return;
      if (trusted && !hook) {
        if (
          approval.kind !== "hook" ||
          approval.runId !== runId ||
          approval.delegate !== optIn.delegate ||
          approval.version !== selection.version ||
          approval.from !== start ||
          approval.to !== end ||
          approval.excerpt !== excerpt ||
          approval.actionId !== transformId ||
          approval.required !== required
        )
          throw Error("scope_changed");
        setExpired(false);
        setHook(approval);
        return;
      }
      if (
        approval.kind !== "review" ||
        approval.transform?.hook?.runId !== hookRunId ||
        approval.transform?.hook?.binding !== hook?.binding ||
        approval.account.id !== account.id ||
        approval.account.revision !== account.revision ||
        approval.account.recipient !== account.recipient ||
        approval.model !== model ||
        approval.from !== start ||
        approval.to !== end ||
        approval.version !== selection.version ||
        approval.reviewer?.revision !== selection.reviewer?.revision ||
        approval.reviewer?.version !== selection.reviewer?.version ||
        (approval.callbacks?.onEvent ?? "") !== eventId ||
        (approval.callbacks?.onResponse ?? "") !== responseId ||
        (approval.callbacks?.onUsage ?? "") !== usageId ||
        (hook && approval.callbacks && approval.callbacks.binding !== hook.binding) ||
        (approval.transform?.actionId ?? "") !== transformId ||
        (approval.transform &&
          (approval.transform.required !== required ||
            (approval.transform.status === "skipped" && approval.transform.excerpt !== excerpt))) ||
        approval.content !== pluginReviewContent(instruction.trim(), approval.transform?.excerpt ?? excerpt, delegate)
      )
        throw Error("scope_changed");
      setExpired(false);
      setProcessing(false);
      setReview({ ...approval, instruction: instruction.trim(), excerpt: approval.transform?.excerpt ?? excerpt });
    });
  const chooseInput = (id: string) => {
    setTransformId(id);
    setRequired(true);
  };
  const toolChoices = (label: string, ids: string[] | undefined, selected: string, choose: (id: string) => void) =>
    ids?.length ? (
      <div className="plugin-line">
        <span>{label}</span>
        {ids.map((id) => (
          <button
            type="button"
            key={id}
            className={id === selected ? "btn sm primary" : "btn sm"}
            aria-label={`${label} · ${id}`}
            aria-pressed={id === selected}
            disabled={disabled}
            onClick={() => {
              clearFailure();
              choose(id === selected ? "" : id);
            }}
          >
            <bdi>{id}</bdi>
          </button>
        ))}
      </div>
    ) : null;
  const callbacks = review?.callbacks;
  const disclosures = [
    ...(callbacks?.onEvent ? [t("plugins.modelProgressTo", { tool: callbacks.onEvent })] : []),
    ...(callbacks?.onResponse ? [t("plugins.modelReplyTo", { tool: callbacks.onResponse })] : []),
    ...(callbacks?.onUsage ? [t("plugins.modelCountsTo", { tool: callbacks.onUsage })] : []),
  ];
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
          ...disclosures,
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
        <EventOutcome eventHook={state.eventHook} />
        {state.responseHook ? (
          <span role="status" className={state.responseHook === "applied" ? "plugin-caption" : "plugin-warning"}>
            {t(state.responseHook === "applied" ? "plugins.modelReplyProcessed" : "plugins.modelReplyOriginal")}
            {state.responseHook === "unknown" ? ` ${t("plugins.modelCallbackUnknown")}` : null}
          </span>
        ) : null}
        <pre className="plugin-source" dir="auto">
          {state.answer}
        </pre>
        {state.originalAnswer ? (
          <Disclosure summary={t("plugins.modelOriginal")} variant="section" className="plugin-messages">
            <pre className="plugin-source" dir="auto">
              {state.originalAnswer}
            </pre>
          </Disclosure>
        ) : null}
        {state.usage ? <ReviewUsage usage={state.usage} /> : null}
        <UsageOutcome usageHook={state.usageHook} />
      </div>
    );
  if (state.status === "sending") return <span role="status">{t("plugins.modelSending")}</span>;
  if (state.status !== "available")
    return state.status === "completed" ? <ModelOutcome {...state} /> : <ModelOutcome status={state.status} />;
  if (failure === "outcome_unknown")
    return (
      <div className="plugin-line">
        {processing ? (
          <span className="plugin-warning" role="status">
            {t("plugins.modelHookUnknown")}
          </span>
        ) : (
          <ModelOutcome status="unknown" />
        )}
        <button
          type="button"
          className="btn sm"
          disabled={disabled}
          onClick={
            processing
              ? () => {
                  clearFailure();
                  setProcessing(false);
                  setSelection(null);
                }
              : refresh
          }
        >
          {t(processing ? "wizard.back" : "right.refresh")}
        </button>
      </div>
    );
  const filtered = models.filter((s) => s.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <div className="plugin-stack plugin-review" ref={approvalPanel}>
      {!selection || !selection.accounts.length || failure === "scope_changed" ? (
        <div className="plugin-line">
          {selection && !selection.accounts.length ? (
            <span className="plugin-grow">{t("plugins.modelMissing")}</span>
          ) : null}
          <button type="button" className="btn sm" disabled={disabled} onClick={load}>
            {t(selection ? "right.refresh" : delegate ? "plugins.piReview" : "plugins.modelReview")}
          </button>
        </div>
      ) : hook ? (
        <>
          <strong>
            {t("plugins.modelHook")} · <bdi>{hook.actionId}</bdi>
          </strong>
          <span>
            <bdi>{selection.path}</bdi> · {rangeText(hook.from, hook.to, locale)} ·{" "}
            <code>{hook.version.slice(0, 12)}</code>
          </span>
          <pre className="plugin-source plugin-excerpt" dir="ltr">
            {hook.excerpt}
          </pre>
          <span className="plugin-warning">{t("plugins.systemRisk", { principal: hook.principal })}</span>
          <span className="plugin-caption">{t("plugins.modelHookReview")}</span>
          <div className="plugin-line">
            <button className="btn sm" type="button" disabled={disabled} onClick={() => setHook(null)}>
              {t("wizard.back")}
            </button>
            <button className="btn primary sm" type="button" disabled={disabled} onClick={preview}>
              {t("plugins.modelHookRun")}
            </button>
          </div>
        </>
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
          {callbacks ? (
            <div className="plugin-stack">
              {disclosures.map((text) => (
                <strong key={text}>{text}</strong>
              ))}
              <span className="plugin-warning">{t("plugins.systemRisk", { principal: callbacks.principal })}</span>
            </div>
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
          <WizardOptionGroup layout="grid" label={t("accounts.title")}>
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
                    resetCallbacks();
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
                        onSelect={() => {
                          if (id !== model) resetCallbacks();
                          setModel(id);
                        }}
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
                  {toolChoices(t("plugins.modelTransform"), selection.transforms, transformId, chooseInput)}
                  {toolChoices(t("plugins.modelHook"), selection.hooks, transformId, chooseInput)}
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
                  {toolChoices(t("plugins.modelShareProgress"), selection.eventHooks, eventId, setEventId)}
                  {toolChoices(t("plugins.modelProcessReply"), selection.responseHooks, responseId, setResponseId)}
                  {toolChoices(t("plugins.modelShareCounts"), selection.usageHooks, usageId, setUsageId)}
                  <span className={valid ? "plugin-caption" : "plugin-warning"}>{t("plugins.modelLimits")}</span>
                  <button type="button" className="btn sm primary" disabled={disabled || !valid} onClick={preview}>
                    {t(selection.hooks?.includes(transformId) ? "plugins.modelHookCheck" : "plugins.checkMessage")}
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
                ? processing
                  ? "plugins.modelHookFailed"
                  : "plugins.modelProcessingFailed"
                : "plugins.modelChanged",
          )}
        </span>
      ) : null}
    </div>
  );
}
