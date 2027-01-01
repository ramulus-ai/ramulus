import { newCommandId } from "@ramulus/client";
import {
  type CommandDiscovery,
  LibraryAsset,
  LibraryAssets,
  libraryAssetKey,
  type NativeSyncStatus,
  supportsLibraryAsset,
} from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useDialogDismiss, useOverlays } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { WizardFooter, WizardHead, WizardRail, WizardStep } from "../../ui/Wizard.tsx";
import { AgentFilterButton } from "./AgentAssignments.tsx";
import {
  LibraryError,
  LibraryTopChrome,
  type NativeStatusSummary,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySettings,
} from "./shared.tsx";
import { TargetPicker } from "./TargetPicker.tsx";
import { useTargetCatalog } from "./TargetSelection.tsx";
import { rawLibraryId, targetDetails } from "./target-catalog.ts";

type Kind = LibraryAsset["kind"];

function useAssets(workspaceId: string | null, refresh: () => void) {
  const settings = useLibrarySettings();
  const assets = settings.nativeAssets ?? [];
  const mutation = useLibraryMutation(workspaceId);
  async function update(previous: LibraryAsset | undefined, next: LibraryAsset | null) {
    const nativeAssets = assets.filter((asset) => !previous || libraryAssetKey(asset) !== libraryAssetKey(previous));
    if (next) nativeAssets.push(next);
    if (!LibraryAssets.safeParse(nativeAssets).success) return false;
    const ok = await mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: { ...settings, nativeAssets },
    });
    if (ok) refresh();
    return ok;
  }
  return { assets, mutation, update };
}

function CommandImport({
  workspaceId,
  refresh,
  close,
}: {
  workspaceId: string | null;
  refresh: () => void;
  close: () => void;
}) {
  const t = useT();
  const host = useHostStore();
  const { assets, mutation } = useAssets(workspaceId, refresh);
  const catalog = useTargetCatalog(undefined, workspaceId);
  const [scan, setScan] = useState<CommandDiscovery>();
  const [error, setError] = useState(false);
  const [version, setVersion] = useState("");
  const [name, setName] = useState("");
  const [epoch, reload] = useState(0);
  const request = useMemo(() => ({ epoch, workspaceId }), [epoch, workspaceId]);
  const selected = scan?.items.find((item) => item.version === version)?.candidate;
  const draft = selected ? { ...selected, name: name.trim() } : null;
  const duplicate = draft && assets.some((item) => libraryAssetKey(item) === libraryAssetKey(draft));
  const done = () => {
    refresh();
    close();
  };
  useDialogDismiss(() => mutation.busy || !!mutation.problem?.unresolved);
  useEffect(() => {
    const controller = new AbortController();
    setScan(undefined);
    setError(false);
    setVersion("");
    if (!host.client.libraryCommandDiscovery || !mutation.live) {
      setError(true);
      return;
    }
    host.client.libraryCommandDiscovery(request.workspaceId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setScan(result);
      },
      () => {
        if (!controller.signal.aborted) setError(true);
      },
    );
    return () => controller.abort();
  }, [host.client, request, mutation.live]);
  return (
    <div className="lib-config">
      <div className="lib-config-body">
        <p>{t("library.assets.copyHint")}</p>
        {error ? (
          <p role="alert">{t(mutation.live ? "library.assets.unavailable" : "library.offline")}</p>
        ) : !scan ? (
          <p role="status">{t("common.loading")}</p>
        ) : null}
        {scan?.partial ? <p className="notice">{t("library.assets.partial")}</p> : null}
        {scan && !scan.items.length ? <p>{t("library.assets.none")}</p> : null}
        {scan?.items.map((item) => (
          <section className="lib-config-impact" key={item.version}>
            <button
              type="button"
              className="btn lib-import-choice"
              aria-pressed={version === item.version}
              disabled={!item.candidate || mutation.locked}
              onClick={() => {
                setVersion(item.version);
                setName(item.candidate?.name ?? "");
                mutation.clearRejected();
              }}
            >
              <strong>
                {catalog.get(item.executor)?.name ?? item.executor} · {item.file}
              </strong>
              <span>{t(`library.assets.${item.state}`)}</span>
            </button>
            {item.candidate && version === item.version ? (
              <>
                <p>{item.candidate.description}</p>
                {item.candidate.argumentHint ? <code>{item.candidate.argumentHint}</code> : null}
                <pre dir="auto">{item.candidate.text}</pre>
                <label className="field">
                  <span className="lbl">{t("common.name")}</span>
                  <input
                    className="input"
                    maxLength={194}
                    disabled={mutation.locked}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                {duplicate ? <span role="alert">{t("library.assets.rename")}</span> : null}
              </>
            ) : null}
          </section>
        ))}
        <LibraryError mutation={mutation} done={done} />
      </div>
      <div className="dlg-f">
        <button
          type="button"
          className="btn ghost"
          disabled={!mutation.live || mutation.busy || !!mutation.problem?.unresolved}
          onClick={() => {
            mutation.clearRejected();
            reload((n) => n + 1);
          }}
        >
          {t("right.refresh")}
        </button>
        <button
          type="button"
          className="btn"
          disabled={mutation.busy || !!mutation.problem?.unresolved}
          onClick={close}
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={mutation.locked || !!duplicate || !LibraryAsset.safeParse(draft).success}
          onClick={async () => {
            if (
              draft &&
              (await mutation.perform({
                type: "library.importCommand",
                workspaceId,
                version,
                name: draft.name,
                commandId: newCommandId(),
              }))
            )
              done();
          }}
        >
          {t("library.assets.copy")}
        </button>
      </div>
    </div>
  );
}

export function NativeAssets({
  kind,
  nativeStatus,
  onOpenSync,
  refresh,
}: {
  kind: Kind;
  nativeStatus: NativeStatusSummary;
  onOpenSync: (conflict?: boolean) => void;
  refresh: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const { scopeWorkspaceId, isGlobal } = useLibraryScope();
  const { assets, mutation, update } = useAssets(scopeWorkspaceId, refresh);
  const [query, setQuery] = useState("");
  const api = useShell();
  const catalog = useTargetCatalog(nativeStatus.full, scopeWorkspaceId);
  const focused = catalog.get(useUi((s) => s.filter["library:agentFilter"] ?? ""));
  const matches = assets.filter(
    (a) =>
      a.kind === kind &&
      a.workspaceId === (scopeWorkspaceId ? rawLibraryId(scopeWorkspaceId) : null) &&
      a.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const list = focused ? matches.filter((a) => a.executors.includes(focused.id)) : matches;
  const status = nativeStatus.full;
  const supported = !!status?.nativeAssets;
  const remote = !useHostStore().client.libraryNativeStatus;
  const title = t(`library.assets.${kind}`);
  const icon = { command: "term", rule: "read", environment: "sliders" } as const;
  const tone = { command: "jade", rule: "indigo", environment: "amber" } as const;
  const edit = (previous?: LibraryAsset) =>
    overlays.dialog(
      (close) => (
        <AssetEditor
          kind={kind}
          workspaceId={scopeWorkspaceId}
          previous={previous}
          initialAgent={
            focused?.installed &&
            (kind === "environment" || (focused.native?.enabled && (!scopeWorkspaceId || status?.projectSync)))
              ? focused.id
              : undefined
          }
          status={status}
          refresh={refresh}
          close={close}
        />
      ),
      { title, cls: "wiz wide library-editor-dialog" },
    );
  return (
    <section className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
        </div>
        {!remote ? (
          <div className="acts">
            {kind === "command" && status?.supportsCommandDiscovery ? (
              <button
                className="btn"
                type="button"
                disabled={mutation.locked}
                onClick={() =>
                  overlays.dialog(
                    (close) => <CommandImport workspaceId={scopeWorkspaceId} refresh={refresh} close={close} />,
                    { title: t("library.assets.discover"), cls: "wide lib-config-dialog" },
                  )
                }
              >
                {t("library.assets.discover")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary"
              disabled={mutation.locked || !supported}
              onClick={() => edit()}
            >
              <Icon name="plus" cls="xs" />
              {t("wb.add")}
            </button>
          </div>
        ) : null}
      </div>
      <LibraryTopChrome
        agentControls={
          <AgentFilterButton
            catalog={catalog}
            value={focused?.id ?? ""}
            choose={(id) => api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:agentFilter": id } }))}
            entries={matches}
            workspaceId={scopeWorkspaceId}
          />
        }
        query={query}
        onQueryChange={setQuery}
        nativeStatus={nativeStatus}
        onOpenNativeSync={remote || kind === "environment" ? undefined : () => onOpenSync()}
        onOpenBackups={remote || kind === "environment" ? undefined : () => onOpenSync(true)}
      />
      <LibraryError mutation={mutation} done={refresh} />
      {!mutation.live ? (
        <p className="notice">{t("library.offline")}</p>
      ) : remote ? (
        <p className="dim">{t("management.local", { host: api.host.getState().host?.name ?? "" })}</p>
      ) : !status ? (
        <SurfacePending variant="lines" labelKey="library.loading" />
      ) : !supported ? (
        <p role="alert" className="notice">
          {t("library.assets.upgrade")}
        </p>
      ) : null}
      {kind !== "environment" && status && (!status.enabled || (!isGlobal && !status.projectSync)) ? (
        <div role="status" className="notice lib-asset-sync">
          <Icon name="info" cls="sm" />
          <span>{t("library.assets.syncOff")}</span>
          <button type="button" className="btn xs" onClick={() => onOpenSync()}>
            {t("library.nativeSync.tab.sync")}
          </button>
        </div>
      ) : null}
      {!list.length ? (
        supported ? (
          <EmptyState
            surface="doc"
            scene={query ? "search" : "library"}
            title={
              query
                ? t("library.noMatches")
                : focused
                  ? t("library.byAgent.empty", { agent: focused.name })
                  : t("library.emptyTitle", { section: title })
            }
            body={query ? undefined : t(`library.assets.${kind}Help`)}
            actions={
              query || focused ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    query
                      ? setQuery("")
                      : api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:agentFilter": "" } }))
                  }
                >
                  {t("right.clearFilter")}
                </button>
              ) : (
                <button type="button" className="btn primary" disabled={mutation.locked} onClick={() => edit()}>
                  <Icon name="plus" cls="sm" />
                  {t("wb.add")}
                </button>
              )
            }
          />
        ) : null
      ) : (
        <ul className="library-rows">
          {list.map((asset) => {
            const key = libraryAssetKey(asset);
            const result = status?.nativeAssets?.find((record) => record.key === key);
            const summary =
              asset.kind === "environment"
                ? asset.variable
                : asset.kind === "command"
                  ? asset.description || asset.text
                  : asset.paths.join(", ") || asset.text;
            return (
              <li key={key} className={asset.disabled ? "is-paused" : ""}>
                <div className="lib-flat-row">
                  <div className="lib-row-lead">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={!asset.disabled}
                      aria-label={asset.name}
                      className={`switch lib-row-switch${asset.disabled ? "" : " on"}`}
                      disabled={mutation.locked || !supported}
                      onClick={() => void update(asset, { ...asset, disabled: !asset.disabled })}
                    />
                    <button
                      type="button"
                      className="library-entry"
                      onClick={() => edit(asset)}
                      disabled={mutation.locked || !supported}
                    >
                      <span className="lib-item-icon lib-asset-mark" data-tone={tone[kind]} aria-hidden="true">
                        <Icon name={icon[kind]} cls="sm" />
                      </span>
                      <span className="library-entry-copy">
                        <strong>
                          <span className="ell">
                            {kind === "command" ? "/" : ""}
                            {asset.name}
                          </span>
                          {asset.disabled ? (
                            <span className="orch-pill is-warn lib-inline-pill">{t("library.paused")}</span>
                          ) : null}
                        </strong>
                        <small className="ell">{summary.split("\n")[0]}</small>
                      </span>
                    </button>
                  </div>
                  <div className="lib-row-actions">
                    {result?.missingVariable ? (
                      <span className="orch-pill is-warn">{t("library.assets.missing")}</span>
                    ) : null}
                    {kind !== "environment" && !asset.disabled && result ? (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() =>
                          onOpenSync(
                            status?.problems.some((p) => p.nativeAsset?.kind === kind && p.name === asset.name),
                          )
                        }
                      >
                        {t("library.assets.written")} {result.executors.length}/{asset.executors.length}
                      </button>
                    ) : null}
                    <AssetTargets
                      asset={asset}
                      status={status}
                      onChange={(executors) => void update(asset, { ...asset, executors })}
                      disabled={mutation.locked || !supported || asset.disabled}
                      onReview={() => onOpenSync(true)}
                    />

                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("common.delete")}
                      disabled={mutation.locked || !supported}
                      onClick={async () => {
                        if (await overlays.confirm({ title: t("library.remove"), body: asset.name, danger: true }))
                          await update(asset, null);
                      }}
                    >
                      <Icon name="trash" cls="sm" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AssetTargets({
  asset,
  inline = false,
  status,
  onChange,
  disabled,
  onReview,
}: {
  asset: LibraryAsset;
  inline?: boolean;
  status: NativeSyncStatus | null | undefined;
  onChange: (ids: string[]) => void;
  disabled: boolean;
  onReview?: () => void;
}) {
  const t = useT();
  const catalog = useTargetCatalog(status);
  const compatible = [...catalog.values()]
    .filter((agent) =>
      asset.kind === "environment" ? !!agent.launch : !!agent.native && supportsLibraryAsset(asset, agent.id),
    )
    .map((agent) => agent.id);
  const options = Array.from(new Set([...compatible, ...asset.executors]), (executor) => {
    const agent = catalog.get(executor);
    const details = targetDetails(t, agent, undefined, asset.workspaceId, status);
    const problem = status?.problems.find(
      (p) =>
        p.executor === executor &&
        p.name === asset.name &&
        p.nativeAsset?.kind === asset.kind &&
        p.nativeAsset.workspaceId === asset.workspaceId,
    );
    const reason = !compatible.includes(executor)
      ? t("library.delivery.unsupported")
      : asset.kind !== "environment" && (!agent?.native?.enabled || (asset.workspaceId && !status?.projectSync))
        ? t("library.delivery.syncOff")
        : details.reason;
    return {
      ...details,
      label: agent?.name ?? executor,
      executor,
      enabled: asset.executors.includes(executor),
      reason,
      problem: problem ? t("library.nativeSync.tab.conflicts") : undefined,
    };
  });
  const label = t("library.targets", { name: asset.name });
  if (!options.length) return <span className="dim">{t("library.assets.incompatible")}</span>;
  return (
    <TargetPicker
      inline={inline}
      label={label}
      options={options}
      disabled={disabled}
      onReview={onReview}
      onToggle={(id, on) => onChange(on ? [...asset.executors, id] : asset.executors.filter((i) => i !== id))}
      onBatch={(on) => onChange(on ? options.filter((o) => !o.reason).map((o) => o.executor) : [])}
    />
  );
}

function AssetEditor({
  kind,
  workspaceId,
  previous,
  initialAgent,
  status,
  refresh,
  close,
}: {
  kind: Kind;
  workspaceId: string | null;
  previous: LibraryAsset | undefined;
  initialAgent: string | undefined;
  status: NativeSyncStatus | null | undefined;
  refresh: () => void;
  close: () => void;
}) {
  const t = useT();
  const { assets, mutation, update } = useAssets(workspaceId, refresh);
  const [step, setStep] = useState(0);
  const [name, setName] = useState(previous?.name ?? "");
  const [variable, setVariable] = useState(previous?.kind === "environment" ? previous.variable : "RAMULUS_EXPORT_");
  const [text, setText] = useState(previous && previous.kind !== "environment" ? previous.text : "");
  const [hint, setHint] = useState(previous?.kind === "command" ? (previous.argumentHint ?? "") : "");
  const [description, setDescription] = useState(previous?.kind === "command" ? previous.description : "");
  const [paths, setPaths] = useState(previous?.kind === "rule" ? previous.paths.join("\n") : "");
  const [selected, setSelected] = useState(previous?.executors ?? (initialAgent ? [initialAgent] : []));
  const common = { name: name.trim(), workspaceId, disabled: previous?.disabled ?? false, executors: selected };
  const draft: LibraryAsset =
    kind === "environment"
      ? { ...common, kind, variable: variable.trim() }
      : kind === "command"
        ? { ...common, kind, description, text, ...(hint.trim() ? { argumentHint: hint.trim() } : {}) }
        : {
            ...common,
            kind,
            text,
            paths: paths
              .split("\n")
              .map((p) => p.trim())
              .filter(Boolean),
          };
  const excluded = selected.filter((id) => !supportsLibraryAsset(draft, id));
  const current = previous && assets.find((a) => libraryAssetKey(a) === libraryAssetKey(previous));
  const conflict =
    JSON.stringify(current) !== JSON.stringify(previous) ||
    assets.some((a) => a !== current && libraryAssetKey(a) === libraryAssetKey(draft));
  const invalid = !LibraryAsset.safeParse(draft).success || (!current && assets.length >= 256);
  const steps = [
    { id: "asset", label: t(`library.assets.${kind}`) },
    { id: "targets", label: t("library.view.byAgent") },
  ];
  const label = t("library.targets", { name: draft.name });
  return (
    <form
      className="library-editor wiz-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (mutation.locked || invalid || conflict) return;
        if (!step) {
          setStep(1);
          return;
        }
        if (!excluded.length && (await update(previous, draft))) close();
      }}
    >
      <div className="library-editor-body">
        <WizardRail steps={steps} current={step} highest={step} onSelect={setStep} disabled={mutation.locked} />
        <fieldset disabled={mutation.locked}>
          {!step ? (
            <WizardStep stepKey="content">
              <WizardHead title={steps[0]?.label ?? ""} sub={t(`library.assets.${kind}Help`)} />
              <label className="field">
                <span className="lbl">{t("common.name")}</span>
                <input
                  className="input"
                  autoCapitalize="off"
                  autoComplete="off"
                  placeholder={kind === "environment" ? "PROJECT_REGION" : "review-docs"}
                  maxLength={kind === "environment" ? 128 : kind === "command" ? 194 : 64}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              {kind === "environment" ? (
                <label className="field">
                  <span className="lbl">{t("library.assets.source")}</span>
                  <input
                    className="input mono"
                    autoComplete="off"
                    autoCapitalize="off"
                    placeholder="RAMULUS_EXPORT_REGION"
                    maxLength={127}
                    value={variable}
                    onChange={(e) => setVariable(e.target.value)}
                  />
                </label>
              ) : (
                <>
                  {kind === "command" ? (
                    <>
                      <label className="field">
                        <span className="lbl">{t("agents.custom.taglineLabel")}</span>
                        <input
                          className="input"
                          maxLength={512}
                          value={description}
                          onChange={(e) => setDescription(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span className="lbl">{t("library.assets.hint")}</span>
                        <input
                          className="input"
                          maxLength={256}
                          value={hint}
                          onChange={(e) => setHint(e.target.value)}
                        />
                      </label>
                    </>
                  ) : (
                    <label className="field">
                      <span className="lbl">{t("library.assets.paths")}</span>
                      <textarea
                        className="input mono"
                        rows={2}
                        placeholder="src/**/*.ts"
                        value={paths}
                        onChange={(e) => setPaths(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="field">
                    <span className="lbl">{t("library.assets.body")}</span>
                    <textarea
                      className="input mono"
                      maxLength={32768}
                      rows={7}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                    />
                  </label>
                </>
              )}
            </WizardStep>
          ) : (
            <WizardStep stepKey="targets">
              <WizardHead
                title={label}
                sub={kind === "environment" ? t("library.assets.environmentHelp") : t("library.assets.native")}
              />
              <AssetTargets inline asset={draft} status={status} onChange={setSelected} disabled={mutation.locked} />
              {excluded.length ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setSelected((ids) => ids.filter((id) => !excluded.includes(id)))}
                >
                  {t("library.assets.clear")} · {excluded.length}
                </button>
              ) : null}
            </WizardStep>
          )}
        </fieldset>
        {conflict || (invalid && name.trim() && (kind === "environment" ? variable.length > 15 : text.trim())) ? (
          <p className="notice err" role="alert">
            {t("library.assets.invalid")}
          </p>
        ) : null}
        <LibraryError
          mutation={mutation}
          done={() => {
            refresh();
            close();
          }}
        />
      </div>
      <WizardFooter
        stepLabel={`${step + 1} / 2`}
        onCancel={close}
        onBack={step ? () => setStep(0) : undefined}
        primaryType="submit"
        primaryArrow={!step}
        primaryLabel={step ? t("common.save") : t("wizard.next")}
        primaryDisabled={mutation.locked || invalid || conflict || (!!step && !!excluded.length)}
      />
    </form>
  );
}
