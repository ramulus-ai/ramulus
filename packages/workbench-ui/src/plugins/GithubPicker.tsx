import { type PluginGithubReview, parsePluginGithubLink, pluginSourceEntry, verifyPluginBundle } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";

export type GithubReview = Extract<PluginGithubReview, { status: "ready" }>;
type PickerProps = {
  target: PluginTarget;
  disabled: boolean;
  invalidate?: () => void;
  // Until a comparison or import takes ownership, the picker releases the ticket.
  ready: (input: { review: GithubReview; signal: AbortSignal; take: () => GithubReview }) => void | Promise<void>;
};
export function GithubPicker(props: PickerProps) {
  return <LinkField key={props.target.id ?? props.target.workspaceId} {...props} />;
}
function LinkField({ target, disabled, invalidate, ready }: PickerProps) {
  const t = useT();
  const locale = useLocale();
  const [link, setLink] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "error" | "stale" | number>("idle");
  const active = useRef<AbortController | null>(null);
  const { api, workspaceId, session } = target;
  useLayoutEffect(() => {
    const reset = () => {
      active.current?.abort();
      active.current = null;
      setLink("");
      setState("idle");
    };
    reset();
    session.addEventListener("abort", reset, { once: true });
    return () => {
      session.removeEventListener("abort", reset);
      active.current?.abort();
      active.current = null;
    };
  }, [session]);
  const enabled = !disabled && target.operator && target.online && !session.aborted;
  useLayoutEffect(() => {
    if (enabled || !active.current) return;
    active.current.abort();
    active.current = null;
    setState("idle");
  }, [enabled]);
  if (storeBuild || !target.operator) return null;
  const ref = parsePluginGithubLink(link);
  const busy = state === "busy";
  const cancel = () => {
    active.current?.abort();
    active.current = null;
    setState("idle");
    invalidate?.();
  };
  const read = async () => {
    if (!ref || !enabled || active.current || session.aborted) return;
    invalidate?.();
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, session]);
    setState("busy");
    let pending: GithubReview["ticket"] | undefined;
    const release = () => {
      if (pending) void api.releaseSource(workspaceId, pending, session).catch(() => {});
      pending = undefined;
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const review = await api.prepareGithub(workspaceId, link, signal);
      if (review.status === "ready") pending = review.ticket;
      if (signal.aborted) return;
      if (review.status !== "ready") {
        setState(review.status === "limited" ? review.retryAt : "error");
        return;
      }
      const { ticket, origin, bundle } = review;
      if (
        origin.kind !== "author" ||
        (ref.kind === "blob"
          ? bundle.files.length !== 1 || bundle.files[0]?.path !== ref.name
          : !pluginSourceEntry(
              bundle.files.map((file) => file.path),
              true,
            )) ||
        origin.path !== ref.parts.join("/") ||
        origin.commit !== ref.commit ||
        origin.repository !== ref.repository ||
        origin.sourceDigest !== bundle.sourceDigest ||
        ticket.sourceDigest !== bundle.sourceDigest ||
        ticket.files !== bundle.files.length ||
        ticket.title !== bundle.title
      )
        throw Error("scope_changed");
      await verifyPluginBundle(bundle, hashSource);
      if (signal.aborted) return;
      await ready({
        review,
        signal,
        take: () => {
          signal.throwIfAborted();
          pending = undefined;
          return review;
        },
      });
      if (!signal.aborted) setState("idle");
    } catch (error) {
      if (!signal.aborted) setState(error instanceof Error && error.message === "draft_conflict" ? "stale" : "error");
    } finally {
      signal.removeEventListener("abort", release);
      release();
      if (active.current === controller) active.current = null;
    }
  };
  return (
    <div className="plugin-stack">
      <div className="plugin-line">
        <input
          className="input plugin-grow"
          type="url"
          dir="ltr"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("plugins.githubLink")}
          aria-label={t("plugins.githubLink")}
          disabled={!enabled}
          value={link}
          onChange={(event) => {
            cancel();
            setLink(event.currentTarget.value.trim());
          }}
        />
        {busy ? (
          <button className="btn sm" type="button" onClick={cancel}>
            {t("common.cancel")}
          </button>
        ) : (
          <button className="btn sm" type="button" disabled={!enabled || !ref} onClick={() => void read()}>
            {t("plugins.githubRead")}
          </button>
        )}
      </div>
      {link && !ref ? (
        <span role="status" className="plugin-caption">
          {t("plugins.githubHint")}
        </span>
      ) : null}
      {ref ? (
        <bdi className="plugin-caption" dir="ltr">
          {ref.repository} · {ref.parts.join("/")} · <code>{ref.commit}</code>
        </bdi>
      ) : null}
      {state === "error" || state === "stale" ? (
        <span role="status" className="plugin-warning">
          {t(state === "stale" ? "plugins.reviewStale" : "plugins.githubFailed")}
        </span>
      ) : busy ? (
        <span role="status">{t("common.loading")}</span>
      ) : typeof state === "number" ? (
        <span role="status" className="plugin-warning">
          {t("plugins.githubRetry", {
            time: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(state),
          })}
        </span>
      ) : null}
    </div>
  );
}
