import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "./resource-reader.css";
import { type LibraryEntry, type LibraryResource, type NativeSyncStatus, resolveLibraryTarget } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useDialogDismiss } from "../../ui/overlays.tsx";
import { diffLineArrays } from "../../workbench/preview/diff.ts";
import { ReaderPath, SkillFilesModal, SkillMarkdownDocument } from "./SkillFilesModal.tsx";
import { SkillRevisionExport } from "./SkillRevisionExport.tsx";
import {
  buildToggleTargetCommand,
  confirmHookEnable,
  LibraryError,
  useLibraryMutation,
  useLibrarySettings,
} from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import {
  inheritsParentTarget,
  type LibraryAgent,
  rawLibraryId,
  readsSharedSkill,
  targetDetails,
} from "./target-catalog.ts";
import { useLibraryRevisions } from "./use-library-revisions.ts";

export interface PreviewReference {
  entryId?: string | undefined;
  revision?: number | undefined;
  name: string;
  text?: string | undefined;
  shared?: boolean | undefined;
  verification?: "verified" | "pending" | "conflict";
}

export function findPreviewEntry(entries: readonly LibraryEntry[], kind: string, row: PreviewReference) {
  return entries.find(
    (e) =>
      e.resource.kind === kind && (row.entryId ? rawLibraryId(e.id) === row.entryId : e.resource.name === row.name),
  );
}

export function readerTarget(entry: LibraryEntry, workspace: string | null, agent: LibraryAgent | undefined) {
  if (!agent) return;
  const parent = inheritsParentTarget(entry, agent, workspace);
  const target = resolveLibraryTarget(entry, workspace, parent ? agent.logo : agent.id);
  return { ...target, parent };
}

function readableText(resource: LibraryResource) {
  switch (resource.kind) {
    case "mcp":
      return [resource.server.transport, ...(resource.server.disabledTools ?? [])].join("\n");
    case "hook":
      return [resource.event, resource.matcher, resource.command].filter(Boolean).join("\n");
    default:
      return resource.text;
  }
}

function originName(entry: LibraryEntry) {
  const origin = entry.origin;
  switch (origin?.kind) {
    case "market":
      return origin.registry;
    case "github":
      return origin.repo;
    case "git":
      return "Git";
    case "local_dir":
      return origin.path;
    case "native_import":
      return origin.sourcePath;
    case "plugin":
      return origin.pluginName;
    default:
      return "Library";
  }
}

type ReaderProps = {
  entryId: string;
  workspace: string | null;
  agent?: LibraryAgent | undefined;
  status?: NativeSyncStatus | null | undefined;
  resolved?: PreviewReference | undefined;
  close: () => void;
};
export function ResourceReader({ entryId, workspace, agent, status, resolved, close }: ReaderProps) {
  const t = useT();
  const host = useHostStore();
  const api = useShell();
  const entries = useLibraryEntries(workspace);
  const latest = entries.find((e) => e.id === entryId);
  const ws = useHostTree((state) => state.workspaces.find((w) => w.id === workspace));
  const source = useHostTree((state) => state.hostSources?.find((h) => entryId.startsWith(`${h.reference}~`)));
  const operator = source?.local ?? !host.directory;
  const active = !!latest && (!workspace || (!!ws && !ws.archived && !ws.unavailable));
  const editable =
    operator &&
    active &&
    latest.resource.kind === "skill" &&
    latest.resource.source !== "builtin" &&
    latest.resource.source !== "bundled";
  const settings = useLibrarySettings();
  const catalog = useTargetCatalog(status, workspace);
  const mutation = useLibraryMutation(workspace);
  const [mode, setMode] = useState<"read" | "history" | "diff">("read");
  const [chosen, choose] = useState<number>();
  const [locked, setLocked] = useState(false);
  const [draftOwner, setDraftOwner] = useState<LibraryEntry>();
  const [adjusting, setAdjusting] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const dismiss = useRef<(() => boolean) | null>(null);
  const target = latest ? readerTarget(latest, workspace, agent) : undefined;
  const pin = target?.pinnedRevision ?? 0;
  const [editedHere, setEditedHere] = useState(false);
  const requested = chosen ?? (editedHere ? pin || latest?.revision : resolved?.revision) ?? (pin || latest?.revision);
  const historical = requested !== latest?.revision;
  const unavailablePin = !!pin && chosen === undefined && resolved?.revision !== undefined && pin !== resolved.revision;
  const needHistory = historical || mode !== "read";
  const { history, loading, error, retry } = useLibraryRevisions(needHistory && active ? latest : undefined);
  useEffect(() => {
    if (resolved) back.current?.focus({ preventScroll: true });
  }, [resolved]);
  const resource = historical ? history?.find((r) => r.revision === requested)?.resource : latest?.resource;
  const entry = latest && resource && requested ? { ...latest, revision: requested, resource } : undefined;
  const text = resource
    ? resource.kind === "instruction" && resolved?.text && chosen === undefined
      ? resolved.text
      : readableText(resource)
    : "";
  const diff = useMemo(() => {
    if (!resource || !latest || resource.kind === "mcp" || mode !== "diff") return null;
    const before = readableText(resource).split("\n"),
      after = readableText(latest.resource).split("\n");
    if (before.length + after.length > 4000) return null;
    return diffLineArrays(before, after, 128);
  }, [mode, resource, latest]);
  const show = (next: typeof mode) => {
    if (mode === "read" && page.current) scroll.current = page.current.scrollTop;
    setMode(next);
    if (next === "read")
      requestAnimationFrame(() => {
        if (page.current) page.current.scrollTop = scroll.current;
      });
  };
  const leave = () => {
    if (mode !== "read") {
      show("read");
      return;
    }
    if (dismiss.current?.() || locked) return;
    close();
  };
  useDialogDismiss(() => {
    leave();
    return true;
  });
  const assigned = latest
    ? [...catalog.values()].filter((a) => resolveLibraryTarget(latest, workspace, a.id).enabled)
    : [];
  const recipient = agent && target?.parent ? catalog.get(agent.logo) : agent;
  const detail =
    entry && recipient && chosen === undefined
      ? targetDetails(
          t,
          recipient,
          entry.resource,
          workspace,
          status,
          entry,
          settings.activeInstructionSetId,
          settings.instructionSets,
        )
      : null;
  const shared = latest && readsSharedSkill(latest, agent, settings.nativeSync.sharedAgentsSkillsDir, workspace);
  const adjustment = async (inherit: boolean) => {
    if (!agent || !latest || !active || mutation.locked || adjusting) return;
    setAdjusting(true);
    try {
      const global = resolveLibraryTarget(latest, null, agent.id);
      const enabled = inherit ? global.enabled : !target?.enabled;
      if (inherit) {
        const outcome =
          target?.enabled !== enabled
            ? t(enabled ? "peers.enable" : "peers.disable")
            : t(
                global.pinnedRevision !== target?.pinnedRevision
                  ? "library.scope.versionChange"
                  : "library.scope.sourceChange",
              );
        const rev = (n: number) => t("library.revisions.rev", { rev: n || latest.revision });
        if (
          !(await api.overlays.confirm({
            title: t("library.bulk.inherit"),
            ok: t("library.bulk.apply"),
            body: (
              <>
                <strong>
                  {latest.resource.name} · {agent.name} · {ws?.name}
                </strong>
                <p>{t("library.bulk.inheritHint")}</p>
                <p>
                  {outcome}
                  {enabled && target?.enabled
                    ? ` · ${rev(target.pinnedRevision)} → ${rev(global.pinnedRevision)}`
                    : null}
                </p>
              </>
            ),
          }))
        )
          return;
        if (host.getState().library.find((e) => e.id === latest.id)?.revision !== latest.revision) {
          api.overlays.toast(t("library.bulk.reviewAgain"), { kind: "err" });
          return;
        }
      }
      if (enabled && !(await confirmHookEnable(api.overlays, t, latest, agent.id, ws?.name ?? null, agent.name)))
        return;
      if (await mutation.perform(buildToggleTargetCommand(latest, workspace, agent.id, enabled, inherit))) {
        host.resources?.invalidate("library:nativeStatus", { exact: true });
        close();
      }
    } finally {
      setAdjusting(false);
    }
  };
  const canChange =
    agent &&
    (editedHere || !resolved?.revision || resolved.revision === latest?.revision || pin === resolved.revision) &&
    !shared &&
    active &&
    !locked &&
    !target?.parent &&
    !mutation.locked &&
    !adjusting &&
    (operator || (source?.capabilities?.includes("operate") && latest.resource.kind !== "hook"));
  const accessError = unavailablePin || !entry || !latest || !active;
  const snapshot =
    historical || !!pin || !editable || !host.client.librarySkillFiles || !host.client.librarySkillFileRead;
  const liveSkill = !accessError && entry?.resource.kind === "skill" && !snapshot ? entry : undefined;
  const editing = locked ? draftOwner : liveSkill;
  const location = latest?.origin && latest.origin.kind !== "manual" ? originName(latest) : undefined;
  const context = [agent?.name, ws?.name].filter(Boolean).join(" · ") || t("library.scope.global");
  return (
    <div className="lr-reader">
      <div className="lr-top">
        {mode !== "read" || resolved ? (
          <button className="btn sm" type="button" ref={back} onClick={leave}>
            <Icon name="back" cls="xs" />
            {t(mode !== "read" ? "library.reader.back" : "library.organize.back")}
          </button>
        ) : null}
        <span className="ell lr-context" title={context}>
          {context}
        </span>
        {entry ? (
          <span className="lr-version">
            {t(pin === requested ? "library.revisions.pinned" : "library.revisions.rev", { rev: requested ?? 0 })}
          </span>
        ) : null}
        {active && host.client.libraryRevisions && mode === "read" ? (
          <button
            className="btn sm"
            aria-label={t("library.revisions.btn")}
            title={t("library.revisions.btn")}
            disabled={locked}
            type="button"
            onClick={() => show("history")}
          >
            {t("library.organize.history")}
          </button>
        ) : null}
      </div>
      <div ref={page} className="lr-body">
        {mode === "history" && latest ? (
          <div className="lr-versions">
            <strong>{latest.resource.name}</strong>
            {loading ? <SurfacePending variant="inline" labelKey="library.loading" /> : null}
            {error ? (
              <button className="btn" type="button" onClick={retry}>
                {t("common.retry")}
              </button>
            ) : null}
            {history?.length === 0 ? <p>{t("library.revisions.empty")}</p> : null}
            {history?.map((item) => (
              <div key={item.revision} className="lr-tools">
                <div className="lr-rev-info">
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => {
                      choose(item.revision);
                      show("read");
                    }}
                  >
                    {t("library.revisions.rev", { rev: item.revision })}
                  </button>
                  {item.resource.name !== latest.resource.name ? <span>{item.resource.name}</span> : null}
                  {item.resource.kind === "skill" ? (
                    <span className="dim">
                      {item.skillFiles?.available
                        ? t("library.history.files", { count: item.skillFiles.count })
                        : t("library.history.missing")}
                    </span>
                  ) : null}
                </div>
                {editable ? <SkillRevisionExport entryId={entryId} item={item} /> : null}
                {item.revision !== latest.revision && item.resource.kind !== "mcp" ? (
                  <button
                    type="button"
                    className="btn sm"
                    title={t("library.revisions.diffTitle")}
                    aria-label={t("library.revisions.diffTitle")}
                    onClick={() => {
                      choose(item.revision);
                      show("diff");
                    }}
                  >
                    <span className="lr-diff-long">{t("library.revisions.diffTitle")}</span>
                    <span className="lr-diff-short">{t("library.revisions.viewDiff")}</span>
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        ) : mode === "diff" && latest ? (
          <div>
            <h4>{t("library.revisions.direction", { from: requested ?? 0, to: latest.revision })}</h4>
            {diff ? (
              <pre className="lp-code">
                {diff.map((line) => (
                  <span className={`lp-line is-${line.kind}`} key={`${line.oldLine}-${line.newLine}`}>
                    <span className="lp-sign">{line.kind === "del" ? "−" : line.kind === "add" ? "+" : " "}</span>
                    <span>{line.text || " "}</span>
                  </span>
                ))}
              </pre>
            ) : (
              <p>{t("library.reader.unavailable")}</p>
            )}
          </div>
        ) : null}
        <div hidden={mode !== "read"}>
          {latest ? (
            <div className="lr-meta">
              <div className="lr-title-line">
                {resolved || historical ? (
                  <strong>{resource?.name ?? resolved?.name ?? latest.resource.name}</strong>
                ) : null}
                {historical && entry && entry.resource.kind !== "mcp" ? (
                  <button type="button" className="btn sm" onClick={() => show("diff")}>
                    {t("library.revisions.diffTitle")}
                  </button>
                ) : null}
              </div>
              {resource &&
              (resource.kind === "profile" ||
                (resource.kind === "skill" && resource.description.trim() !== resource.text.trim())) ? (
                <span>{resource.description}</span>
              ) : null}
              <div className="lr-attributes">
                {resource?.kind === "skill" && resource.version ? (
                  <span>{t("library.organize.version", { version: resource.version })}</span>
                ) : null}
                {target?.parent ? (
                  <span>{t("library.delivery.parent")}</span>
                ) : agent?.profile && !detail?.hint ? (
                  <span>{t("library.delivery.profile")}</span>
                ) : null}
                {shared || resolved?.shared ? <span>{t("library.delivery.shared")}</span> : null}
                {target?.source === "workspace" ? (
                  <span>{t("library.assignment.override")}</span>
                ) : target?.source === "global" ? (
                  <span>{t(workspace ? "library.assignment.inherited" : "library.scope.global")}</span>
                ) : null}
                {resolved?.verification && chosen === undefined ? (
                  <span className="lr-proof" data-conflict={resolved.verification === "conflict" || undefined}>
                    <Icon name={resolved.verification === "verified" ? "check" : "info"} cls="xs" />
                    {resolved.verification === "verified"
                      ? t("library.organize.verified", { rev: requested ?? 0 })
                      : t(
                          resolved.verification === "pending"
                            ? "library.organize.pending"
                            : "library.organize.conflict",
                        )}
                  </span>
                ) : null}
                {detail?.hint && !resolved?.verification ? <span>{detail.hint}</span> : null}
              </div>
              {latest.note ? <p>{latest.note}</p> : null}
              {location || detail?.path || ws?.name ? (
                <Disclosure summary={t("library.organize.paths")} className="lr-paths">
                  {ws?.name ? <span>{context}</span> : null}
                  {detail?.hint && resolved?.verification ? <span>{detail.hint}</span> : null}
                  {location ? <ReaderPath path={location} /> : null}
                  {detail?.path && detail.path !== location ? <ReaderPath path={detail.path} /> : null}
                </Disclosure>
              ) : null}
              {detail?.problem ? (
                <span className="notice err" role="alert">
                  {detail.problem}
                </span>
              ) : null}
              {!agent && assigned.length ? (
                <div className="lr-attributes">
                  {assigned.map((a) => (
                    <span key={a.id}>{a.name}</span>
                  ))}
                </div>
              ) : null}
              {chosen !== undefined ? (
                <button type="button" className="btn sm" onClick={() => choose(undefined)}>
                  {t("library.reader.original")}
                </button>
              ) : null}
            </div>
          ) : null}
          {loading ? <SurfacePending variant="inline" labelKey="library.loading" /> : null}
          {accessError && !loading ? (
            <div className="notice" role="alert">
              {t("library.reader.unavailable")}{" "}
              {error ? (
                <button className="btn sm" type="button" onClick={retry}>
                  {t("common.retry")}
                </button>
              ) : null}
            </div>
          ) : null}
          {!accessError && entry && entry.resource.kind !== "skill" ? (
            <>
              {entry.resource.kind === "instruction" || entry.resource.kind === "profile" ? (
                <SkillMarkdownDocument text={text} />
              ) : (
                <pre className="lp-code lp-raw">{text}</pre>
              )}
              {entry.resource.kind !== "mcp" ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    void copyClientText(text, api.platform).then((ok) => {
                      if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
                    })
                  }
                >
                  {t("common.copy")}
                </button>
              ) : null}
            </>
          ) : null}
          {editing ? (
            <SkillFilesModal
              entry={editing}
              embedded
              onSaved={() => setEditedHere(true)}
              disabled={!active || !editable || !mutation.live}
              close={close}
              dismiss={dismiss}
              onLock={(state) => {
                if (locked === state) return;
                setLocked(state);
                setDraftOwner(state ? liveSkill : undefined);
              }}
            />
          ) : null}
          {!editing && !accessError && entry?.resource.kind === "skill" && snapshot ? (
            <SnapshotSkill key={entry.revision} resource={entry.resource} />
          ) : null}
        </div>
      </div>
      <LibraryError mutation={mutation} />
      {mode === "read" && agent && target && canChange && chosen === undefined && !accessError ? (
        <div className="lr-tools lr-adjust">
          <span>{t("library.protect.edit")}</span>
          {target.source === "workspace" || target.source === "workspace-disabled" ? (
            <button type="button" className="btn sm" onClick={() => void adjustment(true)}>
              {t("library.bulk.inherit")}
            </button>
          ) : null}
          {target.enabled || (!detail?.reason && !shared) ? (
            <button type="button" className="btn sm" onClick={() => void adjustment(false)}>
              {t(target.enabled ? "library.byAgent.disableForAgent" : "library.delivery.enable", { agent: agent.name })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SnapshotSkill({ resource }: { resource: Extract<LibraryResource, { kind: "skill" }> }) {
  const api = useShell(),
    t = useT();
  const [path, setPath] = useState("SKILL.md");
  const [raw, setRaw] = useState(false);
  const text = path === "SKILL.md" ? resource.text : resource.references?.[path];
  return (
    <>
      <div className="lr-tools">
        {Object.keys(resource.references ?? {}).length
          ? ["SKILL.md", ...Object.keys(resource.references ?? {})].map((file) => (
              <button
                type="button"
                className="btn sm"
                key={file}
                aria-pressed={file === path}
                onClick={() => setPath(file)}
              >
                {file}
              </button>
            ))
          : null}
      </div>
      {text === undefined ? (
        <p>{t("library.reader.unavailable")}</p>
      ) : raw ? (
        <pre className="lp-code lp-raw">{text}</pre>
      ) : (
        <SkillMarkdownDocument text={text} />
      )}
      <div className="lr-tools lr-snapshot-tools">
        <button className="btn sm" type="button" onClick={() => setRaw(!raw)}>
          {t(raw ? "library.editor.preview" : "library.revisions.viewRaw")}
        </button>
        {text !== undefined ? (
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              void copyClientText(text, api.platform).then((ok) => {
                if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
              })
            }
          >
            {t("common.copy")}
          </button>
        ) : null}
      </div>
    </>
  );
}
