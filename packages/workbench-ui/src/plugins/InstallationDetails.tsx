import { PLUGIN_HOME, type PluginDetails, type PluginInstallation, type Workspace } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { Automations } from "./Automations.tsx";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, sendPlugin, usePluginMutation, usePluginProjection } from "./connection.ts";
import { Diagnostics, WorkspaceDataScope } from "./Diagnostics.tsx";
import { hasUnsavedSource } from "./draft-edits.ts";
import { canRestore, useInstallationActions } from "./InstallationActions.tsx";
import { InstalledRegistry } from "./InstalledRegistry.tsx";
import { PackageUpdate } from "./PackageUpdate.tsx";
import { PluginDrafts } from "./PluginDrafts.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { StoredBytes, stateChanges } from "./RetainedData.tsx";
import { SourceProvenance } from "./SourceProvenance.tsx";
import { InstalledPermissions } from "./VersionChanges.tsx";

function sourceLabel(source: PluginDetails["source"], history = false) {
  switch (source) {
    case "state":
      return history ? "plugins.privateValues" : "plugins.privateScript";
    case "selection":
      return "plugins.selectedRead";
    case "sample":
      return "plugins.sample";
    case "workspace.directory.read":
      return "plugins.directoryRead";
    case "workspace.changes.read":
      return "plugins.read";
  }
}

export function InstallationDetails({
  target,
  diagnosticWorkspaces,
  item,
  refresh,
  openDraft,
  onReady,
}: {
  target: PluginTarget;
  diagnosticWorkspaces?: readonly Pick<Workspace, "id" | "name">[] | undefined;
  item: PluginInstallation;
  refresh: () => void;
  onReady?: (() => void) | undefined;
  openDraft?: ((id: string) => void) | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const overlays = useOverlays();
  const { failure, perform, busy, clearFailure } = usePluginMutation();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [refreshId, reload] = useState(0);
  const { installationId, generation, pinned } = item;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const data = await target.api.details(target.workspaceId, installationId, signal);
      return { data, seq: data.seq, id: refreshId };
    },
    [target, installationId, refreshId],
  );
  const {
    data: snapshot,
    offline,
    readFailure,
    refresh: retry,
  } = usePluginProjection(target, `details/${installationId}/${generation}`, load, ({ events }, current) =>
    events.some(
      (event) =>
        event.type === "plugin.access.changed" ||
        (event.type === "plugin.installation.changed" &&
          event.resourceId === installationId &&
          (!!current.data.deviceAccess || current.data.automation?.actionIds.length === 0)) ||
        (event.type === "plugin.draft.changed" &&
          event.resourceId === installationId &&
          event.revision !== current.data.authoring?.latestRevision),
    ),
  );
  const data = snapshot?.data;
  const changed =
    data &&
    (data.installation.workspaceId !== target.workspaceId ||
      data.installation.installationId !== installationId ||
      data.installation.generation !== generation ||
      data.installation.digest !== item.digest);
  useEffect(() => {
    if (changed) refresh();
  }, [changed, refresh]);
  useLayoutEffect(() => {
    if (data && !changed && !offline) onReady?.();
  }, [data, changed, offline, onReady]);
  const scope = { workspaceId: target.workspaceId, installationId, expectedGeneration: generation };
  const { confirm, restore } = useInstallationActions(target, item, perform, refresh);
  if (changed || offline)
    return (
      <PluginProblem
        reason={changed ? "scope_changed" : (readFailure ?? "offline")}
        refresh={() => {
          retry();
          refresh();
        }}
      />
    );
  if (!data) return <span role="status">{t("common.loading")}</span>;
  const draft = item.origin === "private" && data.authoring?.draftId === installationId ? data.authoring : undefined;
  const installed = draft?.installed;
  const update =
    !storeBuild && target.operator && target.online && target.sourceHost && installed && !draft?.agentId
      ? draft?.update
      : undefined;
  const canCopy = installed && (draft?.agentId || installed.revision !== draft?.latestRevision);
  const version = (n: number) => t("plugins.revision", { n: n.toLocaleString(locale) });
  const stale = busy || snapshot?.id !== refreshId;
  const access =
    !storeBuild && target.operator && target.workspaceId !== PLUGIN_HOME && item.origin === "private"
      ? data.deviceAccess
      : undefined;
  const shareScope = access ? t("plugins.deviceScope", { workspace: target.workspaceName ?? target.workspaceId }) : "";
  const share = (deviceId: string, name: string, enabled: boolean) => {
    if (!access || stale || !target.online) return;
    void perform(async () => {
      if (
        enabled &&
        !(await overlays.confirm({
          title: t("plugins.deviceConfirm", { title: item.title, device: name }),
          body: shareScope,
          ok: t("plugins.deviceShareAction"),
          focusCancel: true,
          signal: target.session,
        }))
      )
        return;
      if (!active.current || target.session.aborted) return;
      try {
        const receipt = await sendPlugin(target, "plugin.device.access", {
          ...scope,
          digest: item.digest,
          binding: access.binding,
          deviceId,
          enabled,
        });
        if (receipt.installationId !== installationId || receipt.generation !== String(generation))
          throw Error("outcome_unknown");
      } finally {
        // The Host binds every change to the displayed version and the entire list of grants.
        if (active.current) reload((i) => i + 1);
      }
    });
  };
  const copyInstalled = () => {
    if (!draft || !installed || !openDraft || stale) return;
    void perform(async () => {
      const title = `${t("plugins.installedCopy", { n: installed.revision.toLocaleString(locale) })} · ${item.title}`;
      const copy = await sendPlugin(target, "plugin.draft.fork", {
        workspaceId: target.workspaceId,
        draftId: draft.draftId,
        revision: installed.revision,
        title: title.slice(0, 128).replace(/[\uD800-\uDBFF]$/, ""),
        installed: { expectedGeneration: generation, digest: item.digest, sourceDigest: installed.sourceDigest },
      });
      if (
        !copy.draftId ||
        copy.draftId === draft.draftId ||
        copy.revision !== "1" ||
        copy.sourceDigest !== installed.sourceDigest
      )
        throw Error("outcome_unknown");
      if (active.current && !target.editingSession.aborted) openDraft(copy.draftId);
    });
  };
  return (
    <div className="plugin-stack plugin-details">
      {item.origin === "private" ? (
        <div className="plugin-line plugin-caption">
          {installed ? `${t("library.installedTag")} · ${version(installed.revision)}` : t("library.installedTag")}
          <code dir="ltr" title={item.digest}>
            {item.digest.slice(0, 12)}
          </code>
        </div>
      ) : null}
      <SourceProvenance
        provenance={installed?.provenance ?? data.retainedCredit?.provenance}
        adapted={
          installed ? installed.sourceDigest !== installed.provenance?.sourceDigest : !!data.retainedCredit?.adapted
        }
      />
      {data.actionAccess ? (
        <InstalledPermissions actions={data.actionAccess} />
      ) : (
        <div className="plugin-line">
          <span className="plugin-grow">
            {t(item.origin === "private" ? "plugins.permissionsUnavailable" : sourceLabel(data.source))}
            {item.origin !== "private" &&
            target.workspaceName &&
            data.source !== "sample" &&
            data.source !== "state" ? (
              <>
                {" "}
                · <bdi>{target.workspaceName}</bdi>
              </>
            ) : null}
          </span>
          {item.origin === "private" ? <code>{new Intl.ListFormat(locale).format(item.actions)}</code> : null}
        </div>
      )}
      {draft && openDraft ? (
        <div className="plugin-line">
          {canCopy ? (
            <button type="button" className="btn sm" disabled={stale} onClick={copyInstalled}>
              {t("plugins.copyInstalled", { n: installed.revision.toLocaleString(locale) })}
            </button>
          ) : null}
          <button
            type="button"
            className="btn sm"
            disabled={stale}
            onClick={() =>
              draft.agentId
                ? overlays.dialog(
                    () => <PluginDrafts target={target} initial={draft.draftId} agentId={draft.agentId} />,
                    {
                      title: t("plugins.openSourceDraft"),
                    },
                  )
                : openDraft(draft.draftId)
            }
          >
            {!draft.agentId && installed && !canCopy
              ? t("plugins.continueDraft")
              : `${t("plugins.openSourceDraft")} · ${version(draft.latestRevision)}`}
          </button>
          {update?.kind === "registry" && installed ? (
            <InstalledRegistry
              key={JSON.stringify([target.id, installationId, generation, draft.latestRevision, update.entryId])}
              target={target}
              entryId={update.entryId}
              draftId={installationId}
              revision={draft.latestRevision}
              installedDigest={installed.sourceDigest}
              pinned={!!pinned}
              disabled={stale}
              openDraft={openDraft}
            />
          ) : update && update.kind !== "registry" ? (
            <PackageUpdate
              key={JSON.stringify([target.id, installationId, generation, draft.latestRevision, update.kind])}
              target={target}
              installed={{ draftId: draft.draftId, revision: draft.latestRevision, kind: update.kind }}
              disabled={stale}
              commit={(save) => {
                if (stale) return;
                void perform(async () => {
                  if (hasUnsavedSource(target, draft.draftId)) throw Error("draft_conflict");
                  const id = await save();
                  if (active.current && !target.editingSession.aborted && !target.session.aborted)
                    openDraft(id ?? draft.draftId);
                });
              }}
            />
          ) : null}
        </div>
      ) : null}
      {data.installation.dataLocked ? (
        <span role="status" className="plugin-warning">
          {t("plugins.dataLocked")}
        </span>
      ) : null}
      {data.installation.unavailableActions?.length ? (
        <span className="plugin-caption">
          {t("plugins.missingActions")}{" "}
          <bdi>{new Intl.ListFormat(locale).format(data.installation.unavailableActions)}</bdi>
        </span>
      ) : null}
      {access?.devices.length ? (
        <Disclosure variant="section" summary={t("plugins.deviceShare")} bodyClassName="plugin-stack">
          <span className="plugin-caption">{shareScope}</span>
          <WizardToggleList>
            {access.devices.map((device) => {
              const duplicate = access.devices.some((other) => other.id !== device.id && other.name === device.name);
              const name = duplicate ? `${device.name} · ${device.id.slice(-8)}` : device.name;
              return (
                <WizardToggleRow
                  key={device.id}
                  icon="phone"
                  title={name}
                  checked={device.enabled}
                  disabled={stale || !target.online}
                  onChange={(enabled) => share(device.id, name, enabled)}
                />
              );
            })}
          </WizardToggleList>
        </Disclosure>
      ) : null}
      {!storeBuild && target.operator && data.automation ? (
        <Automations
          key={`${target.id}/${generation}/${item.status}`}
          target={target}
          item={item}
          support={data.automation}
          seq={data.seq}
        />
      ) : null}
      <Diagnostics
        key={target.id}
        workspaces={diagnosticWorkspaces}
        data={data}
        target={target}
        loading={snapshot?.id !== refreshId}
        refresh={() => reload((i) => i + 1)}
      />
      {data.storedBytes > 0 ? <StoredBytes bytes={data.storedBytes} /> : null}
      {target.workspaceId !== PLUGIN_HOME && data.privateState ? (
        <Disclosure
          variant="section"
          summary={t("plugins.privateValues")}
          onToggle={(open) => {
            if (open) reload((i) => i + 1);
          }}
        >
          <WorkspaceDataScope target={target} />
          <pre className="plugin-source" dir="ltr">
            {snapshot?.id === refreshId ? JSON.stringify(data.privateState, null, 2) : t("common.loading")}
          </pre>
          {snapshot?.id === refreshId && data.stateKeys ? (
            <div className="plugin-stack">
              <strong>{t("plugins.stateKeys")}</strong>
              {Object.entries(data.stateKeys).map(([name, id]) => (
                <code key={id} dir="ltr">
                  {id} → {name}
                </code>
              ))}
            </div>
          ) : null}
          {snapshot?.id === refreshId && data.preservedState ? (
            <>
              <strong>{t("plugins.preservedState")}</strong>
              <pre className="plugin-source" dir="ltr">
                {JSON.stringify(data.preservedState, null, 2)}
              </pre>
            </>
          ) : null}
          <button type="button" className="btn xs" onClick={() => reload((i) => i + 1)}>
            {t("right.refresh")}
          </button>
        </Disclosure>
      ) : null}
      {data.agents.map((agent) => (
        <div className="plugin-line" key={agent.id}>
          <bdi className="plugin-grow">{agent.name}</bdi>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              confirm(t("plugins.revoke"), agent.name, () =>
                sendPlugin(target, "plugin.permission.revoke", { ...scope, agentId: agent.id }),
              )
            }
          >
            {t("plugins.revoke")}
          </button>
        </div>
      ))}
      {item.origin !== "builtin" &&
        data.history.map((previous) => (
          <div key={previous.generation} className="plugin-line">
            <span className="plugin-grow">
              {previous.draftRevision ? `${version(previous.draftRevision)} · ` : null}
              <code>{previous.digest.slice(0, 12)}</code> ·{" "}
              <bdi>{new Intl.ListFormat(locale).format(previous.actions)}</bdi> ·{" "}
              {t(sourceLabel(previous.source, true))}
              {previous.stateChange ? (
                <span className="plugin-state-changes" dir="auto">
                  {stateChanges(t, previous.stateChange, "restore").join(" · ")}
                </span>
              ) : null}
            </span>
            {previous.rollbackUnavailable ? (
              <span className="plugin-caption">{t("plugins.restoreChanged")}</span>
            ) : canRestore(data, previous) ? (
              <button
                type="button"
                className="btn xs"
                disabled={stale || pinned || item.dataLocked}
                onClick={() => restore(previous, !!draft)}
              >
                {t("plugins.restore")}
              </button>
            ) : null}
          </div>
        ))}
      {item.status === "quarantined" && pinned && data.history.length > 0 ? (
        <span className="plugin-caption">{t("plugins.pinnedRecovery", { action: t("plugins.unpin") })}</span>
      ) : null}
      {item.origin !== "builtin" ? (
        <div className="plugin-line">
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await sendPlugin(target, "plugin.pin", { ...scope, pinned: !pinned });
                refresh();
              })
            }
          >
            {t(pinned ? "plugins.unpin" : "plugins.pin")}
          </button>
          {data.storedBytes > 0 ? (
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() =>
                confirm(t("plugins.deleteData"), t("plugins.irreversible"), () =>
                  sendPlugin(target, "plugin.data.delete", scope),
                )
              }
            >
              {t("plugins.deleteData")}
            </button>
          ) : null}
          {data.storedBytes > 0 && !draft ? (
            <span className="plugin-caption plugin-grow">{t("plugins.retainedDraftRequired")}</span>
          ) : (
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() =>
                confirm(t("plugins.remove"), item.digest.slice(0, 12), () =>
                  sendPlugin(target, "plugin.uninstall", { ...scope, deleteData: false }),
                )
              }
            >
              {t("plugins.remove")}
            </button>
          )}
          {data.storedBytes > 0 ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={busy}
              onClick={() =>
                confirm(t("plugins.removeData"), t("plugins.irreversible"), () =>
                  sendPlugin(target, "plugin.uninstall", { ...scope, deleteData: true }),
                )
              }
            >
              {t("plugins.removeData")}
            </button>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <PluginProblem
          reason={failure}
          refresh={() => {
            clearFailure();
            reload((i) => i + 1);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}
