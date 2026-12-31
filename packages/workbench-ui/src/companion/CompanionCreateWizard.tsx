// Guided Companion Creation / Adoption Wizard (.dlg.wiz) with open directory binding & offline recovery banner.
import "./companion-dest-styles.ts";
import {
  COMPANION_SPECIES,
  defaultPersonaForSpecies,
  getCompanionSpecies,
  sanitizeCompanionSlug,
} from "@ramulus/companion";
import type {
  CompanionAlertPace,
  CompanionAppearance,
  CompanionBackdropPreset,
  CompanionExecutorSpec,
  PermissionMode,
} from "@ramulus/core";
import { companionExecutorSettings, DEFAULT_COMPANION_EXECUTOR_SPEC } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useId, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useCompanionModelPreferences } from "../model/host-composer-memory.ts";
import { openPairRemoteHostDialog } from "../settings/host/HostConnections.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RemoteDirBrowser } from "../ui/RemoteDirBrowser.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionEmptyEmblem } from "./CompanionEmptyArt.tsx";
import { CompanionExecutorSettings } from "./CompanionExecutorSettings.tsx";
import { resolveCompanionAccess, useCompanionHost } from "./companion-access.ts";
import { COMPANION_BACKDROP_PRESETS } from "./companion-backdrop.ts";
import { openCompanionViewTab } from "./keys.ts";
import { useCompanionActions, useCompanionsDirectory, usePatReaction } from "./use-companion.ts";

const PERM_OPTIONS: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];
const PACE_OPTIONS: readonly CompanionAlertPace[] = ["urgent", "normal", "all"];

type CompanionStarterTemplateId = "ramulus" | "reviewer" | "watcher" | "researcher" | "custom";

interface CompanionStarterTemplate {
  id: CompanionStarterTemplateId;
  speciesId: string;
  colorwayId?: string;
  accessoryId?: string;
  titleKey:
    | "companion.template.ramulus.title"
    | "companion.template.reviewer.title"
    | "companion.template.watcher.title"
    | "companion.template.researcher.title"
    | "companion.template.custom.title";
  descKey:
    | "companion.template.ramulus.desc"
    | "companion.template.reviewer.desc"
    | "companion.template.watcher.desc"
    | "companion.template.researcher.desc"
    | "companion.template.custom.desc";
  paceOverride?: CompanionAlertPace | null;
  ruleKeys?: readonly [
    "companion.template.reviewer.rule1" | "companion.template.watcher.rule1" | "companion.template.researcher.rule1",
    "companion.template.reviewer.rule2" | "companion.template.watcher.rule2" | "companion.template.researcher.rule2",
  ];
}

const COMPANION_STARTER_TEMPLATES: readonly CompanionStarterTemplate[] = [
  {
    id: "ramulus",
    speciesId: "ramulus",
    titleKey: "companion.template.ramulus.title",
    descKey: "companion.template.ramulus.desc",
    paceOverride: null,
  },
  {
    id: "reviewer",
    speciesId: "owl",
    accessoryId: "glasses",
    titleKey: "companion.template.reviewer.title",
    descKey: "companion.template.reviewer.desc",
    paceOverride: "urgent",
    ruleKeys: ["companion.template.reviewer.rule1", "companion.template.reviewer.rule2"],
  },
  {
    id: "watcher",
    speciesId: "otter",
    titleKey: "companion.template.watcher.title",
    descKey: "companion.template.watcher.desc",
    paceOverride: "normal",
    ruleKeys: ["companion.template.watcher.rule1", "companion.template.watcher.rule2"],
  },
  {
    id: "researcher",
    speciesId: "fox",
    titleKey: "companion.template.researcher.title",
    descKey: "companion.template.researcher.desc",
    paceOverride: "normal",
    ruleKeys: ["companion.template.researcher.rule1", "companion.template.researcher.rule2"],
  },
  {
    id: "custom",
    speciesId: "cat",
    titleKey: "companion.template.custom.title",
    descKey: "companion.template.custom.desc",
  },
];

export function CompanionOfflineBanner({ message, className = "" }: { message: string; className?: string }) {
  const api = useShell();
  const t = useT();
  const localCtrl = useLocalHostControl();
  const conn = useConnectionOverview();
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const resolvedMessage = conn.phase === "no_host" ? t("companion.empty.noHostHint") : message;
  return (
    <div className={`companion-offline-banner${className ? ` ${className}` : ""}`} role="status">
      <Icon name="info" cls="xs" />
      <span>{resolvedMessage}</span>
      {localCtrl.canStart ? (
        <button
          type="button"
          className="btn xs primary"
          disabled={localCtrl.starting}
          aria-busy={localCtrl.starting || undefined}
          onClick={() => void localCtrl.startNow()}
        >
          {localCtrl.starting ? <span className="spin" /> : <Icon name="play" cls="xs" />}
          <span>{t(localCtrl.starting ? "host.quickStarting" : "host.quickStartShort")}</span>
        </button>
      ) : canPairRemote && (conn.phase === "no_host" || conn.phase === "unauthorized") ? (
        <button type="button" className="btn xs primary" onClick={() => openPairRemoteHostDialog(api)}>
          <Icon name="plus" cls="xs" />
          <span>{t(conn.phase === "unauthorized" ? "conn.repairHost" : "conn.connectHost")}</span>
        </button>
      ) : null}
      <button type="button" className="btn xs ghost" onClick={() => api.openSettings("host")}>
        {t("host.openSettings")}
      </button>
    </div>
  );
}

interface CompanionCreateWizardProps {
  initialHostId?: string | null | undefined;
  initialAppearance?: Partial<CompanionAppearance> | undefined;
  initialName?: string | undefined;
  onCancel: () => void;
  onCreated?: ((companionId: string, hostId: string) => void) | undefined;
}

function CompanionCreateWizard({
  initialHostId,
  initialAppearance,
  initialName,
  onCancel,
  onCreated,
}: CompanionCreateWizardProps) {
  const api = useShell();
  const t = useT();
  const nameInputId = useId();
  const slugInputId = useId();
  const dirInputId = useId();
  const { hostGroups } = useCompanionsDirectory();
  const locale = useLocale();
  const { createCompanion, selectCompanion, setView } = useCompanionActions();

  const defaultHostId = initialHostId ?? hostGroups.find((g) => g.local)?.hostId ?? hostGroups[0]?.hostId ?? "";
  const [hostId, setHostId] = useState(defaultHostId);
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdCompanion, setCreatedCompanion] = useState<{
    companionId: string;
    hostId: string;
    name: string;
    slug?: string;
  } | null>(null);

  const initialSpecies = getCompanionSpecies(initialAppearance?.speciesId ?? "ramulus");
  const [templateId, setTemplateId] = useState<CompanionStarterTemplateId>(
    initialAppearance?.speciesId && initialAppearance.speciesId !== "ramulus" ? "custom" : "ramulus",
  );
  const [speciesId, setSpeciesId] = useState(initialSpecies.id);
  const [colorwayId, setColorwayId] = useState(initialAppearance?.colorwayId ?? initialSpecies.defaultColorwayId);
  const [accessoryId, setAccessoryId] = useState(initialAppearance?.accessoryId ?? initialSpecies.defaultAccessoryId);
  const [backdropPreset, setBackdropPreset] = useState<CompanionBackdropPreset>(
    initialAppearance?.backdropPreset ?? "none",
  );
  const [name, setName] = useState(initialName ?? null);
  const [more, setMore] = useState(false);
  const [showLook, setShowLook] = useState(false);
  const [customizedLook, setCustomizedLook] = useState(Boolean(initialAppearance));
  const [slug, setSlug] = useState("");
  const [dirMode, setDirMode] = useState<"managed" | "custom">("managed");
  const [customPath, setCustomPath] = useState("");
  const [browsingDir, setBrowsingDir] = useState(false);
  const [mainExec, setMainExec] = useState<CompanionExecutorSpec>(DEFAULT_COMPANION_EXECUTOR_SPEC);
  const [permissionOverride, setPermissionOverride] = useState<PermissionMode | null>(null);
  const [paceChoice, setPaceChoice] = useState<CompanionAlertPace | null>();
  const [makePrimary, setMakePrimary] = useState(false);
  const [pinCompanion, setPinCompanion] = useState(false);

  const selectedSpecies = getCompanionSpecies(speciesId);
  const targetHostGroup = hostGroups.find((g) => g.hostId === hostId) ?? (!hostId ? hostGroups[0] : null);
  const targetHostId = targetHostGroup?.hostId ?? "";
  const { hostDefaults, executors } = useCompanionHost(targetHostId);
  const { preferences } = useCompanionModelPreferences(targetHostId);
  const workspace = useHostTree((s) =>
    s.workspaces.find((ws) => (!ws.hostId || ws.hostId === targetHostId) && !ws.archived && !ws.unavailable),
  );
  const directoryClient =
    targetHostGroup && api.host.directory
      ? api.host.directory.clientForHost?.(targetHostGroup.hostKey)
      : api.host.client;
  const existingNames = new Set(
    targetHostGroup?.companions.filter((c) => c.status !== "archived").map((c) => c.name.trim().toLowerCase()),
  );
  const baseName = name?.trim() || selectedSpecies.defaultPersona[locale].name;
  let suggestion = baseName;
  for (let i = 2; existingNames.has(suggestion.toLowerCase()); i++) {
    const suffix = ` ${formatNumber(i, locale)}`;
    suggestion = baseName.slice(0, 40 - suffix.length).trimEnd() + suffix;
  }
  const resolvedName = name?.trim() || suggestion;
  const selectedTemplate = COMPANION_STARTER_TEMPLATES.find((tpl) => tpl.id === templateId);
  const paceOverride = paceChoice === undefined ? (selectedTemplate?.paceOverride ?? null) : paceChoice;
  const execConfig = { mainExec, workerExec: DEFAULT_COMPANION_EXECUTOR_SPEC };
  const access = resolveCompanionAccess(t, hostDefaults, executors, {
    ...execConfig,
    permissionMode: permissionOverride,
    workspaceGrants: [],
  });
  const execution = companionExecutorSettings(hostDefaults, execConfig, "main", { executors, preferences });
  // Only the Host knows which managed names are available at creation time.
  const resolvedSlug = sanitizeCompanionSlug(slug, "");
  const invalidSlug = Boolean(slug.trim() && !resolvedSlug);
  const missingDirectory = dirMode === "custom" && !customPath.trim();
  const previewAppearance: CompanionAppearance = {
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
    ...(speciesId === initialSpecies.id &&
    colorwayId === (initialAppearance?.colorwayId ?? initialSpecies.defaultColorwayId)
      ? initialAppearance
      : {}),
    speciesId: selectedSpecies.id,
    colorwayId,
    accessoryId,
    backdropPreset,
  };
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(selectedSpecies.id, locale);
  const targetHostLive = targetHostGroup ? targetHostGroup.connection === "live" : false;
  const hasActiveCompanionsOnHost = (targetHostGroup?.companions ?? []).some((p) => p.status !== "archived");
  const willBePrimary = !hasActiveCompanionsOnHost || makePrimary;

  const steps = [
    { id: "identity", label: t("companion.create.stepIdentity") },
    { id: "review", label: t("companion.create.stepReview") },
  ] as const;

  const goStep = (next: number) => {
    triggerHaptic(api.platform, api.ui, "selection");
    setError(null);
    setStep(next);
    setHighest((h) => Math.max(h, next));
  };

  const pickNativeFolder = async () => {
    if (!targetHostGroup?.local || !api.platform.pickFolder) {
      setBrowsingDir((v) => !v);
      return;
    }
    const picked = await api.platform.pickFolder();
    if (picked) setCustomPath(picked);
  };

  const submitCreate = async () => {
    if (saving || !targetHostLive || !hostDefaults || invalidSlug) return;
    if (dirMode === "custom" && !customPath.trim()) {
      setError(t("companion.dir.path"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const basePersona = defaultPersonaForSpecies(selectedSpecies.id, locale);
      const templateRules = selectedTemplate?.ruleKeys ? selectedTemplate.ruleKeys.map((k) => t(k)) : basePersona.rules;
      const outcome = await createCompanion(
        {
          name: resolvedName,
          ...(resolvedSlug ? { slug: resolvedSlug } : {}),
          isPrimary: willBePrimary,
          ...(pinCompanion ? { pinned: true } : {}),
          workspacePath: dirMode === "custom" ? customPath.trim() : null,
          appearance: previewAppearance,
          persona: {
            name: resolvedName,
            tone: basePersona.tone,
            greeting: basePersona.greeting.replace(basePersona.name, resolvedName),
            rules: templateRules,
          },
          ...(mainExec.mode === "override" ? { mainExec } : {}),
          ...(permissionOverride ? { permissionMode: permissionOverride } : {}),
          ...(paceOverride ? { paceOverride } : {}),
        },
        { hostId: targetHostGroup?.hostId ?? null, silent: true },
      );

      if (outcome.error) {
        triggerHaptic(api.platform, api.ui, "error");
        setError(
          resolvedSlug && outcome.receipt?.error?.code === "conflict"
            ? t("companion.create.slugTaken", { slug: resolvedSlug })
            : outcome.receipt?.error?.code === "path_collision"
              ? t("companion.dir.collision")
              : outcome.error,
        );
        return;
      }

      const result = outcome.receipt?.result;
      const newCompanionId = result?.companionId ?? "";
      const newHostId = result?.hostId ?? targetHostGroup?.hostId ?? "";
      const newEpoch = result?.dataEpoch ?? "";
      if (newCompanionId && newHostId) {
        selectCompanion({ hostId: newHostId, dataEpoch: newEpoch, companionId: newCompanionId });
      }
      triggerHaptic(api.platform, api.ui, "success");
      setCreatedCompanion({
        companionId: newCompanionId,
        hostId: newHostId,
        name: resolvedName,
        ...(result?.slug ? { slug: result.slug } : {}),
      });
    } finally {
      setSaving(false);
    }
  };

  if (createdCompanion) {
    return (
      <WizardDone
        cls="companion-create-done"
        icon={null}
        title={t("companion.create.created", { name: createdCompanion.name })}
        sub={
          targetHostGroup?.hostName ? (
            <span className="companion-create-done-host">
              <Icon name="server" cls="xs" />
              <span>
                {targetHostGroup.hostName}
                {createdCompanion.slug ? ` · ${createdCompanion.slug}` : null}
              </span>
            </span>
          ) : null
        }
        detail={
          <div className="companion-create-done-preview">
            <CompanionAvatar
              appearance={previewAppearance}
              state="wave"
              size={120}
              glow
              motion="hero"
              className="companion-create-done-avatar"
            />
          </div>
        }
        actions={
          <>
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("common.close")}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (onCreated) onCreated(createdCompanion.companionId, createdCompanion.hostId);
                else {
                  setView("talk");
                  onCancel();
                }
              }}
            >
              <Icon name="comment" cls="xs" />
              <span>{t("companion.wizard.goCompanion", { name: createdCompanion.name })}</span>
            </button>
          </>
        }
      />
    );
  }

  return (
    <div className="companion-wiz-shell">
      <WizardRail
        steps={steps}
        current={step}
        highest={highest}
        onSelect={goStep}
        disabled={saving || invalidSlug || missingDirectory}
        label={t("companion.create.title")}
      />

      {!targetHostLive ? <CompanionOfflineBanner message={t("companion.empty.offlineHint")} /> : null}

      <WizardStep stepKey={step}>
        {step === 0 ? (
          <>
            <div className="companion-wiz-name">
              <CompanionAvatar appearance={previewAppearance} size={56} />
              <div className="field">
                <label htmlFor={nameInputId}>{t("companion.create.name")}</label>
                <input
                  id={nameInputId}
                  className="input"
                  value={name ?? suggestion}
                  placeholder={suggestion}
                  maxLength={40}
                  onChange={(e) => setName(e.target.value)}
                />
                {resolvedName !== suggestion ? (
                  <button type="button" className="link-btn" onClick={() => setName(suggestion)}>
                    {t("companion.create.suggestName", { name: suggestion })}
                  </button>
                ) : null}
              </div>
            </div>
            <WizardHead title={t("companion.template.sectionTitle")} />
            <WizardOptionGroup mode="radio" layout="grid" label={t("companion.template.sectionTitle")}>
              {COMPANION_STARTER_TEMPLATES.map((tpl) => {
                const sp = getCompanionSpecies(tpl.speciesId);
                return (
                  <WizardOptionCard
                    key={tpl.id}
                    mode="radio"
                    compact
                    selected={templateId === tpl.id}
                    onSelect={() => {
                      setTemplateId(tpl.id);
                      if (tpl.id === "custom") {
                        setMore(true);
                        setShowLook(true);
                      } else if (!customizedLook) {
                        setSpeciesId(sp.id);
                        setColorwayId(tpl.colorwayId ?? sp.defaultColorwayId);
                        setAccessoryId(tpl.accessoryId ?? sp.defaultAccessoryId);
                      }
                    }}
                    leading={
                      <CompanionAvatar
                        appearance={{
                          speciesId: sp.id,
                          colorwayId: tpl.colorwayId ?? sp.defaultColorwayId,
                          accessoryId: tpl.accessoryId ?? sp.defaultAccessoryId,
                          customCoatColor: null,
                          customImage: null,
                          customImageKind: null,
                        }}
                        size={30}
                      />
                    }
                    title={t(tpl.titleKey)}
                    description={templateId === tpl.id ? t(tpl.descKey) : undefined}
                  />
                );
              })}
            </WizardOptionGroup>

            {hostGroups.length > 1 ? (
              <WizardSection title={t("companion.create.host")}>
                <WizardOptionGroup mode="radio" label={t("companion.create.host")}>
                  {hostGroups.map((hg) => (
                    <WizardOptionCard
                      key={hg.hostId}
                      mode="radio"
                      compact
                      icon="server"
                      selected={targetHostId === hg.hostId}
                      title={hg.hostName}
                      badge={hg.route ? t(`companion.route.${hg.route}`) : undefined}
                      meta={
                        hg.companions.length > 0
                          ? t("companion.create.hostCount", { n: hg.companions.length })
                          : undefined
                      }
                      onSelect={() => {
                        if (targetHostId === hg.hostId) return;
                        setMainExec(DEFAULT_COMPANION_EXECUTOR_SPEC);
                        setCustomPath("");
                        setBrowsingDir(false);
                        setMakePrimary(false);
                        setHostId(hg.hostId);
                      }}
                    />
                  ))}
                </WizardOptionGroup>
              </WizardSection>
            ) : null}

            <WizardSection
              title={t("perm.pickerTitle")}
              aside={
                permissionOverride && hostDefaults ? (
                  <button type="button" className="btn xs ghost" onClick={() => setPermissionOverride(null)}>
                    <Icon name="reset" cls="xs" />
                    {access.inheritLabel}
                  </button>
                ) : hostDefaults ? (
                  t("set.companion.inheritHost")
                ) : undefined
              }
            >
              {hostDefaults ? (
                <>
                  <fieldset className="seg" aria-label={t("perm.pickerTitle")}>
                    {PERM_OPTIONS.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={access.effectiveMode === mode}
                        disabled={access.supportedModes && !access.supportedModes.includes(mode)}
                        onClick={() => setPermissionOverride(mode)}
                      >
                        {t(`perm.${mode}`)}
                      </button>
                    ))}
                  </fieldset>
                  {access.adjustment ? <span className="perm-native-note">{access.adjustment}</span> : null}
                  <span className="dim">
                    {t("companion.wsAccess.title")} · {access.workspaceLabel}
                  </span>
                </>
              ) : (
                <span className="dim">{t("common.loading")}</span>
              )}
            </WizardSection>
            <Disclosure
              variant="section"
              summary={t("companion.create.more")}
              open={more}
              onToggle={setMore}
              bodyClassName="companion-wiz-more"
            >
              {more ? (
                <>
                  <Disclosure
                    variant="section"
                    summary={t("ob.companion.species")}
                    open={showLook}
                    onToggle={setShowLook}
                    bodyClassName="companion-wiz-more"
                  >
                    {showLook ? (
                      <>
                        <div
                          className="companion-wiz-hero-stage"
                          data-backdrop={backdropPreset !== "none" ? backdropPreset : undefined}
                        >
                          <button
                            type="button"
                            className="companion-stage-companion-btn"
                            {...pressHandlers}
                            onClick={pat}
                            aria-label={`${resolvedName} · ${t("companion.pat")}`}
                          >
                            <CompanionAvatar
                              appearance={previewAppearance}
                              state={patted ? "wave" : "idle"}
                              size={92}
                              glow
                              patted={patted}
                              patTier={patTier}
                              squished={squished}
                              motion="hero"
                            />
                          </button>
                          {bubble ? (
                            <span className="companion-pat-bubble" role="status" aria-live="polite">
                              {bubble}
                            </span>
                          ) : (
                            <span className="dim">{selectedSpecies.name[locale]}</span>
                          )}
                          <fieldset
                            className="companion-wiz-swatches"
                            aria-label={t("companion.studio.colorwayTitle")}
                            style={{ border: 0, margin: 0, padding: 0 }}
                          >
                            {selectedSpecies.colorways.map((cw) => (
                              <button
                                key={cw.id}
                                type="button"
                                className="companion-wiz-swatch"
                                aria-label={cw.name[locale]}
                                aria-pressed={colorwayId === cw.id}
                                style={{
                                  background: `linear-gradient(135deg, ${cw.swatch[0]} 0 54%, ${cw.swatch[1]} 54% 100%)`,
                                }}
                                onClick={() => {
                                  setCustomizedLook(true);
                                  setColorwayId(cw.id);
                                }}
                              >
                                {colorwayId === cw.id ? <Icon name="check" cls="xs" /> : null}
                              </button>
                            ))}
                          </fieldset>
                        </div>

                        <fieldset
                          className="companion-wiz-species-grid"
                          aria-label={t("companion.studio.speciesTitle")}
                          style={{ border: 0, margin: 0, padding: 0 }}
                        >
                          {COMPANION_SPECIES.map((sp) => (
                            <button
                              key={sp.id}
                              type="button"
                              className="companion-wiz-species-item"
                              aria-pressed={speciesId === sp.id}
                              onClick={() => {
                                setCustomizedLook(true);
                                setSpeciesId(sp.id);
                                setColorwayId(sp.defaultColorwayId);
                                setAccessoryId(sp.defaultAccessoryId);
                              }}
                            >
                              <CompanionAvatar
                                appearance={{
                                  speciesId: sp.id,
                                  colorwayId: sp.defaultColorwayId,
                                  accessoryId: sp.defaultAccessoryId,
                                  customCoatColor: null,
                                  customImage: null,
                                  customImageKind: null,
                                }}
                                size={46}
                              />
                              <b>{sp.name[locale]}</b>
                            </button>
                          ))}
                        </fieldset>
                      </>
                    ) : null}
                  </Disclosure>
                  <CompanionExecutorSettings
                    key={targetHostId}
                    mainOnly
                    hostId={targetHostId}
                    defaults={hostDefaults}
                    config={execConfig}
                    executors={executors}
                    workspaceId={workspace?.id ?? ""}
                    disabled={!targetHostLive}
                    onSave={async (_role, spec) => setMainExec(spec)}
                  />
                  <WizardSection title={t("companion.create.stepDirectory")}>
                    <WizardOptionGroup mode="radio" layout="grid" label={t("companion.create.stepDirectory")}>
                      <WizardOptionCard
                        mode="radio"
                        icon="folder"
                        selected={dirMode === "managed"}
                        title={t("companion.dir.defaultMode")}
                        description={t("companion.create.managed")}
                        onSelect={() => setDirMode("managed")}
                      />
                      <WizardOptionCard
                        mode="radio"
                        icon="link"
                        selected={dirMode === "custom"}
                        title={t("companion.dir.customMode")}
                        onSelect={() => setDirMode("custom")}
                      />
                    </WizardOptionGroup>

                    {dirMode === "custom" ? (
                      <div className="companion-wiz-dir-box">
                        <span className="dim">{t("companion.create.folderWrites")}</span>
                        <label htmlFor={dirInputId} className="lbl">
                          {t("companion.dir.path")}
                        </label>
                        <div className="companion-wiz-dir-row">
                          <input
                            id={dirInputId}
                            className="input mono"
                            value={customPath}
                            onChange={(e) => setCustomPath(e.target.value)}
                          />
                          <button type="button" className="btn sm" onClick={() => void pickNativeFolder()}>
                            <Icon name="folderOpen" cls="xs" />
                            <span>{t("companion.dir.browse")}</span>
                          </button>
                        </div>
                        {browsingDir && directoryClient ? (
                          <RemoteDirBrowser
                            client={directoryClient}
                            value={customPath}
                            onChange={setCustomPath}
                            onSelect={(p) => {
                              setCustomPath(p);
                              setBrowsingDir(false);
                            }}
                          />
                        ) : null}
                      </div>
                    ) : null}

                    <div className="field">
                      <label htmlFor={slugInputId}>{t("companion.create.slug")}</label>
                      <input
                        id={slugInputId}
                        className="input mono"
                        value={slug}
                        placeholder={t("host.path.auto")}
                        aria-invalid={invalidSlug || undefined}
                        maxLength={64}
                        onChange={(e) => setSlug(e.target.value)}
                      />
                    </div>
                  </WizardSection>
                  <WizardSection title={t("companion.cfg.pace")}>
                    <fieldset className="seg" aria-label={t("companion.cfg.pace")}>
                      <button type="button" aria-pressed={paceOverride === null} onClick={() => setPaceChoice(null)}>
                        {t("set.companion.inheritHost")}
                      </button>
                      {PACE_OPTIONS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          aria-pressed={paceOverride === p}
                          onClick={() => setPaceChoice(p)}
                        >
                          {t(`companion.cfg.pace.${p}`)}
                        </button>
                      ))}
                    </fieldset>
                  </WizardSection>

                  <WizardSection title={t("companion.backdrop.sectionTitle")}>
                    <div className="companion-backdrop-grid is-compact">
                      {COMPANION_BACKDROP_PRESETS.filter((p) => p.id !== "custom").map((preset) => {
                        const selected = backdropPreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            className={`companion-backdrop-card${selected ? " is-selected" : ""}`}
                            aria-pressed={selected}
                            onClick={() => setBackdropPreset(preset.id)}
                          >
                            <span className="companion-backdrop-swatch" data-preset={preset.id} />
                            <span className="companion-backdrop-label ell">
                              {t(preset.labelKey as Parameters<typeof t>[0])}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </WizardSection>

                  <WizardToggleList>
                    <WizardToggleRow
                      icon="pin"
                      title={t("companion.list.pin")}
                      description={t("companion.create.pinDesc")}
                      checked={pinCompanion}
                      onChange={setPinCompanion}
                    />
                    {hasActiveCompanionsOnHost ? (
                      <WizardToggleRow
                        icon="spark"
                        title={t("companion.primary.set")}
                        description={t("companion.primary.transferBody")}
                        checked={makePrimary}
                        onChange={setMakePrimary}
                      />
                    ) : null}
                  </WizardToggleList>
                </>
              ) : null}
            </Disclosure>
          </>
        ) : (
          <>
            <WizardHead title={resolvedName} badge={selectedTemplate ? t(selectedTemplate.titleKey) : undefined} />
            <WizardFacts
              items={[
                {
                  label: t("perm.pickerTitle"),
                  value: hostDefaults ? t(`perm.${access.effectiveMode}`) : t("common.loading"),
                },
                { label: t("companion.wsAccess.title"), value: access.workspaceLabel },
                { label: t("companion.create.host"), value: targetHostGroup?.hostName },
                {
                  label: t("companion.cfg.mainExec"),
                  value: [
                    access.executor?.name ?? execution.executor ?? t("companion.cfg.autoExec"),
                    execution.model,
                    execution.effort,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                },
                {
                  label: t("companion.create.stepDirectory"),
                  value: dirMode === "custom" ? customPath.trim() : t("companion.create.managed"),
                  mono: dirMode === "custom",
                },
                ...(resolvedSlug ? [{ label: t("companion.create.slug"), value: resolvedSlug, mono: true }] : []),
                ...(willBePrimary ? [{ label: t("companion.primary.badge"), value: resolvedName }] : []),
              ]}
            />
            {access.adjustment ? <p className="perm-native-note">{access.adjustment}</p> : null}
            {dirMode === "custom" ? <span className="dim">{t("companion.create.folderWrites")}</span> : null}
          </>
        )}

        {invalidSlug || error || (missingDirectory && !more) ? (
          <p className="inline-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{invalidSlug ? t("library.nameHelp") : (error ?? t("companion.dir.path"))}</span>
          </p>
        ) : null}
      </WizardStep>

      <WizardFooter
        stepLabel={`${step + 1} / ${steps.length}`}
        backLabel={step > 0 ? t("companion.wizard.prev") : undefined}
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        cancelLabel={step === 0 ? t("common.cancel") : undefined}
        onCancel={step === 0 ? onCancel : undefined}
        primaryType="button"
        primaryLabel={step < steps.length - 1 ? t("companion.wizard.next") : t("companion.create.finish")}
        primaryArrow={step < steps.length - 1}
        primaryBusy={saving}
        primaryDisabled={
          invalidSlug || missingDirectory || (step === steps.length - 1 && (!targetHostLive || !hostDefaults))
        }
        onPrimary={step < steps.length - 1 ? () => goStep(step + 1) : () => void submitCreate()}
      />
    </div>
  );
}

export function openCompanionCreateWizard(
  api: ShellApi,
  opts?: {
    hostId?: string | null;
    initialAppearance?: Partial<CompanionAppearance>;
    initialName?: string;
    onCreated?: (companionId: string, hostId: string) => void;
  },
) {
  return api.overlays.dialog(
    (close) => (
      <CompanionCreateWizard
        initialHostId={opts?.hostId}
        initialAppearance={opts?.initialAppearance}
        initialName={opts?.initialName}
        onCancel={close}
        onCreated={(companionId, hostId) => {
          opts?.onCreated?.(companionId, hostId);
          close();
        }}
      />
    ),
    { title: api.t("companion.create.title"), cls: "wiz" },
  );
}

export function CompanionEmptySanctuary({ inbox = false }: { inbox?: boolean } = {}) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        <section className="companion-sanctuary">
          <div className="companion-sanctuary-pedestal">
            <div className="companion-sanctuary-aura" aria-hidden="true" />
            <div className="companion-sanctuary-avatar">
              <CompanionEmptyEmblem size={96} />
            </div>
          </div>
          <h2>{t("companion.empty.title")}</h2>
          <p className="companion-sanctuary-lead">{t("companion.empty.lead")}</p>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              openCompanionCreateWizard(
                api,
                inbox ? { onCreated: (companionId) => openCompanionViewTab(api, "talk", { companionId }) } : undefined,
              )
            }
          >
            <Icon name="plus" cls="xs" />
            <span>{t("companion.empty.cta")}</span>
          </button>
        </section>
      </div>
    </div>
  );
}

export function CompanionSidebarEmpty() {
  const api = useShell();
  const t = useT();
  return (
    <div className="companion-sb-empty">
      <CompanionEmptyEmblem size={56} />
      <p className="companion-sb-empty-hint">{t("companion.empty.sidebarHint")}</p>
      <button type="button" className="btn sm primary" onClick={() => openCompanionCreateWizard(api)}>
        <Icon name="plus" cls="xs" />
        <span>{t("companion.empty.cta")}</span>
      </button>
    </div>
  );
}
