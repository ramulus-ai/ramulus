import { type PluginGithubReview, parsePluginGithubLink, verifyPluginBundle } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";

export type GithubReview = Extract<PluginGithubReview, { status: "ready" }>;
type PickerProps = {
  target: PluginTarget;
  disabled: boolean;
  ready: (review: GithubReview) => void;
};
export function GithubPicker(props: PickerProps) {
  return <LinkField key={props.target.workspaceId} {...props} />;
}
function LinkField({ target, disabled, ready }: PickerProps) {
  const t = useT();
  const locale = useLocale();
  const [link, setLink] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "error" | number>("idle");
  const active = useRef<AbortController | null>(null);
  const { api, workspaceId, session } = target;
  useEffect(() => {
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
  if (storeBuild || !target.operator) return null;
  const ref = parsePluginGithubLink(link);
  const busy = state === "busy";
  const read = async () => {
    if (!ref || disabled || active.current || !target.online || session.aborted) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, session]);
    setState("busy");
    try {
      const review = await api.prepareGithub(workspaceId, link, signal);
      if (signal.aborted) return;
      if (review.status !== "ready") {
        setState(review.status === "limited" ? review.retryAt : "error");
        return;
      }
      const { ticket, origin, bundle } = review;
      if (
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
      setState("idle");
      ready(review);
    } catch {
      if (!signal.aborted) setState("error");
    } finally {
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
          disabled={busy || disabled}
          value={link}
          onChange={(event) => {
            setLink(event.currentTarget.value.trim());
            setState("idle");
          }}
        />
        {busy ? (
          <button
            className="btn sm"
            type="button"
            onClick={() => {
              active.current?.abort();
              active.current = null;
              setState("idle");
            }}
          >
            {t("common.cancel")}
          </button>
        ) : (
          <button
            className="btn sm"
            type="button"
            disabled={disabled || !ref || !target.online}
            onClick={() => void read()}
          >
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
          {ref.repository} · {ref.parts.join("/")} · <code>{ref.commit.slice(0, 12)}</code>
        </bdi>
      ) : null}
      {state === "error" ? (
        <span role="status" className="plugin-warning">
          {t("plugins.githubFailed")}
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
