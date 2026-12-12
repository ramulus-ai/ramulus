// Pet Settings: streamlined two-scope configuration (This Pet & Host Defaults) reusing
// shared `<PermissionModeCards>`, `<PetExecutorSettings>`, and `<Disclosure>` with zero duplicate controls.
import "./pet-dest-styles.ts";
import type {
  ComposioStatus,
  HostPetDefaults,
  McpHealthReport,
  PermissionMode,
  PetBackdropPreset,
  PetDefaultWorkspacePolicy,
  PetInstanceConfig,
  PetLibraryBinding,
  PetRef,
  PetWorkspaceAccess,
} from "@ramulus/core";
import { getPetColorway, PET_TONE_PRESETS } from "@ramulus/pet";
import { type ChangeEvent, type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ComposioLoginWizard } from "../destinations/library/ConnectorsPanel.tsx";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { confirmHostFullAccess, permissionHostKey } from "../model/host-permission-settings.ts";
import { formatWorkspacePath } from "../model/tree.ts";
import type { DesktopKeepAwakeMode } from "../platform.ts";
import { copyClientText, openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/lazy-chunk.tsx";
import { RemoteDirBrowser } from "../ui/RemoteDirBrowser.tsx";
import { ServiceBrandIcon } from "../ui/ServiceBrandIcon.tsx";
import { SessionIdBadge } from "../workbench/EntityIdChip.tsx";
import { PermissionModeCards } from "../workbench/PermPicker.tsx";
import { resolvePetDisplayStatus } from "./display-status.ts";
import { PetAvatar } from "./PetAvatar.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import { PetExecutorSettings } from "./PetExecutorSettings.tsx";
import { PinStarIcon } from "./PetList.tsx";
import { PET_BACKDROP_PRESETS, usePetBackdrop } from "./pet-backdrop.ts";
import {
  rawPetId,
  resolvePetFromList,
  usePetActions,
  usePetSlice,
  usePetSummary,
  usePetsDirectory,
  usePetTurns,
  useSelectedPetConfig,
} from "./use-pet.ts";

const KEEP_AWAKE_MODES: readonly DesktopKeepAwakeMode[] = ["off", "prevent_sleep", "prevent_lock"];
const PET_KEEP_AWAKE_CACHE = new WeakMap<object, DesktopKeepAwakeMode>();

interface RuleDraftItem {
  id: number;
  text: string;
}

export interface PetSettingsViewProps {
  petRef?: PetRef | null;
}

export function PetSettingsView({ petRef }: PetSettingsViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  const locale = useLocale();

  const { allPets, primaryPet } = usePetsDirectory();
  const summaryState = usePetSummary(petRef);
  const pet = summaryState.pet ?? resolvePetFromList(allPets, petRef, primaryPet?.petId) ?? null;
  const petId = pet?.petId ?? (petRef ? rawPetId(petRef.petId) : null);

  const { config, loading, error: configError, refresh } = useSelectedPetConfig(petId);
  const livePhase = usePetSlice(petId, (s) => (petId ? (s.petPhases?.[petId] ?? null) : null));
  const { turns } = usePetTurns(petId, 8);
  const {
    openStudio,
    openFile,
    openPanel,
    setView,
    configure,
    togglePin,
    setPrimary,
    resetSession,
    pausePet,
    resumePet,
    archivePet,
    deletePet,
    bindDirectory,
    unbindDirectory,
    grantWorkspace,
    updateHostDefaults,
  } = usePetActions();

  const [scope, setScope] = useState<"pet" | "host">("pet");
  const [showRelocate, setShowRelocate] = useState(false);
  const [relocateDraft, setRelocateDraft] = useState(() => config?.workspacePath ?? "");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const backdrop = usePetBackdrop(petId ?? "", config?.appearance.backdropPreset ?? "none");

  const nextRuleId = useRef(1);
  const [nameDraft, setNameDraft] = useState(() => config?.persona.name ?? "");
  const [toneDraft, setToneDraft] = useState(() => config?.persona.tone ?? "");
  const [greetingDraft, setGreetingDraft] = useState(() => config?.persona.greeting ?? "");
  const [rulesDraft, setRulesDraft] = useState<RuleDraftItem[]>(() =>
    (config?.persona.rules ?? []).map((text) => ({
      id: nextRuleId.current++,
      text,
    })),
  );
  const [newRuleText, setNewRuleText] = useState("");
  const syncedConfigRef = useRef(config);

  useEffect(() => {
    if (!config || syncedConfigRef.current === config) return;
    syncedConfigRef.current = config;
    setNameDraft(config.persona.name ?? "");
    setToneDraft(config.persona.tone ?? "");
    setGreetingDraft(config.persona.greeting ?? "");
    setRulesDraft(
      config.persona.rules.map((text) => ({
        id: nextRuleId.current++,
        text,
      })),
    );
    setNewRuleText("");
    setRelocateDraft(config.workspacePath ?? "");
  }, [config]);

  const directory = api.host.directory;
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === pet?.hostId));
  const hostDefaults = useHostTree((s) =>
    source && directory?.hostState ? (directory.hostState(source.key)?.petDefaults ?? null) : s.petDefaults,
  );
  const executors = useHostTree((s) => (source && directory ? directory.executors(source.key) : s.executors));
  const workspaces = useHostTree((s) => s.workspaces);

  const hostWorkspaces = useMemo(
    () =>
      pet
        ? workspaces.filter((ws) => (!ws.hostId || ws.hostId === pet.hostId) && !ws.archived && !ws.unavailable)
        : workspaces.filter((ws) => !ws.archived && !ws.unavailable),
    [pet, workspaces],
  );

  const workspace =
    workspaces.find((ws) => ws.hostId === pet?.hostId && ws.path === config?.workspacePath && !ws.archived) ??
    hostWorkspaces[0];

  const grantableWorkspaces = useMemo(() => hostWorkspaces.filter((ws) => ws.role !== "pet"), [hostWorkspaces]);
  const wsGrantById = useMemo(() => {
    const map = new Map<string, PetWorkspaceAccess>();
    for (const g of config?.workspaceGrants ?? []) {
      if (g.scopeKind === "workspace") map.set(g.scopeId, g.access);
    }
    return map;
  }, [config?.workspaceGrants]);

  if (!pet) return null;

  const hostOnline = source ? source.enabled && source.connection === "live" : conn.online;
  const colorway = getPetColorway(pet.appearance.speciesId, pet.appearance.colorwayId);
  const tintColor = pet.appearance.customCoatColor ?? colorway.palette.coat;
  const activeTurn = turns.find((item) => item.status === "running" || item.status === "queued") ?? null;
  const effectivePhase =
    livePhase ??
    (activeTurn
      ? {
          type: "pet.phase" as const,
          petId: pet.petId,
          turnId: activeTurn.turnId,
          phase: activeTurn.status === "queued" ? ("queued" as const) : ("thinking" as const),
          startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
        }
      : null);
  const displayStatus = resolvePetDisplayStatus(pet, { phase: effectivePhase, online: hostOnline });

  const saveOutcome = async (promise: Promise<{ error?: string | null }>, toastMessage?: string) => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await promise;
      if (res.error) {
        setErrorMsg(res.error);
      } else {
        api.overlays.toast(toastMessage ?? t("pet.rules.saved"), { kind: "ok" });
        await refresh();
      }
    } catch (error) {
      setErrorMsg(formatUserError(error, t));
    } finally {
      setSaving(false);
    }
  };

  const confirmFullAccess = (scopeKey: string) =>
    confirmHostFullAccess(api, t, permissionHostKey(api.host, { hostId: pet?.hostId ?? null }), scopeKey);

  const permOverride = config?.permissionMode ?? null;
  const effectivePerm: PermissionMode = permOverride ?? hostDefaults?.permissionMode ?? "ask";
  const defaultWsPolicy: PetDefaultWorkspacePolicy = hostDefaults?.defaultWorkspacePolicy ?? "readonly_all";
  const activeBackdropPreset: PetBackdropPreset = config?.appearance.backdropPreset ?? "none";
  const activeBackdropEntry = PET_BACKDROP_PRESETS.find((p) => p.id === activeBackdropPreset);

  const handleSetWorkspaceGrant = async (workspaceId: string, access: PetWorkspaceAccess | null) => {
    if (saving || !hostOnline || !pet) return;
    await saveOutcome(
      grantWorkspace(
        rawPetId(pet.petId),
        { scopeKind: "workspace", scopeId: workspaceId, access },
        { hostId: pet.hostId },
      ),
    );
  };

  const handleBulkWorkspaceGrants = async (access: PetWorkspaceAccess | null) => {
    if (saving || !hostOnline || !pet || grantableWorkspaces.length === 0) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      for (const ws of grantableWorkspaces) {
        const cur = wsGrantById.get(ws.id) ?? null;
        if (cur === access) continue;
        const res = await grantWorkspace(
          rawPetId(pet.petId),
          { scopeKind: "workspace", scopeId: ws.id, access },
          { hostId: pet.hostId },
        );
        if (res.error) {
          setErrorMsg(res.error);
          return;
        }
      }
      api.overlays.toast(t("pet.rules.saved"), { kind: "ok" });
      await refresh();
    } catch (error) {
      setErrorMsg(formatUserError(error, t));
    } finally {
      setSaving(false);
    }
  };

  const handleSelectPetPerm = async (mode: PermissionMode) => {
    if (saving || !hostOnline) return;
    if (mode === "full" && effectivePerm !== "full") {
      const ok = await confirmFullAccess(`pet:${rawPetId(pet.petId)}`);
      if (!ok) return;
    }
    await saveOutcome(configure(pet.petId, { permissionMode: mode }));
  };

  const handleWallpaperPick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !pet) return;
    try {
      await backdrop.setCustomImage(file);
      await saveOutcome(configure(pet.petId, { appearance: { backdropPreset: "custom" } }), t("pet.backdrop.saved"));
    } catch (err) {
      setErrorMsg(formatUserError(err, t));
    }
  };

  const normalizedRules = rulesDraft.map((item) => item.text.trim()).filter(Boolean);
  const personaDirty = Boolean(
    config &&
      (nameDraft.trim() !== (config.persona.name ?? "").trim() ||
        toneDraft.trim() !== (config.persona.tone ?? "").trim() ||
        greetingDraft.trim() !== (config.persona.greeting ?? "").trim() ||
        normalizedRules.length !== config.persona.rules.length ||
        normalizedRules.some((r, idx) => r !== config.persona.rules[idx])),
  );

  const addRule = () => {
    const clean = newRuleText.trim();
    if (!clean) return;
    setRulesDraft((prev) => [...prev, { id: nextRuleId.current++, text: clean }]);
    setNewRuleText("");
  };

  const discardPersonaChanges = () => {
    if (!config) return;
    setNameDraft(config.persona.name ?? "");
    setToneDraft(config.persona.tone ?? "");
    setGreetingDraft(config.persona.greeting ?? "");
    setRulesDraft(config.persona.rules.map((text) => ({ id: nextRuleId.current++, text })));
    setNewRuleText("");
  };

  const executorSettings = (
    <PetExecutorSettings
      key={`${pet.petId}:${scope}`}
      defaults={hostDefaults}
      config={scope === "pet" ? config : null}
      executors={executors}
      workspaceId={workspace?.id ?? ""}
      disabled={saving || !hostOnline || (scope === "pet" && !config)}
      onSave={(role, spec) => {
        if (scope === "pet") {
          return saveOutcome(
            configure(rawPetId(pet.petId), role === "main" ? { mainExec: spec } : { workerExec: spec }, {
              hostId: pet.hostId,
            }),
          );
        }
        const { executor, model, effort } = spec;
        return saveOutcome(
          updateHostDefaults(
            role === "main"
              ? { mainExecutor: executor, mainModel: model, mainEffort: effort }
              : { workerExecutor: executor, workerModel: model, workerEffort: effort },
            pet.hostId,
          ),
        );
      }}
    />
  );

  return (
    <div className="pet-doc-scroll">
      <div className="pet-doc pet-cfg-page">
        {!conn.online ? (
          <PetOfflineBanner message={conn.tipText || conn.statusText || t("pet.hostOfflineBanner")} />
        ) : null}

        <header className="pet-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="gear" cls="xs" />
              <span>{t("pet.view.settings")}</span>
            </div>
            <h1>{t("pet.settings")}</h1>
            <p className="lead">{t("pet.cfg.lead")}</p>
          </div>
          <div className="pet-page-head-acts">
            <fieldset className="seg" aria-label={t("pet.settings")}>
              <button type="button" aria-pressed={scope === "pet"} onClick={() => setScope("pet")}>
                {t("pet.cfg.scopePetShort")} · {pet.name}
              </button>
              <button type="button" aria-pressed={scope === "host"} onClick={() => setScope("host")}>
                {t("pet.cfg.scopeHostShort")}
              </button>
            </fieldset>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {scope === "pet" && !config ? (
          configError ? (
            <div className="notice err" role="alert">
              <span>{configError}</span>
              <button type="button" className="btn xs ghost" onClick={() => void refresh()}>
                {t("common.retry")}
              </button>
            </div>
          ) : (
            <SurfacePending />
          )
        ) : scope === "pet" ? (
          <>
            {/* 1. Companion Hero Card */}
            <section className="pet-card pet-cfg-hero" style={{ "--pet-tint": tintColor } as CSSProperties}>
              <div className="pet-cfg-look-left">
                <span className="pet-cfg-hero-av">
                  <PetAvatar appearance={pet.appearance} state={displayStatus.pose} size={52} />
                </span>
                <div className="pet-cfg-hero-copy">
                  <div className="pet-cfg-look-title">
                    <b>{pet.name}</b>
                    {pet.isPrimary ? <span className="pet-primary-pill">{t("pet.primary.badge")}</span> : null}
                    <span className="pet-status-pill" data-status={pet.status}>
                      {t(displayStatus.labelKey, displayStatus.labelValues)}
                    </span>
                  </div>
                  <p className="pet-cfg-hero-sub">{t("pet.studio.lead")}</p>
                </div>
              </div>
              <div className="pet-cfg-hero-acts">
                <button
                  type="button"
                  className={`btn sm${pet.pinned ? "" : " ghost"}`}
                  disabled={saving || !hostOnline}
                  aria-pressed={pet.pinned}
                  onClick={() => void saveOutcome(togglePin(pet.petId, !pet.pinned))}
                >
                  <PinStarIcon filled={pet.pinned} size={13} />
                  <span>{t(pet.pinned ? "pet.list.unpin" : "pet.list.pin")}</span>
                </button>
                <button type="button" className="btn sm primary" onClick={() => openStudio(pet.petId)}>
                  <Icon name="palette" cls="xs" />
                  <span>{t("pet.cfg.openStudio")}</span>
                </button>
              </div>
            </section>

            {/* 2. Identity & Persona (SOUL.md) + Collapsible Backdrop */}
            <section className="pet-card pet-cfg-section">
              <div className="pet-section-head">
                <div className="pet-cfg-sec-title">
                  <span className="pet-cfg-sec-ic" aria-hidden="true">
                    <Icon name="sparkles" cls="xs" />
                  </span>
                  <h2>{t("pet.rules.identity")}</h2>
                </div>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => openFile("SOUL.md", { petId: pet.petId })}
                >
                  <Icon name="file" cls="xs" />
                  <span>SOUL.md</span>
                </button>
              </div>

              <div className="pet-cfg-form-grid">
                <label className="pet-cfg-field">
                  <span className="pet-cfg-label">{t("pet.studio.nameLabel")}</span>
                  <input className="input" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} />
                </label>

                <label className="pet-cfg-field">
                  <span className="pet-cfg-label">{t("pet.rules.tone")}</span>
                  <input className="input" value={toneDraft} onChange={(e) => setToneDraft(e.target.value)} />
                </label>
              </div>

              <div className="pet-cfg-presets">
                <span className="pet-cfg-preset-label">{t("pet.rules.tonePresets")}</span>
                <div className="pet-cfg-preset-chips">
                  {PET_TONE_PRESETS.map((preset) => {
                    const presetTone = preset.tone[locale];
                    const active = toneDraft.trim() === presetTone;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className="pet-cfg-preset-chip"
                        aria-pressed={active}
                        onClick={() => setToneDraft(presetTone)}
                      >
                        <b>{preset.label[locale]}</b>
                        <span>{presetTone}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="pet-cfg-field">
                <span className="pet-cfg-label">{t("pet.rules.greeting")}</span>
                <textarea
                  className="input"
                  rows={2}
                  value={greetingDraft}
                  onChange={(e) => setGreetingDraft(e.target.value)}
                />
              </label>

              <div className="pet-cfg-field">
                <div className="pet-cfg-field-head">
                  <span className="pet-cfg-label">{t("pet.rules.permanent")}</span>
                  <span className="pet-cfg-hint">{t("pet.rules.sourceNote")}</span>
                </div>
                <div className="pet-rule-list">
                  {rulesDraft.map((rule) => (
                    <div key={rule.id} className="pet-rule-item">
                      <span className="pet-rule-bullet" aria-hidden="true" />
                      <input
                        className="input pet-rule-input"
                        value={rule.text}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setRulesDraft((prev) =>
                            prev.map((item) => (item.id === rule.id ? { ...item, text: nextVal } : item)),
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="ibtn xs"
                        aria-label={t("pet.cfg.removeRule")}
                        title={t("pet.cfg.removeRule")}
                        onClick={() => setRulesDraft((prev) => prev.filter((item) => item.id !== rule.id))}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  ))}
                  <div className="pet-rule-add">
                    <input
                      className="input"
                      placeholder={t("pet.rules.placeholder")}
                      value={newRuleText}
                      onChange={(e) => setNewRuleText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addRule();
                        }
                      }}
                    />
                    <button type="button" className="btn sm" disabled={!newRuleText.trim()} onClick={addRule}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("pet.rules.add")}</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="pet-cfg-savebar">
                {personaDirty ? <span className="pet-cfg-dirty-pill">{t("pet.rules.dirty")}</span> : <span />}
                <div className="pet-cfg-savebar-acts">
                  {personaDirty ? (
                    <button type="button" className="btn sm ghost" disabled={saving} onClick={discardPersonaChanges}>
                      {t("pet.cfg.resetChanges")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={saving || loading || !personaDirty}
                    onClick={() =>
                      void saveOutcome(
                        configure(pet.petId, {
                          persona: {
                            name: nameDraft.trim() || pet.name,
                            tone: toneDraft.trim(),
                            greeting: greetingDraft.trim(),
                            rules: normalizedRules,
                          },
                        }),
                      )
                    }
                  >
                    {t("common.save")}
                  </button>
                </div>
              </div>

              <Disclosure
                variant="card"
                summary={
                  <span className="pet-cfg-disc-summary">
                    <span>{t("pet.backdrop.sectionTitle")}</span>
                    {activeBackdropEntry ? (
                      <span className="pill">{t(activeBackdropEntry.labelKey as never)}</span>
                    ) : null}
                  </span>
                }
              >
                <div className="pet-cfg-backdrop-inner">
                  <input
                    ref={wallpaperInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={(e) => void handleWallpaperPick(e)}
                  />
                  <fieldset className="pet-backdrop-grid" aria-label={t("pet.backdrop.sectionTitle")}>
                    {PET_BACKDROP_PRESETS.map((preset) => {
                      const selected = activeBackdropPreset === preset.id;
                      const isCustom = preset.id === "custom";
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={selected}
                          className={`pet-backdrop-card${selected ? " is-selected" : ""}`}
                          disabled={saving || !hostOnline}
                          onClick={() => {
                            if (isCustom && !backdrop.customUrl) {
                              wallpaperInputRef.current?.click();
                              return;
                            }
                            void saveOutcome(
                              configure(pet.petId, { appearance: { backdropPreset: preset.id } }),
                              t("pet.backdrop.saved"),
                            );
                          }}
                        >
                          <span
                            className="pet-backdrop-swatch"
                            data-preset={preset.id}
                            style={
                              isCustom && backdrop.customUrl
                                ? ({
                                    backgroundImage: `url(${backdrop.customUrl})`,
                                    backgroundSize: "cover",
                                  } as CSSProperties)
                                : undefined
                            }
                            aria-hidden="true"
                          >
                            {isCustom && !backdrop.customUrl ? <Icon name="camera" cls="sm" /> : null}
                          </span>
                          <span className="pet-backdrop-label ell">{t(preset.labelKey as never)}</span>
                        </button>
                      );
                    })}
                  </fieldset>
                  <div className="pet-cfg-head-btns">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={saving || !hostOnline}
                      onClick={() => wallpaperInputRef.current?.click()}
                    >
                      <Icon name="camera" cls="xs" />
                      <span>{t("pet.backdrop.upload")}</span>
                    </button>
                    {activeBackdropPreset === "custom" ? (
                      <button
                        type="button"
                        className="btn xs ghost danger"
                        disabled={saving || !hostOnline}
                        onClick={async () => {
                          await backdrop.clearCustomImage();
                          await saveOutcome(configure(pet.petId, { appearance: { backdropPreset: "none" } }));
                        }}
                      >
                        {t("pet.backdrop.clearCustom")}
                      </button>
                    ) : null}
                  </div>
                  {activeBackdropPreset === "custom" && backdrop.customUrl ? (
                    <div className="pet-backdrop-sliders">
                      <label className="pet-backdrop-slider-row">
                        <span className="pet-cfg-label">{t("pet.backdrop.opacity")}</span>
                        <input
                          type="range"
                          min={12}
                          max={65}
                          value={Math.round(backdrop.style.opacity * 100)}
                          onChange={(e) =>
                            backdrop.setStyle({
                              ...backdrop.style,
                              opacity: Number(e.target.value) / 100,
                            })
                          }
                        />
                        <span className="num dim">{Math.round(backdrop.style.opacity * 100)}%</span>
                      </label>
                      <label className="pet-backdrop-slider-row">
                        <span className="pet-cfg-label">{t("pet.backdrop.blur")}</span>
                        <input
                          type="range"
                          min={0}
                          max={18}
                          value={Math.round(backdrop.style.blur)}
                          onChange={(e) =>
                            backdrop.setStyle({
                              ...backdrop.style,
                              blur: Number(e.target.value),
                            })
                          }
                        />
                        <span className="num dim">{Math.round(backdrop.style.blur)}px</span>
                      </label>
                    </div>
                  ) : null}
                </div>
              </Disclosure>
            </section>

            {/* 3. Model, Unified Execution Permission, Session & Directory */}
            <section className="pet-card pet-cfg-section">
              <div className="pet-section-head">
                <div className="pet-cfg-sec-title">
                  <span className="pet-cfg-sec-ic" aria-hidden="true">
                    <Icon name="agent" cls="xs" />
                  </span>
                  <h2>{t("pet.cfg.executors")}</h2>
                </div>
                <button type="button" className="btn xs ghost" onClick={() => api.openSettings("permissions")}>
                  <Icon name="shield" cls="xs" />
                  <span>{t("perm.menu.openSettings")}</span>
                </button>
              </div>

              <div className="pet-cfg-rows">
                {executorSettings}

                <div className="pet-cfg-perm-block">
                  <div className="pet-cfg-perm-head">
                    <div className="pet-cfg-copy">
                      <b>
                        {t("pet.cfg.permission")}
                        <span className={`pet-inherit-badge${permOverride ? " is-overridden" : ""}`}>
                          {permOverride ? t("set.pet.scopePerPet") : t("set.pet.inheritHost")}
                        </span>
                      </b>
                    </div>
                    {permOverride ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={saving || !hostOnline}
                        onClick={() => void saveOutcome(configure(pet.petId, { permissionMode: null }))}
                      >
                        <Icon name="reset" cls="xs" />
                        <span>{t("set.pet.inheritHost")}</span>
                      </button>
                    ) : null}
                  </div>
                  <PermissionModeCards
                    value={effectivePerm}
                    label={t("pet.cfg.permission")}
                    disabled={saving || !hostOnline}
                    onSelect={(mode) => void handleSelectPetPerm(mode)}
                  />
                </div>

                {/* One-click Workspace Access Scope */}
                <div className="pet-cfg-perm-block">
                  <div className="pet-cfg-perm-head">
                    <div className="pet-cfg-copy">
                      <b>
                        {t("pet.wsAccess.title")}
                        <span
                          className={`pet-inherit-badge${defaultWsPolicy === "all_workspaces" ? " is-overridden" : ""}`}
                        >
                          {t(`pet.wsPolicy.${defaultWsPolicy}`)}
                        </span>
                      </b>
                      <span>{t(`pet.wsPolicy.${defaultWsPolicy}.desc`)}</span>
                    </div>
                    <div className="pet-cfg-head-btns">
                      {defaultWsPolicy !== "all_workspaces" ? (
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={saving || !hostOnline}
                          onClick={() =>
                            void saveOutcome(
                              updateHostDefaults({ defaultWorkspacePolicy: "all_workspaces" }, pet.hostId),
                            )
                          }
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("pet.wsAccess.allowAllOneClick")}</span>
                        </button>
                      ) : null}
                      <button type="button" className="btn xs ghost" onClick={() => setScope("host")}>
                        <span>{t("pet.cfg.scopeHostShort")}</span>
                      </button>
                    </div>
                  </div>
                  {grantableWorkspaces.length > 0 ? (
                    <Disclosure
                      variant="card"
                      open={defaultWsPolicy !== "all_workspaces" && grantableWorkspaces.length <= 5 ? true : undefined}
                      summary={
                        <span className="pet-cfg-disc-summary">
                          <span>{t("pet.wsAccess.perWorkspaceTitle")}</span>
                          <span className="pill">
                            {wsGrantById.size > 0
                              ? t("pet.wsAccess.overrideCount", { n: wsGrantById.size })
                              : t("pet.wsAccess.followingDefault")}
                          </span>
                        </span>
                      }
                    >
                      <div className="pet-ws-access-inner">
                        <div className="pet-ws-access-bar">
                          <span className="pet-cfg-hint">{t("pet.wsAccess.perWorkspaceHint")}</span>
                          <div className="pet-cfg-head-btns">
                            <button
                              type="button"
                              className="btn xs"
                              disabled={saving || !hostOnline}
                              onClick={() => void handleBulkWorkspaceGrants("workspace")}
                            >
                              {t("pet.wsAccess.grantAllWorkspaces")}
                            </button>
                            {wsGrantById.size > 0 ? (
                              <button
                                type="button"
                                className="btn xs ghost"
                                disabled={saving || !hostOnline}
                                onClick={() => void handleBulkWorkspaceGrants(null)}
                              >
                                {t("pet.wsAccess.resetAll")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                        <div className="pet-ws-access-list">
                          {grantableWorkspaces.map((ws) => {
                            const explicit = wsGrantById.get(ws.id) ?? null;
                            return (
                              <div key={ws.id} className="pet-ws-access-row">
                                <div className="pet-ws-access-meta">
                                  <Icon name="folder" cls="xs" />
                                  <b className="ell">{ws.name}</b>
                                </div>
                                <fieldset className="seg sm" aria-label={ws.name}>
                                  <button
                                    type="button"
                                    disabled={saving || !hostOnline}
                                    aria-pressed={explicit === null}
                                    onClick={() => void handleSetWorkspaceGrant(ws.id, null)}
                                  >
                                    {t("pet.wsAccess.inherit")}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={saving || !hostOnline}
                                    aria-pressed={explicit === "read-only"}
                                    onClick={() => void handleSetWorkspaceGrant(ws.id, "read-only")}
                                  >
                                    {t("pet.grant.readonly")}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={saving || !hostOnline}
                                    aria-pressed={explicit === "workspace"}
                                    onClick={() => void handleSetWorkspaceGrant(ws.id, "workspace")}
                                  >
                                    {t("pet.grant.workspace")}
                                  </button>
                                </fieldset>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </Disclosure>
                  ) : null}
                </div>

                <div className="pet-cfg-row is-wrap">
                  <div className="pet-cfg-copy">
                    <b>
                      {t("pet.session.title")}
                      <span className={`pet-inherit-badge${config?.nativeRef ? " is-overridden" : ""}`}>
                        {config?.nativeRef ? t("pet.session.resumable") : t("pet.session.fresh")}
                      </span>
                    </b>
                    <span>{t("pet.session.desc")}</span>
                    {config?.nativeRef ? (
                      <div className="pet-session-badge-row" style={{ marginTop: 6 }}>
                        <SessionIdBadge
                          executor={config.nativeRef.executor}
                          nativeId={config.nativeRef.nativeId}
                          active
                        />
                      </div>
                    ) : null}
                  </div>
                  <div className="pet-cfg-ctl">
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={saving || !hostOnline || (!config?.nativeRef && pet.nativeSessionState === "dormant")}
                      onClick={() => void saveOutcome(resetSession(pet.petId), t("pet.session.resetDone"))}
                    >
                      <Icon name="reload" cls="xs" />
                      <span>{t("pet.session.reset")}</span>
                    </button>
                  </div>
                </div>

                {pet.status === "workspace_unavailable" ? (
                  <div className="pet-unavailable-banner" style={{ margin: 0 }}>
                    <div className="pet-unavailable-copy">
                      <b>{t("pet.dir.unavailableTitle")}</b>
                      <span>{t("pet.dir.unavailableBody")}</span>
                    </div>
                    <button type="button" className="btn sm primary" onClick={() => setShowRelocate(true)}>
                      {t("pet.dir.rebind")}
                    </button>
                  </div>
                ) : null}

                <div className="pet-cfg-row is-wrap">
                  <div className="pet-cfg-copy">
                    <b>{t("pet.dir.path")}</b>
                    <span className="mono pet-cfg-path-val">
                      {config?.workspacePath ? formatWorkspacePath(config.workspacePath) || config.workspacePath : "-"}
                    </span>
                  </div>
                  <div className="pet-cfg-ctl">
                    {config?.workspacePath ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => {
                          void copyClientText(config.workspacePath, api.platform).then((ok) => {
                            if (ok) api.overlays.toast(t("pet.cfg.pathCopied"), { kind: "ok" });
                          });
                        }}
                      >
                        <Icon name="copy" cls="xs" />
                        <span>{t("common.copy")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => {
                        openPanel("files");
                        api.setRight(true);
                      }}
                    >
                      <Icon name="folder" cls="xs" />
                      <span>{t("pet.panel.files")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={() => setShowRelocate((v) => !v)}
                    >
                      <Icon name="folderOpen" cls="xs" />
                      <span>{config?.isCustomDirectory ? t("pet.dir.rebind") : t("pet.dir.bind")}</span>
                    </button>
                    {config?.isCustomDirectory ? (
                      <button
                        type="button"
                        className="btn sm danger ghost"
                        disabled={saving || !hostOnline}
                        onClick={async () => {
                          const ok = await api.overlays.confirm({
                            title: t("pet.dir.unbindConfirm"),
                            body: t("pet.dir.unbindBody"),
                            ok: t("pet.dir.unbind"),
                            danger: true,
                          });
                          if (ok) void saveOutcome(unbindDirectory(pet.petId));
                        }}
                      >
                        {t("pet.dir.unbind")}
                      </button>
                    ) : null}
                  </div>
                </div>

                {showRelocate ? (
                  <div className="pet-card is-subtle">
                    <RemoteDirBrowser
                      client={api.host.client}
                      value={relocateDraft}
                      onChange={setRelocateDraft}
                      onSelect={(dirPath) => {
                        setShowRelocate(false);
                        void saveOutcome(bindDirectory(pet.petId, dirPath));
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </section>

            {/* Connected Apps, MCP & Skills */}
            <PetCapabilitiesSection
              scope="pet"
              petName={pet.name}
              config={config}
              defaults={hostDefaults}
              disabled={saving || !hostOnline}
              onSavePetBindings={(bindings) =>
                void saveOutcome(configure(rawPetId(pet.petId), { libraryBindings: bindings }, { hostId: pet.hostId }))
              }
              onSaveHostBindings={(bindings) =>
                void saveOutcome(updateHostDefaults({ libraryBindings: bindings }, pet.hostId))
              }
              onOpenMarket={(cat) => {
                api.ui.getState().set((s) => ({ filter: { ...s.filter, "pet:marketCategory": cat } }));
                setView("market", { petId: pet.petId });
              }}
            />

            {/* 4. Lifecycle */}
            <section className="pet-card pet-cfg-section">
              <div className="pet-section-head">
                <div className="pet-cfg-sec-title">
                  <span className="pet-cfg-sec-ic" aria-hidden="true">
                    <Icon name="sliders" cls="xs" />
                  </span>
                  <h2>{t("pet.cfg.lifecycle")}</h2>
                </div>
              </div>
              <div className="pet-cfg-rows">
                {!pet.isPrimary && pet.status !== "archived" ? (
                  <div className="pet-cfg-row">
                    <div className="pet-cfg-copy">
                      <b>{t("pet.primary.set")}</b>
                      <span>{t("pet.cfg.primaryDesc")}</span>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={async () => {
                        const ok = await api.overlays.confirm({
                          title: t("pet.primary.transferConfirm", { name: pet.name }),
                          body: t("pet.primary.transferBody"),
                          ok: t("pet.primary.set"),
                        });
                        if (ok) void saveOutcome(setPrimary(pet.petId));
                      }}
                    >
                      <Icon name="spark" cls="xs" />
                      <span>{t("pet.primary.set")}</span>
                    </button>
                  </div>
                ) : null}

                <div className="pet-cfg-row">
                  <div className="pet-cfg-copy">
                    <b>{pet.status === "paused" ? t("pet.cfg.resumeAction") : t("pet.cfg.pauseAction")}</b>
                    <span>{pet.status === "paused" ? t("pet.cfg.resumeDesc") : t("pet.cfg.pauseDesc")}</span>
                  </div>
                  {pet.status === "paused" ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={saving || !hostOnline}
                      onClick={() => void saveOutcome(resumePet(pet.petId))}
                    >
                      <Icon name="play" cls="xs" />
                      <span>{t("pet.cfg.resumeAction")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={() => void saveOutcome(pausePet(pet.petId))}
                    >
                      <Icon name="pause" cls="xs" />
                      <span>{t("pet.cfg.pauseAction")}</span>
                    </button>
                  )}
                </div>

                <div className="pet-cfg-row">
                  <div className="pet-cfg-copy">
                    <b>{pet.status === "archived" ? t("pet.cfg.unarchiveAction") : t("pet.matters.archive")}</b>
                    <span>{pet.status === "archived" ? t("pet.cfg.unarchiveDesc") : t("pet.cfg.archiveDesc")}</span>
                  </div>
                  <button
                    type="button"
                    className={`btn sm${pet.status === "archived" ? " primary" : ""}`}
                    disabled={saving || !hostOnline}
                    onClick={async () => {
                      if (pet.status === "archived") {
                        void saveOutcome(archivePet(pet.petId, false));
                        return;
                      }
                      const ok = await api.overlays.confirm({
                        title: t("pet.matters.archive"),
                        body: pet.name,
                        ok: t("pet.matters.archive"),
                      });
                      if (ok) void saveOutcome(archivePet(pet.petId, true));
                    }}
                  >
                    <Icon name={pet.status === "archived" ? "play" : "archive"} cls="xs" />
                    <span>{pet.status === "archived" ? t("pet.cfg.unarchiveAction") : t("pet.matters.archive")}</span>
                  </button>
                </div>

                <div className="pet-cfg-row is-danger">
                  <div className="pet-cfg-copy">
                    <b>{t("common.delete")}</b>
                    <span>{t("pet.cfg.deleteDesc")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={saving || !hostOnline}
                    onClick={async () => {
                      const ok = await api.overlays.confirm({
                        title: t("pet.dir.deleteTitle", { name: pet.name }),
                        body: t(pet.isPrimary ? "pet.dir.deletePrimaryBody" : "pet.dir.deleteBody"),
                        ok: t("common.delete"),
                        danger: true,
                      });
                      if (!ok) return;
                      setSaving(true);
                      setErrorMsg(null);
                      try {
                        const res = await deletePet(pet.petId, false, {
                          successToast: t("pet.dir.deleted", { name: pet.name }),
                        });
                        if (res.error) setErrorMsg(res.error);
                      } catch (error) {
                        setErrorMsg(formatUserError(error, t));
                      } finally {
                        setSaving(false);
                      }
                    }}
                  >
                    <Icon name="trash" cls="xs" />
                    <span>{t("common.delete")}</span>
                  </button>
                </div>
              </div>
            </section>
          </>
        ) : (
          <HostDefaultsSections
            defaults={hostDefaults}
            executorSettings={executorSettings}
            capabilitiesSection={
              <PetCapabilitiesSection
                scope="host"
                petName={pet.name}
                config={config}
                defaults={hostDefaults}
                disabled={saving || !hostOnline}
                onSavePetBindings={(bindings) =>
                  void saveOutcome(
                    configure(rawPetId(pet.petId), { libraryBindings: bindings }, { hostId: pet.hostId }),
                  )
                }
                onSaveHostBindings={(bindings) =>
                  void saveOutcome(updateHostDefaults({ libraryBindings: bindings }, pet.hostId))
                }
                onOpenMarket={(cat) => {
                  api.ui.getState().set((s) => ({ filter: { ...s.filter, "pet:marketCategory": cat } }));
                  setView("market", { petId: pet.petId });
                }}
              />
            }
            saving={saving || !hostOnline}
            onConfirmFull={() => confirmFullAccess(`pet-host:${pet.hostId}`)}
            onSave={(patch) => void saveOutcome(updateHostDefaults(patch, pet.hostId))}
          />
        )}
      </div>
    </div>
  );
}

function PetCapabilitiesSection({
  scope,
  petName,
  config,
  defaults,
  disabled,
  onSavePetBindings,
  onSaveHostBindings,
  onOpenMarket,
}: {
  scope: "pet" | "host";
  petName: string;
  config: PetInstanceConfig | null;
  defaults: HostPetDefaults | null;
  disabled: boolean;
  onSavePetBindings: (bindings: PetLibraryBinding[]) => void;
  onSaveHostBindings: (bindings: PetLibraryBinding[]) => void;
  onOpenMarket: (cat: "connector" | "all") => void;
}) {
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const library = useHostTree((s) => s.library);
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);

  const [composio, setComposio] = useState<ComposioStatus | null>(null);
  const [healthById, setHealthById] = useState<Map<string, McpHealthReport>>(() => new Map());
  const [signingInId, setSigningInId] = useState<string | null>(null);

  useEffect(() => {
    void mcpOAuthSeq;
    let alive = true;
    if (hostStore.client.libraryComposioStatus) {
      void hostStore.client
        .libraryComposioStatus({ refresh: false })
        .then((st) => {
          if (alive) setComposio(st);
        })
        .catch(() => undefined);
    }
    if (hostStore.client.libraryMcpHealth) {
      void hostStore.client
        .libraryMcpHealth()
        .then((list) => {
          if (alive) setHealthById(new Map(list.map((r) => [r.entryId, r])));
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [hostStore.client, mcpOAuthSeq]);

  const sharedBindings = defaults?.libraryBindings ?? [];
  const petBindings = config?.libraryBindings ?? [];
  const linkedApps = useMemo(
    () => (composio?.toolkits ?? []).filter((tk) => tk.status === "connected"),
    [composio?.toolkits],
  );

  const openQuickComposioConnect = () => {
    api.overlays.dialog(
      (close) => (
        <ComposioLoginWizard
          scope={{
            kind: "pet",
            petId: config?.petId ?? "",
            petName,
            petTarget: scope === "host" ? "host_shared" : "pet_scoped",
          }}
          autoStartOAuth
          onConnected={(nextStatus) => {
            setComposio(nextStatus);
          }}
          close={close}
        />
      ),
      {
        title: t("library.connectors.composioTitle"),
        cls: "wiz conn-login-dialog",
      },
    );
  };

  const rows = useMemo(() => {
    const byId = new Map<string, { mode: "enable" | "disable"; source: "host_shared" | "pet_scoped" }>();
    for (const b of sharedBindings) {
      byId.set(b.entryId, { mode: b.mode, source: "host_shared" });
    }
    if (scope === "pet") {
      for (const b of petBindings) {
        byId.set(b.entryId, { mode: b.mode, source: "pet_scoped" });
      }
    }
    const out: Array<{
      entryId: string;
      name: string;
      kind: "mcp" | "skill";
      source: "host_shared" | "pet_scoped";
      oauthMode: boolean;
      health?: McpHealthReport | undefined;
    }> = [];
    for (const [entryId, meta] of byId) {
      if (meta.mode !== "enable") continue;
      const entry = library.find((e) => e.id === entryId);
      if (!entry || entry.disabled || entry.offHere) continue;
      if (entry.resource.kind !== "mcp" && entry.resource.kind !== "skill") continue;
      out.push({
        entryId,
        name: entry.resource.name,
        kind: entry.resource.kind,
        source: meta.source,
        oauthMode:
          entry.resource.kind === "mcp" &&
          entry.resource.server.transport !== "stdio" &&
          Boolean(entry.resource.server.oauth),
        health: entry.resource.kind === "mcp" ? healthById.get(entryId) : undefined,
      });
    }
    return out;
  }, [healthById, library, petBindings, scope, sharedBindings]);

  const handleToggleOff = (entryId: string, source: "host_shared" | "pet_scoped") => {
    if (scope === "host" || source === "host_shared") {
      if (scope === "host") {
        onSaveHostBindings(sharedBindings.filter((b) => b.entryId !== entryId));
      } else {
        // Override host_shared binding to disable for this Pet only
        const next = [
          ...petBindings.filter((b) => b.entryId !== entryId),
          { entryId, mode: "disable" as const, pinnedRevision: null },
        ];
        onSavePetBindings(next);
      }
      return;
    }
    onSavePetBindings(petBindings.filter((b) => b.entryId !== entryId));
  };

  const handleOAuthSignIn = async (entryId: string) => {
    if (!hostStore.client.libraryMcpOAuthStart) return;
    setSigningInId(entryId);
    try {
      const flow = await hostStore.client.libraryMcpOAuthStart(entryId);
      openExternalUrl(flow.authUrl, api.platform);
      api.overlays.toast(t("library.connectors.waitingTitle"), { kind: "info" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setSigningInId(null);
    }
  };

  return (
    <section className="pet-card pet-cfg-section">
      <div className="pet-section-head">
        <div className="pet-cfg-sec-title">
          <span className="pet-cfg-sec-ic" aria-hidden="true">
            <Icon name="link" cls="xs" />
          </span>
          <h2>{t("pet.cfg.capabilities")}</h2>
        </div>
        <div className="pet-cfg-head-btns">
          <button type="button" className="btn xs" onClick={() => onOpenMarket("connector")}>
            <Icon name="link" cls="xs" />
            <span>{t("pet.cfg.manageConnectors")}</span>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => onOpenMarket("all")}>
            <Icon name="spark" cls="xs" />
            <span>{t("pet.view.market")}</span>
          </button>
        </div>
      </div>

      <div className="pet-cfg-rows">
        <div className="pet-cap-card-list">
          {/* Composio Connectors Overview Row */}
          <div className="pet-cap-row">
            <div className="pet-cap-row-main">
              <ServiceBrandIcon name="composio" size={34} />
              <div className="pet-cap-row-copy">
                <strong>
                  <span>{t("library.connectors.composioTitle")}</span>
                  {composio?.connected ? (
                    <span className="conn-status-pill is-ok">{t("library.connectors.connected")}</span>
                  ) : null}
                </strong>
                <span>
                  {composio?.connected
                    ? linkedApps.length > 0
                      ? t("pet.cfg.composioConnectedApps", { count: linkedApps.length })
                      : composio.accountEmail || composio.accountLabel || t("library.connectors.connectedSub")
                    : t("pet.cfg.composioDisconnected", { pet: petName })}
                </span>
                {composio?.connected && linkedApps.length > 0 ? (
                  <div className="pet-cap-app-chips">
                    {linkedApps.slice(0, 6).map((tk) => (
                      <span key={tk.slug} className="pet-cap-app-chip">
                        <ServiceBrandIcon name={tk.iconRef || tk.slug} size={18} className="conn-mini-tile" />
                        <span>{tk.name}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="pet-cap-row-acts">
              {composio?.connected ? (
                <button type="button" className="btn xs primary" onClick={() => onOpenMarket("connector")}>
                  <span>{t("pet.cfg.manageConnectors")}</span>
                </button>
              ) : (
                <button type="button" className="btn xs primary" disabled={disabled} onClick={openQuickComposioConnect}>
                  <Icon name="link" cls="xs" />
                  <span>{t("library.connectors.connectCta")}</span>
                </button>
              )}
            </div>
          </div>

          {/* Bound MCP & Skills Rows */}
          {rows.length === 0 ? (
            <div className="pet-cfg-row">
              <div className="pet-cfg-copy">
                <span>{scope === "host" ? t("pet.cfg.noSharedCaps") : t("pet.cfg.noPetCaps", { pet: petName })}</span>
              </div>
            </div>
          ) : (
            rows.map((row) => {
              const needsAuth = row.oauthMode && row.health?.status === "needs_auth";
              return (
                <div key={row.entryId} className="pet-cap-row">
                  <div className="pet-cap-row-main">
                    {row.kind === "mcp" ? (
                      <ServiceBrandIcon name={row.name} fallbackIcon="server" size={34} />
                    ) : (
                      <span className="svc-brand-tile" style={{ width: 34, height: 34 }} aria-hidden="true">
                        <Icon name="sparkles" cls="sm" />
                      </span>
                    )}
                    <div className="pet-cap-row-copy">
                      <strong>
                        <span className="ell">{row.name}</span>
                        <span className="pet-inherit-badge">
                          {row.source === "host_shared"
                            ? t("pet.market.target.host_shared")
                            : t("pet.market.target.pet_scoped")}
                        </span>
                        {row.kind === "mcp" && row.health?.status === "ok" && row.health.tools.length > 0 ? (
                          <span className="conn-status-pill is-ok num">
                            {t("library.connectors.toolsReady", { count: row.health.tools.length })}
                          </span>
                        ) : needsAuth ? (
                          <span className="conn-status-pill is-pending">{t("pet.market.needsSignIn")}</span>
                        ) : null}
                      </strong>
                      <span>{row.kind === "mcp" ? "MCP" : "Skill"}</span>
                    </div>
                  </div>
                  <div className="pet-cap-row-acts">
                    {needsAuth && hostStore.client.libraryMcpOAuthStart ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={signingInId === row.entryId}
                        onClick={() => void handleOAuthSignIn(row.entryId)}
                      >
                        {signingInId === row.entryId ? (
                          <span className="spin" />
                        ) : (
                          <Icon name="externalLink" cls="xs" />
                        )}
                        <span>{t("library.market.signInOAuth")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={disabled}
                      onClick={() => handleToggleOff(row.entryId, row.source)}
                    >
                      <span>{t("pet.cfg.disableCap")}</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}

function HostDefaultsSections({
  defaults,
  executorSettings,
  capabilitiesSection,
  saving,
  onConfirmFull,
  onSave,
}: {
  defaults: HostPetDefaults | null;
  executorSettings: ReactNode;
  capabilitiesSection: ReactNode;
  saving: boolean;
  onConfirmFull: () => Promise<boolean>;
  onSave: (patch: Parameters<ReturnType<typeof usePetActions>["updateHostDefaults"]>[0]) => void;
}) {
  const api = useShell();
  const t = useT();
  const desktopApi = api.platform.desktop;
  const cachedKeepAwake = desktopApi ? PET_KEEP_AWAKE_CACHE.get(desktopApi) : undefined;
  const [keepAwakeMode, setKeepAwakeMode] = useState<DesktopKeepAwakeMode>(cachedKeepAwake ?? "off");
  const [keepAwakeBusy, setKeepAwakeBusy] = useState(false);

  useEffect(() => {
    if (!desktopApi?.getPreferences) return;
    let alive = true;
    void desktopApi
      .getPreferences()
      .then((prefs) => {
        if (alive && prefs.keepAwakeMode) {
          PET_KEEP_AWAKE_CACHE.set(desktopApi, prefs.keepAwakeMode);
          setKeepAwakeMode(prefs.keepAwakeMode);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [desktopApi]);

  const updateKeepAwake = (mode: DesktopKeepAwakeMode) => {
    if (!desktopApi?.setPreferences || keepAwakeBusy) return;
    setKeepAwakeBusy(true);
    setKeepAwakeMode(mode);
    PET_KEEP_AWAKE_CACHE.set(desktopApi, mode);
    void desktopApi
      .setPreferences({ keepAwakeMode: mode })
      .then((res) => {
        if (res.prefs.keepAwakeMode) {
          PET_KEEP_AWAKE_CACHE.set(desktopApi, res.prefs.keepAwakeMode);
          setKeepAwakeMode(res.prefs.keepAwakeMode);
        }
        api.overlays.toast(t("pet.rules.saved"), { kind: "ok" });
      })
      .catch((err) => {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      })
      .finally(() => setKeepAwakeBusy(false));
  };

  const perm: PermissionMode = defaults?.permissionMode ?? "ask";
  const wsPolicy: PetDefaultWorkspacePolicy = defaults?.defaultWorkspacePolicy ?? "readonly_all";
  const WS_POLICIES: readonly PetDefaultWorkspacePolicy[] = ["all_workspaces", "readonly_all", "deny_all"];

  const handleSelectHostPerm = async (mode: PermissionMode) => {
    if (saving || mode === perm) return;
    if (mode === "full") {
      const ok = await onConfirmFull();
      if (!ok) return;
    }
    onSave({ permissionMode: mode });
  };

  return (
    <>
      <section className="pet-card pet-cfg-section">
        <div className="pet-section-head">
          <div className="pet-cfg-sec-title">
            <span className="pet-cfg-sec-ic" aria-hidden="true">
              <Icon name="agent" cls="xs" />
            </span>
            <h2>{t("pet.cfg.executors")}</h2>
          </div>
          <button type="button" className="btn xs ghost" onClick={() => api.openSettings("permissions")}>
            <Icon name="shield" cls="xs" />
            <span>{t("perm.menu.openSettings")}</span>
          </button>
        </div>
        <div className="pet-cfg-rows">
          {executorSettings}

          <div className="pet-cfg-perm-block">
            <div className="pet-cfg-perm-head">
              <div className="pet-cfg-copy">
                <b>{t("pet.cfg.permission")}</b>
              </div>
            </div>
            <PermissionModeCards
              value={perm}
              label={t("pet.cfg.permission")}
              disabled={saving}
              onSelect={(mode) => void handleSelectHostPerm(mode)}
            />
          </div>

          <div className="pet-cfg-perm-block">
            <div className="pet-cfg-perm-head">
              <div className="pet-cfg-copy">
                <b>{t("set.pet.defaultWorkspacePolicy")}</b>
                <span>{t(`pet.wsPolicy.${wsPolicy}.desc`)}</span>
              </div>
            </div>
            <fieldset className="seg" aria-label={t("set.pet.defaultWorkspacePolicy")}>
              {WS_POLICIES.map((policy) => (
                <button
                  key={policy}
                  type="button"
                  disabled={saving}
                  aria-pressed={wsPolicy === policy}
                  onClick={() => onSave({ defaultWorkspacePolicy: policy })}
                >
                  {t(`pet.wsPolicy.${policy}`)}
                </button>
              ))}
            </fieldset>
          </div>
        </div>
      </section>

      {capabilitiesSection}

      {desktopApi ? (
        <section className="pet-card pet-cfg-section">
          <div className="pet-section-head">
            <div className="pet-cfg-sec-title">
              <span className="pet-cfg-sec-ic" aria-hidden="true">
                <Icon name="bolt" cls="xs" />
              </span>
              <h2>{t("pet.power.sectionTitle")}</h2>
            </div>
          </div>
          <div className="pet-cfg-rows">
            <div className="pet-cfg-row is-wrap">
              <div className="pet-cfg-copy">
                <b>{t("pet.power.keepAwake")}</b>
                <span>{t(`pet.power.desc.${keepAwakeMode}`)}</span>
              </div>
              <div className="pet-cfg-ctl">
                <div className="seg">
                  {KEEP_AWAKE_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={keepAwakeBusy}
                      aria-pressed={keepAwakeMode === mode}
                      onClick={() => updateKeepAwake(mode)}
                    >
                      {t(`pet.power.mode.${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}
