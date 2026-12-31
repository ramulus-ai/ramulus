import { HostRequestError } from "@ramulus/client";
import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { copyClientText } from "../platform-io.ts";
import type { PluginTarget } from "./connection.ts";
import { sampleLifetime, textSample } from "./sample-snapshot.ts";

interface Props {
  target: PluginTarget;
  draftId: string;
  revision: number;
  digest: string;
  actionId: string;
  maxBytes: number;
  sample: string;
  result?: string;
  /** Installed trials carry a generation and never refer to a draft revision. */
  installed?: {
    safetyRevision: number;
    input?: [string | undefined, (next: string) => void] | undefined;
    resume?: (() => void) | undefined;
    onSuccess?: () => void;
    replace?: ((result: string) => boolean) | undefined;
  };

  offline: boolean;
}

// Only a failed calculation leaves the old result readable. An unknown response,
// a lost connection or a change in authority must retire it.
const trialFailures = new Set([
  "interrupted",
  "runner_timeout",
  "quota_exceeded",
  "incompatible_contract",
  "health_failed",
]);

/** The initial sample belongs to the synthetic build. User edits stay in this
 * card. They never replace the Agent's sample or enter a persisted projection. */
export function TextTrial(props: Props) {
  const { target, draftId, actionId, installed } = props;
  const { session } = target;
  const revoked = useSyncExternalStore(
    useCallback(
      (notify) => {
        session.addEventListener("abort", notify, { once: true });
        return () => session.removeEventListener("abort", notify);
      },
      [session],
    ),
    () => session.aborted,
    () => true,
  );
  // Draft edits follow revisions, never another Host, grant or installation.
  const [owner, bind] = useState({ session, serial: 0 });
  if (session !== owner.session) bind({ session, serial: owner.serial + 1 });
  if (revoked || !target.operator) return null;
  const key = JSON.stringify([
    target.id,
    target.workspaceId,
    owner.serial,
    draftId,
    actionId,
    installed && [installed.safetyRevision, props.revision, props.digest],
  ]);
  return <Trial key={key} {...props} />;
}

function Trial({ target, draftId, revision, digest, actionId, maxBytes, sample, result, offline, installed }: Props) {
  const { workspaceId, api, session } = target;
  const t = useT();
  const locale = useLocale();
  const localInput = useState<string>();
  const [edited, edit] = installed?.input ?? localInput;
  const [composing, compose] = useState(false);
  const [retry, refresh] = useState(0);
  const [copied, copy] = useState<{ key: string; ok: boolean }>();
  const [reply, receive] = useState<{ key: string; input: string; result: string; revision: number; seen: number }>();
  const [failedKey, fail] = useState<string>();
  const queue = useRef(Promise.resolve());
  const input = edited ?? sample;
  const key = JSON.stringify([revision, digest, actionId, input, retry]);
  const initial = !installed && input === sample;
  const [consent, allow] = useState<{ session: AbortSignal; digest: string; name: string }>();
  const [stale, markStale] = useState(false);
  const remote = target.remoteName;
  const needsConsent =
    !!remote && !initial && (consent?.session !== session || consent.digest !== digest || consent.name !== remote);
  const safetyRevision = installed?.safetyRevision;
  const onSuccess = useEffectEvent(() => installed?.onSuccess?.());
  const waiting = !!installed && sample === "" && edited === undefined;
  const over = input.length > maxBytes || new TextEncoder().encode(input).byteLength > maxBytes;
  const current = reply?.key === key ? reply : undefined;
  const value = initial ? result : current?.result;
  const disabled = offline || target.online === false || session.aborted;
  const failed = !initial && failedKey === key;
  const needsResult = !needsConsent && !waiting && !disabled && !over && !initial && !composing && !current;
  const calculate = needsResult && !failed && !installed?.resume;
  // Trial is keyed by the authorization, workspace, draft and action. This is
  // display-only and never feeds Copy, Replace or the offline sample cache.
  const previous = !installed && needsResult && reply?.input === input && reply.revision < revision ? reply : undefined;
  useEffect(() => {
    if (reply && !current && !previous) receive(undefined);
  }, [reply, current, previous]);
  const change = (next: string) => {
    if (next !== input) {
      receive(undefined);
      fail(undefined);
      copy(undefined);
    }
    edit(next);
  };
  const example = !installed && edited === undefined && !composing && !over ? textSample(sample, result) : undefined;
  const [last, remember] = useState<{
    example: NonNullable<typeof example>;
    revision: number;
    digest: string;
    seen: number;
  }>();
  const observed =
    example && last?.example === example && last.revision === revision && last.digest === digest ? last : undefined;
  useEffect(() => {
    if (!observed) remember(!disabled && example ? { example, revision, digest, seen: Date.now() } : undefined);
  }, [disabled, example, revision, digest, observed]);
  useEffect(() => {
    if (!disabled) return;
    receive(undefined);
    fail(undefined);
    copy(undefined);
    allow(undefined);
    compose(false);
    if (!observed) return;
    const timeout = setTimeout(
      () => remember((current) => (current === observed ? undefined : current)),
      Math.max(0, observed.seen + sampleLifetime - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [disabled, observed]);
  useEffect(() => {
    if (!calculate) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([session, controller.signal]);
    // A superseded calculation may still be shutting down. Serialize even
    // when the transport takes time to acknowledge cancellation.
    const timer = setTimeout(() => {
      queue.current = queue.current.then(async () => {
        if (signal.aborted) return;
        try {
          const request =
            safetyRevision === undefined
              ? { draftId, revision, digest, actionId, input }
              : { installationId: draftId, generation: revision, digest, actionId, input, safetyRevision };
          const next = await api.textTrial(workspaceId, request, signal);
          if (next.revision !== revision || next.digest !== digest || next.actionId !== actionId)
            throw Error("scope_changed");
          if (signal.aborted) return;
          receive({ key, input, revision, result: next.result, seen: Date.now() });
          onSuccess();
          fail(undefined);
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof HostRequestError && error.status === 400 && trialFailures.has(error.code)))
            receive(undefined);
          fail(key);
        }
      });
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, workspaceId, session, draftId, revision, digest, actionId, input, key, calculate, safetyRevision]);
  const snapshot = disabled ? observed : undefined;
  if (disabled && (!snapshot || Date.now() < snapshot.seen || Date.now() - snapshot.seen >= sampleLifetime))
    return <span role="status">{t("host.disconnected")}</span>;
  return (
    <div className="plugin-stack plugin-text-trial">
      <label className="plugin-stack">
        <span>{t("composer.ctx.input")}</span>
        <textarea
          className="input"
          dir="auto"
          rows={5}
          spellCheck={false}
          autoComplete="off"
          value={snapshot?.example.input ?? input}
          readOnly={disabled}
          onChange={(e) => change(e.currentTarget.value)}
          onCompositionStart={() => compose(true)}
          onCompositionEnd={(e) => {
            change(e.currentTarget.value);
            compose(false);
          }}
        />
      </label>
      <div className="plugin-line">
        <span className="plugin-grow">{t("composer.ctx.output")}</span>
        {snapshot ? (
          <time className="plugin-caption" dateTime={new Date(snapshot.seen).toISOString()}>
            {t("plugins.sampleSeen", {
              time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(snapshot.seen),
            })}
          </time>
        ) : null}
        {!disabled &&
        !over &&
        !stale &&
        !needsConsent &&
        installed?.replace &&
        value !== undefined &&
        value !== sample ? (
          <button
            type="button"
            className="btn xs primary"
            onClick={() => {
              if (!installed.replace?.(value)) markStale(true);
            }}
          >
            {t("editor.replace")}
          </button>
        ) : null}
        {!disabled && !over && !needsConsent && value !== undefined ? (
          <button type="button" className="btn xs" onClick={async () => copy({ key, ok: await copyClientText(value) })}>
            {t(copied?.key === key && copied.ok ? "msg.copied" : "common.copy")}
          </button>
        ) : null}
        {!disabled && failed ? (
          <button type="button" className="btn xs" onClick={() => refresh((n) => n + 1)}>
            {t("common.retry")}
          </button>
        ) : null}
      </div>
      <div aria-live="polite" aria-busy={calculate}>
        {snapshot ? (
          <pre dir="auto">{snapshot.example.result}</pre>
        ) : over ? (
          t("plugins.textTooLong", { max: maxBytes })
        ) : waiting ? null : needsConsent && remote ? (
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              allow({ session, digest, name: remote });
              installed?.resume?.();
            }}
          >
            {t("plugins.shareText", { host: remote })}
          </button>
        ) : installed?.resume ? (
          <button type="button" className="btn sm primary" onClick={installed.resume}>
            {t("plugins.resumeTrial")}
          </button>
        ) : failed ? (
          t("plugins.trialFailed")
        ) : value === undefined ? (
          <span className="plugin-caption">{t("common.loading")}</span>
        ) : value === "" ? (
          <span className="plugin-caption">{t("plugins.emptyText")}</span>
        ) : (
          <pre dir="auto">{value}</pre>
        )}
        {previous ? (
          <div className="plugin-stack plugin-trial-previous">
            <time className="plugin-caption" dateTime={new Date(previous.seen).toISOString()}>
              {t("plugins.previousTrial", {
                revision: previous.revision.toLocaleString(locale),
                time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(previous.seen),
              })}
            </time>
            {previous.result === "" ? (
              <span className="plugin-caption">{t("plugins.emptyText")}</span>
            ) : (
              <pre dir="auto">{previous.result}</pre>
            )}
          </div>
        ) : null}
        {stale ? (
          <div role="status" className="plugin-warning">
            {t("plugins.selectionChanged")}
          </div>
        ) : null}
        {copied?.key === key && !copied.ok ? <span className="plugin-warning">{t("common.copyFailed")}</span> : null}
      </div>
    </div>
  );
}
