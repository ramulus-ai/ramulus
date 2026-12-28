import {
  type PluginDirectoryReview,
  type PluginDraft,
  type PluginRegistryReview,
  type PluginSourceBundle,
  pluginFileTitle,
  verifyPluginBundle,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { saveClientFileDetailed } from "../platform-io.ts";
import { useOverlays } from "../ui/overlays.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource, readPluginFile } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { DirectoryPicker } from "./DirectoryPicker.tsx";
import { GithubPicker } from "./GithubPicker.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { RegistryPicker } from "./RegistryPicker.tsx";
import { SourcePicker } from "./SourcePicker.tsx";

type Props = { target: PluginTarget; disabled: boolean };
type SelectDraft = { target: PluginTarget; select: (id: string) => void };

export function OpenPlugins({ target, select }: SelectDraft) {
  const t = useT();

  const [checked, setChecked] = useState<{
    target: PluginTarget;
    retry: number;
    directory?: boolean;
    github?: boolean;
    registry?: boolean;
    status: "supported" | "unsupported" | "error";
  }>();
  const [retry, setRetry] = useState(0);
  const support = checked?.target === target && checked.retry === retry ? checked.status : "loading";
  useEffect(() => {
    if (storeBuild || !target.online || !target.operator) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([target.session, controller.signal]);
    void target.api.capabilities(signal).then(
      (result) => {
        if (!signal.aborted)
          setChecked({
            target,
            retry,
            registry: result.features.includes("static-registry"),
            directory: result.features.includes("private-directory"),
            github: result.features.includes("github-source"),
            status: result.features.includes("private-source-bundle") ? "supported" : "unsupported",
          });
      },
      () => {
        if (!signal.aborted) setChecked({ target, retry, status: "error" });
      },
    );
    return () => controller.abort();
  }, [target, retry]);
  if (storeBuild || !target.operator) return null;
  return (
    <div className="plugin-stack plugin-dialog">
      <div className="plugin-line">
        <span className="plugin-grow">{t("plugins.openGuide")}</span>
      </div>
      {!target.online ? (
        <span role="status">{t("conn.reconnecting")}</span>
      ) : support === "loading" ? (
        <span role="status">{t("common.loading")}</span>
      ) : support === "unsupported" ? (
        <span role="status">{t("plugins.importUnsupported")}</span>
      ) : support === "error" ? (
        <button type="button" className="btn sm" onClick={() => setRetry((n) => n + 1)}>
          {t("right.refresh")}
        </button>
      ) : null}
      <ImportSource
        gallery
        registry={!!checked?.registry && support === "supported"}
        directory={!!checked?.directory && support === "supported"}
        github={!!checked?.github && support === "supported"}
        target={target}
        disabled={!target.online || support !== "supported"}
        select={select}
      />
    </div>
  );
}

export function ImportSource({
  target,
  disabled,
  select,
  gallery,
  github,
  directory,
  registry,
}: SelectDraft & Props & { gallery?: boolean; directory?: boolean; github?: boolean; registry?: boolean }) {
  const t = useT(),
    locale = useLocale();

  const [privateOpen, setPrivateOpen] = useState(false);
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  const overlays = useOverlays();
  const load = (read: () => Promise<PluginSourceBundle | PluginRegistryReview | PluginDirectoryReview>) =>
    void perform(async () => {
      if (disabled || storeBuild || !target.operator) return;
      const input = await read();
      const review = "ticket" in input ? input : undefined;
      const bundle = "ticket" in input ? input.bundle : input;
      const { workspaceId, session } = target;
      if (
        session.aborted ||
        !(await overlays.confirm({
          title: t("plugins.importSource"),
          body: [
            bundle.title,
            ...(review?.origin
              ? review.origin.kind === "directory"
                ? [review.origin.name, review.origin.id]
                : [review.origin.repository, review.origin.path, review.origin.commit.slice(0, 12)]
              : []),
            `${t("plugins.source")} · ${bundle.files.length.toLocaleString(locale)}`,
            bundle.sourceDigest.slice(0, 12),
            t("plugins.importNotice"),
          ].join(" · "),
        }))
      )
        return;
      session.throwIfAborted();
      const ticket = review?.ticket ?? (await target.api.prepareSource(workspaceId, JSON.stringify(bundle), session));
      if (
        ticket.sourceDigest !== bundle.sourceDigest ||
        ticket.title !== bundle.title ||
        ticket.files !== bundle.files.length
      )
        throw Error("invalid");
      const result = await sendPlugin(target, "plugin.draft.import", {
        workspaceId,
        handle: ticket.handle,
        sourceDigest: ticket.sourceDigest,
      });
      if (!result.draftId || result.sourceDigest !== bundle.sourceDigest) throw Error("outcome_unknown");
      select(result.draftId);
    });
  return (
    <>
      {directory && gallery ? (
        <DirectoryPicker
          onOpen={(value) => {
            setPrivateOpen(value);
            clearFailure();
          }}
          key={target.id}
          target={target}
          disabled={disabled || busy}
          choose={load}
        />
      ) : null}
      {!privateOpen && github && gallery ? (
        <GithubPicker target={target} disabled={disabled || busy} ready={(review) => load(async () => review)} />
      ) : null}
      {!privateOpen && gallery && registry ? (
        <RegistryPicker key={target.id} target={target} disabled={disabled || busy} choose={load} />
      ) : null}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {!privateOpen ? <SourcePicker disabled={disabled || busy} choose={load} /> : null}
      {failure ? (
        <span role="status" className="plugin-warning">
          {t(
            failure === "outcome_unknown"
              ? "plugins.unknown"
              : ["source_ref_invalid", "draft_conflict", "consent_expired", "scope_changed"].includes(failure)
                ? "plugins.reviewStale"
                : "plugins.importInvalid",
          )}
        </span>
      ) : null}
    </>
  );
}

export function ExportSource({ target, draft, disabled }: Props & { draft: PluginDraft }) {
  const t = useT(),
    locale = useLocale();
  const { busy, failure, perform } = usePluginMutation();
  const overlays = useOverlays();
  const { api, session, workspaceId } = target;
  if (!draft.sourceDigest || !draft.files.length) return null;
  const [first] = draft.files;
  const single = draft.files.length === 1 && first && pluginFileTitle(first.path) ? first : undefined;
  const save = (raw: boolean) =>
    void perform(async () => {
      if (
        !(await overlays.confirm({
          title: t(raw ? "plugins.saveSingle" : "plugins.exportSource"),
          body: [
            draft.title,
            t("plugins.revision", { n: draft.revision.toLocaleString(locale) }),
            t("plugins.exportWarning"),
          ].join(" · "),
        }))
      )
        return;
      const bundle = await api.exportSource(workspaceId, draft.draftId, draft.revision, session);
      if (
        session.aborted ||
        bundle.sourceDigest !== draft.sourceDigest ||
        bundle.title !== draft.title ||
        bundle.files.length !== draft.files.length
      )
        throw Error("invalid");
      await verifyPluginBundle(bundle, hashSource);
      session.throwIfAborted();
      const file = bundle.files[0];
      if (!file || (raw && (!single || single.path !== file.path || single.blobId !== file.blobId)))
        throw Error("invalid");
      const saved = await saveClientFileDetailed(
        raw
          ? {
              filename: file.path,
              blob: new Blob([file.source], { type: "text/plain;charset=utf-8" }),
            }
          : {
              filename: `ramulus-source-${bundle.sourceDigest.slice(0, 12)}.json`,
              blob: new Blob([JSON.stringify(bundle)], { type: "application/json" }),
            },
      );
      if (!saved.saved && !saved.canceled) throw Error("unavailable");
    });
  return (
    <>
      {single ? (
        <button className="btn sm" type="button" onClick={() => save(true)} disabled={disabled || busy}>
          {t("plugins.saveSingle")}
        </button>
      ) : null}
      <button className="btn sm" type="button" onClick={() => save(false)} disabled={disabled || busy}>
        {t(busy ? "common.loading" : "plugins.exportSource")}
      </button>
      {failure ? (
        <span role="status" className="plugin-warning">
          {t(failure === "unavailable" ? "plugins.unavailable" : "plugins.bundleInvalid")}
        </span>
      ) : null}
    </>
  );
}

/** A matching name only selects the comparison. Applying it edits local text.
 * Saving, checking the revision and approving the new generation stay separate. */
export function ComparePluginFile({
  path,
  original,
  edit,
}: {
  path: string;
  original: string;
  edit: (source: string) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const { perform, busy, failure } = usePluginMutation();
  const [candidate, setCandidate] = useState<string>();
  if (storeBuild || !pluginFileTitle(path)) return null;
  const compare = (file?: File) =>
    void perform(async () => {
      setCandidate(undefined);
      if (file) {
        if (file.name !== path) throw Error("invalid_source");
        const bundle = await readPluginFile(file);
        if (bundle.files.length !== 1 || bundle.files[0]?.path !== path) throw Error("invalid_source");
        setCandidate(bundle.files[0].source);
      }
    });
  return (
    <>
      <div className="plugin-line">
        <input
          type="file"
          hidden
          ref={input}
          accept={path.slice(path.lastIndexOf("."))}
          aria-label={t("plugins.compareFile")}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) compare(file);
          }}
        />
        <button type="button" className="btn sm" disabled={busy} onClick={() => input.current?.click()}>
          {t("plugins.compareFile")}
        </button>
      </div>
      {failure ? (
        <span role="status" className="plugin-warning">
          {t("plugins.fileMismatch", { file: path })}
        </span>
      ) : null}
      {candidate === original ? (
        <span role="status">{t("genui.kit.noChanges")}</span>
      ) : candidate !== undefined ? (
        <div className="plugin-preview plugin-stack">
          <PluginDiff before={original} after={candidate} />
          <div className="plugin-line">
            <button type="button" className="btn sm" onClick={() => setCandidate(undefined)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="btn sm primary" onClick={() => edit(candidate)}>
              {t("plugins.editCopy")}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
