import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { copyClientText } from "../platform-io.ts";
import type { PluginTarget } from "./connection.ts";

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
  installed?: { safetyRevision: number; replace?: ((result: string) => boolean) | undefined };

  offline: boolean;
}

/** The initial sample belongs to the synthetic build. User edits stay in this
 * card. They never replace the Agent's sample or enter a persisted projection. */
export function TextTrial({
  target,
  draftId,
  revision,
  digest,
  actionId,
  maxBytes,
  sample,
  result,
  offline,
  installed,
}: Props) {
  const { workspaceId, api, session } = target;
  const t = useT();
  const [edited, edit] = useState<string>();
  const [composing, compose] = useState(false);
  const [retry, refresh] = useState(0);
  const [copied, copy] = useState<{ key: string; ok: boolean }>();
  const [reply, receive] = useState<{ key: string; result?: string }>();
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
  const waiting = !!installed && sample === "" && edited === undefined;
  const over = input.length > maxBytes || new TextEncoder().encode(input).byteLength > maxBytes;
  const current = reply?.key === key ? reply : undefined;
  const value = initial ? result : current?.result;
  const disabled = offline || session.aborted || !target.operator;
  const calculate = !needsConsent && !waiting && !disabled && !over && !initial && !composing && !current;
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
          if (!signal.aborted) receive({ key, result: next.result });
        } catch {
          if (!signal.aborted) receive({ key });
        }
      });
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, workspaceId, session, draftId, revision, digest, actionId, input, key, calculate, safetyRevision]);
  const failed = !initial && !!current && value === undefined;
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
          value={input}
          onChange={(e) => edit(e.currentTarget.value)}
          onCompositionStart={() => compose(true)}
          onCompositionEnd={(e) => {
            edit(e.currentTarget.value);
            compose(false);
          }}
        />
      </label>
      <div className="plugin-line">
        <span className="plugin-grow">{t("composer.ctx.output")}</span>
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
        {disabled ? (
          t("host.disconnected")
        ) : over ? (
          t("plugins.textTooLong", { max: maxBytes })
        ) : waiting ? null : needsConsent && remote ? (
          <button type="button" className="btn sm" onClick={() => allow({ session, digest, name: remote })}>
            {t("plugins.shareText", { host: remote })}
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
