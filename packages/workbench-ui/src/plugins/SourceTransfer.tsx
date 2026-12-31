import {
  canContributePlugin,
  type PluginDirectoryReview,
  type PluginDraft,
  type PluginRegistryEntry,
  type PluginRegistryReview,
  type PluginSourceBundle,
  pluginFileTitle,
  pluginSourceArchiveFiles,
  verifyPluginBundle,
} from "@ramulus/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { saveClientFileDetailed } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { Contribution } from "./Contribution.tsx";
import { storeBuild } from "./channel.ts";
import { hashSource, readPluginFile, sourceZipName } from "./community-files.ts";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { DirectoryPicker } from "./DirectoryPicker.tsx";
import { GithubPicker } from "./GithubPicker.tsx";
import { PluginDiff } from "./PluginDiff.tsx";
import { type RegistryNavigation, RegistryPicker } from "./RegistryPicker.tsx";
import { SourceButton } from "./SourceButton.tsx";
import { SourcePicker } from "./SourcePicker.tsx";
import { SourceDependencies } from "./VersionChanges.tsx";

type Props = { target: PluginTarget; disabled: boolean };
type SelectDraft = { target: PluginTarget } & RegistryNavigation;

export function OpenPlugins({ target, ...navigation }: SelectDraft) {
  const t = useT();

  const [checked, setChecked] = useState<{
    target: PluginTarget;
    retry: number;
    directory?: boolean;
    github?: boolean;
    registry?: boolean;
    compare?: boolean;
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
            compare: !!target.sourceHost && result.features.includes("draft-watch"),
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
      <span className="plugin-caption">{t("plugins.openGuide")}</span>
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
        {...navigation}
        compare={!!checked?.compare}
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
  compare,
  installed,
  manage,
}: SelectDraft &
  Props & { compare?: boolean; gallery?: boolean; directory?: boolean; github?: boolean; registry?: boolean }) {
  const t = useT(),
    locale = useLocale();

  const [privateOpen, setPrivateOpen] = useState(false);
  // Browsing a team source must not start a background public registry
  // refresh. Keep public discovery an explicit choice on these Hosts.
  const [publicSession, setPublicSession] = useState<AbortSignal>();
  const showPublic = !directory || publicSession === target.session;
  const { busy, failure, perform, clearFailure } = usePluginMutation();
  const overlays = useOverlays();
  type ReadSource = () => Promise<PluginSourceBundle | PluginRegistryReview | PluginDirectoryReview>;
  // Switching Hosts or leaving Discover does not end the old client's session.
  // Dismiss only this import and keep the session available for ticket cleanup.
  const view = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    if (disabled || storeBuild || !target.online || !target.operator) return;
    const controller = new AbortController();
    view.current = AbortSignal.any([controller.signal, target.session]);
    return () => controller.abort();
  }, [target, disabled]);

  const importSource = async (signal: AbortSignal, read: ReadSource, entry?: PluginRegistryEntry) => {
    const input = await read();
    const review = "ticket" in input ? input : undefined;
    const bundle = "ticket" in input ? input.bundle : input;
    const origin = review?.origin;
    const { workspaceId, session } = target;
    let ticket = review?.ticket;
    try {
      if (signal.aborted) return;
      const confirmed = await overlays.confirm({
        signal,
        title: t("plugins.importSource"),
        body: (
          <div className="plugin-stack">
            <strong dir="auto">{bundle.title}</strong>
            {entry ? (
              <span>
                <bdi>{entry.attribution}</bdi> · {entry.license}
              </span>
            ) : null}
            {origin ? (
              <div>
                {origin.kind === "directory" ? (
                  <>
                    {t("plugins.privateDirectory")} · <bdi>{origin.name}</bdi> · <bdi>{origin.id}</bdi>
                  </>
                ) : (
                  <>
                    <div>{t(origin.kind === "registry" ? "plugins.community" : "plugins.authorLink")}</div>
                    {origin.kind === "author" ? (
                      <span className="plugin-caption">{t("plugins.licenseUnverified")}</span>
                    ) : null}
                    <div dir="ltr" className="plugin-caption">
                      {origin.repository} · {origin.path} ·{" "}
                      <code>{origin.kind === "author" ? origin.commit : origin.commit.slice(0, 12)}</code>
                    </div>
                  </>
                )}
              </div>
            ) : null}
            <SourceDependencies to={bundle} />
            <Disclosure
              variant="section"
              summary={`${t("plugins.source")} · ${bundle.files.length.toLocaleString(locale)}`}
              trailing={<code>{bundle.sourceDigest.slice(0, 12)}</code>}
            >
              <div className="plugin-stack plugin-preview" dir="ltr">
                {bundle.files.map((file) => (
                  <code key={file.path}>{file.path}</code>
                ))}
              </div>
            </Disclosure>
            <div>
              <div className="plugin-caption">{t("plugins.importNotice")}</div>
            </div>
          </div>
        ),
      });
      if (!confirmed || signal.aborted) return;
      ticket ??= await target.api.prepareSource(workspaceId, JSON.stringify(bundle), session);
      if (signal.aborted) return;
      if (
        ticket.sourceDigest !== bundle.sourceDigest ||
        ticket.title !== bundle.title ||
        ticket.files !== bundle.files.length
      )
        throw Error("invalid");
      // Dispatch transfers ownership to the command, including lost replies.
      const { handle, sourceDigest } = ticket;
      ticket = undefined;
      const result = await sendPlugin(target, "plugin.draft.import", { workspaceId, handle, sourceDigest });
      if (!result.draftId || result.sourceDigest !== bundle.sourceDigest) throw Error("outcome_unknown");
      if (!signal.aborted) select(result.draftId);
    } finally {
      if (ticket) void target.api.releaseSource(workspaceId, ticket, session).catch(() => {});
    }
  };
  const load = (read: ReadSource, onFailure?: () => void, entry?: PluginRegistryEntry) =>
    void perform(async () => {
      const signal = view.current;
      if (!signal || signal.aborted) return;
      try {
        await importSource(signal, read, entry);
      } catch (error) {
        if (signal.aborted) return;
        onFailure?.();
        throw error;
      }
    });
  const showRegistry = gallery && showPublic && registry;
  const importControls = (
    <>
      {showPublic && github && gallery ? (
        <GithubPicker
          target={target}
          disabled={disabled || busy}
          invalidate={clearFailure}
          ready={({ take }) => load(async () => take())}
        />
      ) : null}
      <SourcePicker gallery={!!gallery} disabled={disabled || busy} choose={load} />
    </>
  );
  return (
    <>
      {directory && gallery ? (
        <div className={privateOpen || showPublic ? "plugin-stack" : "plugin-source-options"}>
          <DirectoryPicker
            compact={showPublic}
            onOpen={(value) => {
              setPrivateOpen(value);
              if (value) setPublicSession(undefined);
              clearFailure();
            }}
            key={target.id}
            target={target}
            disabled={disabled || busy}
            choose={load}
          />
          {!privateOpen && !showPublic && (registry || github) ? (
            <SourceButton
              label={t(registry ? "plugins.community" : "plugins.githubLink")}
              hint={t(registry ? "plugins.communityHint" : "plugins.githubHint")}
              icon="globe"
              disabled={disabled || busy}
              onClick={() => setPublicSession(target.session)}
            />
          ) : null}
        </div>
      ) : null}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {!privateOpen && showRegistry ? (
        <Disclosure variant="section" summary={t("library.plugins.import")} className="plugin-hub-import">
          <div className="plugin-stack">{importControls}</div>
        </Disclosure>
      ) : !privateOpen ? (
        importControls
      ) : null}
      {!privateOpen && showRegistry ? (
        <RegistryPicker
          key={target.id}
          target={target}
          disabled={disabled || busy}
          choose={load}
          select={select}
          installed={installed}
          manage={manage}
          canCompare={!!compare}
        />
      ) : null}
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

export function ExportSource({
  target,
  draft,
  disabled,
  published = false,
}: Props & { draft: PluginDraft; published?: boolean }) {
  const t = useT(),
    locale = useLocale();
  const { busy, failure, perform } = usePluginMutation();
  const overlays = useOverlays();
  const { api, workspaceId } = target;
  const view = useRef<AbortSignal | null>(null);
  const revision =
    draft.sourceDigest && JSON.stringify([draft.draftId, draft.revision, draft.sourceDigest, draft.title]);
  useLayoutEffect(() => {
    if (disabled || storeBuild || !target.online || !target.operator || !revision) return;
    const controller = new AbortController();
    view.current = AbortSignal.any([controller.signal, target.session]);
    return () => controller.abort();
  }, [target, disabled, revision]);
  if (storeBuild || !target.operator || !draft.sourceDigest || !draft.files.length) return null;
  const [first] = draft.files;
  const single = draft.files.length === 1 && first && pluginFileTitle(first.path) ? first : undefined;
  const source = single ? "plugins.saveSingle" : "plugins.saveSourceZip";
  const save = (format: typeof source | "plugins.exportSource") =>
    void perform(async () => {
      const signal = view.current;
      if (!signal || signal.aborted) return;
      if (
        !(await overlays.confirm({
          signal,
          title: t(format),
          body: [
            draft.title,
            t("plugins.revision", { n: draft.revision.toLocaleString(locale) }),
            t("plugins.exportWarning"),
          ].join(" · "),
        }))
      )
        return;
      if (signal.aborted) return;
      const bundle = await api.exportSource(workspaceId, draft.draftId, draft.revision, signal);
      if (signal.aborted) return;
      if (
        bundle.sourceDigest !== draft.sourceDigest ||
        bundle.title !== draft.title ||
        bundle.files.length !== draft.files.length
      )
        throw Error("invalid");
      let filename: string;
      let blob: Blob;
      if (format === "plugins.saveSourceZip") {
        const entries = await pluginSourceArchiveFiles(bundle, hashSource);
        const { zipSync } = await import("fflate");
        const zip = zipSync(entries, { level: 0, mtime: new Date(2000, 0, 1) });
        filename = sourceZipName(bundle.title, bundle.sourceDigest);
        blob = new Blob([new Uint8Array(zip)], { type: "application/zip" });
      } else {
        await verifyPluginBundle(bundle, hashSource);
        if (format === "plugins.saveSingle") {
          const file = bundle.files[0];
          if (!file || !single || single.path !== file.path || single.blobId !== file.blobId) throw Error("invalid");
          filename = file.path;
          blob = new Blob([file.source], { type: "text/plain;charset=utf-8" });
        } else {
          filename = `ramulus-source-${bundle.sourceDigest.slice(0, 12)}.json`;
          blob = new Blob([JSON.stringify(bundle)], { type: "application/json" });
        }
      }
      if (signal.aborted) return;
      const saved = await saveClientFileDetailed({ filename, blob, mode: "save-as" }).catch(() => undefined);
      if (signal.aborted || saved?.canceled) return;
      if (!saved?.saved) throw Error("save_failed");
      if (saved.path) overlays.toast(t("file.savedToast", { name: saved.filename || filename }), { kind: "ok" });
    });
  return (
    <>
      {single || draft.files.length > 1 ? (
        <button className="btn sm" type="button" onClick={() => save(source)} disabled={disabled || busy}>
          {t(source)}
        </button>
      ) : null}
      <button className="btn sm" type="button" onClick={() => save("plugins.exportSource")} disabled={disabled || busy}>
        {t(busy ? "common.loading" : "plugins.exportSource")}
      </button>
      {canContributePlugin(draft) ? (
        <button
          className="btn sm"
          type="button"
          disabled={disabled || busy}
          onClick={() =>
            overlays.dialog(
              (close) => <Contribution close={close} draft={draft} target={target} published={published} />,
              {
                title: t("plugins.submit.open"),
                cls: "wiz",
              },
            )
          }
        >
          {t("plugins.submit.open")}
        </button>
      ) : null}
      {failure ? (
        <span role="status" className="plugin-warning">
          {t(
            failure === "save_failed"
              ? "media.downloadFailed"
              : failure === "unavailable"
                ? "plugins.unavailable"
                : "plugins.bundleInvalid",
          )}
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
