// Guided Pet Creation / Adoption Wizard (.dlg.wiz) with open directory binding & offline recovery banner.
import "./pet-dest-styles.ts";
import type { ExecutorInfo, PermissionMode, PetAlertPace, PetAppearance, PetBackdropPreset } from "@ramulus/core";
import { defaultPersonaForSpecies, getPetSpecies, PET_SPECIES } from "@ramulus/pet";
import { useId, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openPairRemoteHostDialog } from "../settings/host/HostConnections.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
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
import { PetAvatar } from "./PetAvatar.tsx";
import { PetEmptyEmblem } from "./PetEmptyArt.tsx";
import { PET_BACKDROP_PRESETS } from "./pet-backdrop.ts";
import { usePetGaze } from "./pet-motion.ts";
import { usePatReaction, usePetActions, usePetSummary, usePetsDirectory } from "./use-pet.ts";

const PERM_OPTIONS: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];
const PACE_OPTIONS: readonly PetAlertPace[] = ["urgent", "normal", "all"];

function slugifyName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `pet-${Math.random().toString(36).slice(2, 6)}`;
}

export function PetOfflineBanner({ message, className = "" }: { message: string; className?: string }) {
  const api = useShell();
  const t = useT();
  const localCtrl = useLocalHostControl();
  const conn = useConnectionOverview();
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const resolvedMessage = conn.phase === "no_host" ? t("pet.empty.noHostHint") : message;
  return (
    <div className={`pet-offline-banner${className ? ` ${className}` : ""}`} role="status">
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

interface PetCreateWizardProps {
  initialHostId?: string | null | undefined;
  initialAppearance?: Partial<PetAppearance> | undefined;
  initialName?: string | undefined;
  onCancel: () => void;
  onCreated?: ((petId: string, hostId: string) => void) | undefined;
}

function PetCreateWizard({ initialHostId, initialAppearance, initialName, onCancel, onCreated }: PetCreateWizardProps) {
  const api = useShell();
  const t = useT();
  const nameInputId = useId();
  const slugInputId = useId();
  const dirInputId = useId();
  const { hostGroups } = usePetsDirectory();
  const { locale, executors, readyExecutors, defaultExecutor, defaults } = usePetSummary();
  const { createPet, selectPet, setView } = usePetActions();

  const defaultHostId = initialHostId ?? hostGroups.find((g) => g.local)?.hostId ?? hostGroups[0]?.hostId ?? "";
  const [hostId, setHostId] = useState(defaultHostId);
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdPet, setCreatedPet] = useState<{ petId: string; hostId: string; name: string } | null>(null);

  const initialSpecies = getPetSpecies(initialAppearance?.speciesId ?? "ramulus");
  const [speciesId, setSpeciesId] = useState(initialSpecies.id);
  const [colorwayId, setColorwayId] = useState(initialAppearance?.colorwayId ?? initialSpecies.defaultColorwayId);
  const [accessoryId, setAccessoryId] = useState(initialAppearance?.accessoryId ?? initialSpecies.defaultAccessoryId);
  const [backdropPreset, setBackdropPreset] = useState<PetBackdropPreset>(initialAppearance?.backdropPreset ?? "none");
  const [name, setName] = useState(initialName ?? initialSpecies.defaultPersona[locale].name);
  const [slug, setSlug] = useState("");
  const [dirMode, setDirMode] = useState<"managed" | "custom">("managed");
  const [customPath, setCustomPath] = useState("");
  const [browsingDir, setBrowsingDir] = useState(false);
  const [execMode, setExecMode] = useState<"inherit" | "override">("inherit");
  const [mainExecutor, setMainExecutor] = useState<string>(
    defaults?.mainExecutor ?? defaultExecutor?.id ?? readyExecutors[0]?.id ?? "",
  );
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(defaults?.permissionMode ?? "ask");
  const [paceOverride, setPaceOverride] = useState<PetAlertPace | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const [pinPet, setPinPet] = useState(false);

  const selectedSpecies = getPetSpecies(speciesId);
  const resolvedName = name.trim() || selectedSpecies.defaultPersona[locale].name;
  const resolvedSlug = slug.trim() ? slugifyName(slug) : slugifyName(resolvedName);
  const previewAppearance: PetAppearance = {
    speciesId: selectedSpecies.id,
    colorwayId,
    accessoryId,
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
    backdropPreset,
  };
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(selectedSpecies.id, locale);
  const wizStageRef = useRef<HTMLDivElement>(null);
  usePetGaze(wizStageRef, step === 0);
  const targetHostGroup = hostGroups.find((g) => g.hostId === hostId) ?? hostGroups[0] ?? null;
  const targetHostLive = targetHostGroup ? targetHostGroup.connection === "live" : false;
  const hasActivePetsOnHost = (targetHostGroup?.pets ?? []).some((p) => p.status !== "archived");
  const willBePrimary = !hasActivePetsOnHost || makePrimary;

  const steps = [
    { id: "identity", label: t("pet.create.stepIdentity") },
    { id: "directory", label: t("pet.create.stepDirectory") },
    { id: "executors", label: t("pet.create.stepExecutors") },
    { id: "review", label: t("pet.create.stepReview") },
  ] as const;

  const goStep = (next: number) => {
    triggerHaptic(api.platform, api.ui, "selection");
    setError(null);
    setStep(next);
    setHighest((h) => Math.max(h, next));
  };

  const pickNativeFolder = async () => {
    if (!api.platform.pickFolder) {
      setBrowsingDir((v) => !v);
      return;
    }
    const picked = await api.platform.pickFolder();
    if (picked) setCustomPath(picked);
  };

  const submitCreate = async () => {
    if (saving) return;
    if (dirMode === "custom" && !customPath.trim()) {
      setError(t("pet.dir.path"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const basePersona = defaultPersonaForSpecies(selectedSpecies.id, locale);
      const outcome = await createPet(
        {
          name: resolvedName,
          slug: resolvedSlug,
          isPrimary: willBePrimary,
          ...(pinPet ? { pinned: true } : {}),
          workspacePath: dirMode === "custom" ? customPath.trim() : null,
          appearance: previewAppearance,
          persona: {
            name: resolvedName,
            tone: basePersona.tone,
            greeting: basePersona.greeting.replace(basePersona.name, resolvedName),
            rules: basePersona.rules,
          },
          ...(execMode === "override" && mainExecutor
            ? {
                mainExec: {
                  mode: "override" as const,
                  executor: mainExecutor,
                  model: null,
                  effort: null,
                },
                permissionMode,
              }
            : {}),
          ...(paceOverride ? { paceOverride } : {}),
        },
        { hostId: targetHostGroup?.hostId ?? null, silent: true },
      );

      if (outcome.error) {
        triggerHaptic(api.platform, api.ui, "error");
        setError(outcome.error);
        return;
      }

      const result = outcome.receipt?.result as { petId?: string; hostId?: string; dataEpoch?: string } | undefined;
      const newPetId = result?.petId ?? "";
      const newHostId = result?.hostId ?? targetHostGroup?.hostId ?? "";
      const newEpoch = result?.dataEpoch ?? "";
      if (newPetId && newHostId) {
        selectPet({ hostId: newHostId, dataEpoch: newEpoch, petId: newPetId });
      }
      triggerHaptic(api.platform, api.ui, "success");
      setCreatedPet({ petId: newPetId, hostId: newHostId, name: resolvedName });
      api.overlays.toast(t("pet.create.created", { name: resolvedName }), { kind: "ok" });
    } finally {
      setSaving(false);
    }
  };

  if (createdPet) {
    return (
      <WizardDone
        icon="spark"
        title={t("pet.create.created", { name: createdPet.name })}
        sub={targetHostGroup?.hostName}
        detail={<PetAvatar appearance={previewAppearance} state="wave" size={96} glow motion="hero" />}
        actions={
          <>
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("common.close")}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (onCreated) onCreated(createdPet.petId, createdPet.hostId);
                else {
                  setView("talk");
                  onCancel();
                }
              }}
            >
              <Icon name="comment" cls="xs" />
              <span>{t("pet.wizard.goPet", { name: createdPet.name })}</span>
            </button>
          </>
        }
      />
    );
  }

  return (
    <div className="pet-wiz-shell">
      <WizardRail
        steps={steps}
        current={step}
        highest={highest}
        onSelect={goStep}
        disabled={saving}
        label={t("pet.create.title")}
      />

      {!targetHostLive ? <PetOfflineBanner message={t("pet.empty.offlineHint")} /> : null}

      <WizardStep stepKey={step}>
        {step === 0 ? (
          <>
            <WizardHead title={t("pet.wizard.step1Head")} sub={t("pet.wizard.step1Sub")} />
            <div
              ref={wizStageRef}
              className="pet-wiz-hero-stage"
              data-backdrop={backdropPreset !== "none" ? backdropPreset : undefined}
            >
              <button
                type="button"
                className="pet-stage-pet-btn"
                {...pressHandlers}
                onClick={pat}
                aria-label={`${resolvedName} · ${t("pet.pat")}`}
              >
                <PetAvatar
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
                <span className="pet-pat-bubble" role="status" aria-live="polite">
                  {bubble}
                </span>
              ) : (
                <span className="dim">{selectedSpecies.tagline[locale]}</span>
              )}
              <fieldset
                className="pet-wiz-swatches"
                aria-label={t("pet.studio.colorwayTitle")}
                style={{ border: 0, margin: 0, padding: 0 }}
              >
                {selectedSpecies.colorways.map((cw) => (
                  <button
                    key={cw.id}
                    type="button"
                    className="pet-wiz-swatch"
                    aria-label={cw.name[locale]}
                    aria-pressed={colorwayId === cw.id}
                    style={{ background: `linear-gradient(135deg, ${cw.swatch[0]} 0 54%, ${cw.swatch[1]} 54% 100%)` }}
                    onClick={() => setColorwayId(cw.id)}
                  >
                    {colorwayId === cw.id ? <Icon name="check" cls="xs" /> : null}
                  </button>
                ))}
              </fieldset>
            </div>

            <fieldset
              className="pet-wiz-species-grid"
              aria-label={t("pet.studio.speciesTitle")}
              style={{ border: 0, margin: 0, padding: 0 }}
            >
              {PET_SPECIES.map((sp) => (
                <button
                  key={sp.id}
                  type="button"
                  className="pet-wiz-species-item"
                  aria-pressed={speciesId === sp.id}
                  onClick={() => {
                    setSpeciesId(sp.id);
                    setColorwayId(sp.defaultColorwayId);
                    setAccessoryId(sp.defaultAccessoryId);
                    if (!initialName) setName(sp.defaultPersona[locale].name);
                  }}
                >
                  <PetAvatar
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

            <div className="field-row">
              <div className="field">
                <label htmlFor={nameInputId}>{t("pet.create.name")}</label>
                <input
                  id={nameInputId}
                  className="input"
                  value={name}
                  maxLength={40}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={slugInputId}>{t("pet.create.slug")}</label>
                <input
                  id={slugInputId}
                  className="input mono"
                  value={slug}
                  placeholder={resolvedSlug}
                  maxLength={64}
                  onChange={(e) => setSlug(e.target.value)}
                />
              </div>
            </div>

            {hostGroups.length > 1 ? (
              <WizardSection title={t("pet.create.host")}>
                <WizardOptionGroup mode="radio" label={t("pet.create.host")}>
                  {hostGroups.map((hg) => (
                    <WizardOptionCard
                      key={hg.hostId}
                      mode="radio"
                      compact
                      icon="server"
                      selected={hostId === hg.hostId}
                      title={hg.hostName}
                      badge={hg.route ? t(`pet.route.${hg.route}`) : undefined}
                      meta={hg.pets.length > 0 ? `${hg.pets.length} Pets` : undefined}
                      onSelect={() => setHostId(hg.hostId)}
                    />
                  ))}
                </WizardOptionGroup>
              </WizardSection>
            ) : null}
          </>
        ) : step === 1 ? (
          <>
            <WizardHead title={t("pet.create.stepDirectory")} sub={t("pet.dir.unbindBody", { path: "<petDir>" })} />
            <WizardOptionGroup mode="radio" label={t("pet.create.stepDirectory")}>
              <WizardOptionCard
                mode="radio"
                icon="folder"
                selected={dirMode === "managed"}
                title={t("pet.dir.defaultMode")}
                description={`~/.ramulus/pets/${resolvedSlug}/`}
                onSelect={() => setDirMode("managed")}
              />
              <WizardOptionCard
                mode="radio"
                icon="link"
                selected={dirMode === "custom"}
                title={t("pet.dir.customMode")}
                description={t("pet.dir.collision")}
                onSelect={() => setDirMode("custom")}
              />
            </WizardOptionGroup>

            {dirMode === "custom" ? (
              <div className="pet-wiz-dir-box">
                <label htmlFor={dirInputId} className="lbl">
                  {t("pet.dir.path")}
                </label>
                <div className="pet-wiz-dir-row">
                  <input
                    id={dirInputId}
                    className="input mono"
                    value={customPath}
                    placeholder="/path/to/workspace"
                    onChange={(e) => setCustomPath(e.target.value)}
                  />
                  <button type="button" className="btn sm" onClick={() => void pickNativeFolder()}>
                    <Icon name="folderOpen" cls="xs" />
                    <span>{t("pet.dir.browse")}</span>
                  </button>
                </div>
                {browsingDir && api.host.client ? (
                  <RemoteDirBrowser
                    client={api.host.client}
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
          </>
        ) : step === 2 ? (
          <>
            <WizardHead title={t("pet.create.stepExecutors")} sub={t("pet.cfg.executors")} />
            <WizardOptionGroup mode="radio" label={t("pet.create.stepExecutors")}>
              <WizardOptionCard
                mode="radio"
                icon="sparkles"
                selected={execMode === "inherit"}
                title={t("set.pet.inheritHost")}
                description={defaults?.mainExecutor ?? defaultExecutor?.name ?? t("pet.cfg.autoExec")}
                onSelect={() => setExecMode("inherit")}
              />
              <WizardOptionCard
                mode="radio"
                icon="agent"
                selected={execMode === "override"}
                title={t("pet.cfg.mainExec")}
                description={t("pet.cfg.mainExecSub")}
                onSelect={() => setExecMode("override")}
              />
            </WizardOptionGroup>

            {execMode === "override" ? (
              <WizardSection title={t("pet.cfg.executors")}>
                <WizardOptionGroup mode="radio" layout="grid" label={t("pet.cfg.mainExec")}>
                  {executors.map((ex: ExecutorInfo) => (
                    <WizardOptionCard
                      key={ex.id}
                      mode="radio"
                      compact
                      icon="agent"
                      selected={mainExecutor === ex.id}
                      title={ex.name}
                      meta={ex.readiness.status}
                      onSelect={() => setMainExecutor(ex.id)}
                    />
                  ))}
                </WizardOptionGroup>
                <div className="field" style={{ marginTop: 10 }}>
                  <span className="lbl">{t("pet.cfg.permission")}</span>
                  <fieldset className="seg" aria-label={t("pet.cfg.permission")}>
                    {PERM_OPTIONS.map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={permissionMode === mode}
                        onClick={() => setPermissionMode(mode)}
                      >
                        {t(`perm.${mode}`)}
                      </button>
                    ))}
                  </fieldset>
                </div>
              </WizardSection>
            ) : null}

            <WizardSection title={t("pet.cfg.pace")}>
              <fieldset className="seg" aria-label={t("pet.cfg.pace")}>
                <button type="button" aria-pressed={paceOverride === null} onClick={() => setPaceOverride(null)}>
                  {t("set.pet.inheritHost")}
                </button>
                {PACE_OPTIONS.map((p) => (
                  <button key={p} type="button" aria-pressed={paceOverride === p} onClick={() => setPaceOverride(p)}>
                    {t(`pet.cfg.pace.${p}`)}
                  </button>
                ))}
              </fieldset>
            </WizardSection>

            <WizardSection title={t("pet.backdrop.sectionTitle")}>
              <div className="pet-backdrop-grid is-compact">
                {PET_BACKDROP_PRESETS.filter((p) => p.id !== "custom").map((preset) => {
                  const selected = backdropPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`pet-backdrop-card${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => setBackdropPreset(preset.id)}
                    >
                      <span className="pet-backdrop-swatch" data-preset={preset.id} />
                      <span className="pet-backdrop-label ell">{t(preset.labelKey as Parameters<typeof t>[0])}</span>
                    </button>
                  );
                })}
              </div>
            </WizardSection>

            <WizardToggleList>
              <WizardToggleRow
                icon="pin"
                title={t("pet.list.pin")}
                description={t("pet.create.pinDesc")}
                checked={pinPet}
                onChange={setPinPet}
              />
              {hasActivePetsOnHost ? (
                <WizardToggleRow
                  icon="spark"
                  title={t("pet.primary.set")}
                  description={t("pet.primary.transferBody")}
                  checked={makePrimary}
                  onChange={setMakePrimary}
                />
              ) : null}
            </WizardToggleList>
          </>
        ) : (
          <>
            <WizardHead title={t("pet.create.stepReview")} sub={resolvedName} />
            <WizardFacts
              items={[
                { label: t("pet.create.name"), value: resolvedName },
                { label: t("pet.create.slug"), value: resolvedSlug, mono: true },
                { label: t("pet.create.host"), value: targetHostGroup?.hostName || "-" },
                {
                  label: t("pet.create.stepDirectory"),
                  value: dirMode === "custom" ? customPath.trim() : `~/.ramulus/pets/${resolvedSlug}/`,
                  mono: true,
                },
                {
                  label: t("pet.cfg.mainExec"),
                  value:
                    execMode === "inherit"
                      ? t("set.pet.inheritHost")
                      : (executors.find((e) => e.id === mainExecutor)?.name ?? mainExecutor),
                },
                { label: t("pet.primary.badge"), value: willBePrimary ? t("pet.switcher.primaryBadge") : "-" },
              ]}
            />
          </>
        )}

        {error ? (
          <p className="inline-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </p>
        ) : null}
      </WizardStep>

      <WizardFooter
        stepLabel={`${step + 1} / ${steps.length}`}
        backLabel={step > 0 ? t("pet.wizard.prev") : undefined}
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        cancelLabel={step === 0 ? t("common.cancel") : undefined}
        onCancel={step === 0 ? onCancel : undefined}
        primaryType="button"
        primaryLabel={step < steps.length - 1 ? t("pet.wizard.next") : t("pet.create.finish")}
        primaryArrow={step < steps.length - 1}
        primaryDisabled={saving || (step === steps.length - 1 && !targetHostLive)}
        onPrimary={step < steps.length - 1 ? () => goStep(step + 1) : () => void submitCreate()}
      />
    </div>
  );
}

export function openPetCreateWizard(
  api: ShellApi,
  opts?: {
    hostId?: string | null;
    initialAppearance?: Partial<PetAppearance>;
    initialName?: string;
    onCreated?: (petId: string, hostId: string) => void;
  },
) {
  return api.overlays.dialog(
    (close) => (
      <PetCreateWizard
        initialHostId={opts?.hostId}
        initialAppearance={opts?.initialAppearance}
        initialName={opts?.initialName}
        onCancel={close}
        onCreated={(petId, hostId) => {
          opts?.onCreated?.(petId, hostId);
          close();
        }}
      />
    ),
    { title: api.t("pet.create.title"), cls: "wiz" },
  );
}

export function PetEmptySanctuary() {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  return (
    <div className="pet-doc-scroll">
      <div className="pet-doc">
        {!conn.online ? (
          <PetOfflineBanner message={conn.tipText || conn.statusText || t("pet.hostOfflineBanner")} />
        ) : null}
        <section className="pet-sanctuary">
          <div className="pet-sanctuary-pedestal">
            <div className="pet-sanctuary-aura" aria-hidden="true" />
            <div className="pet-sanctuary-avatar">
              <PetEmptyEmblem size={96} />
            </div>
          </div>
          <h2>{t("pet.empty.title")}</h2>
          <p className="pet-sanctuary-lead">{t("pet.empty.lead")}</p>
          <button type="button" className="btn primary" onClick={() => openPetCreateWizard(api)}>
            <Icon name="plus" cls="xs" />
            <span>{t("pet.empty.cta")}</span>
          </button>
        </section>
      </div>
    </div>
  );
}

export function PetSidebarEmpty() {
  const api = useShell();
  const t = useT();
  return (
    <div className="pet-sb-empty">
      <PetEmptyEmblem size={56} />
      <p className="pet-sb-empty-hint">{t("pet.empty.sidebarHint")}</p>
      <button type="button" className="btn sm primary" onClick={() => openPetCreateWizard(api)}>
        <Icon name="plus" cls="xs" />
        <span>{t("pet.empty.cta")}</span>
      </button>
    </div>
  );
}
