import {
  type ComputerTarget,
  type StudioCapture,
  type StudioResult,
  studioCursorAllowed,
  studioFrameRates,
  studioInputMatches,
  studioInputSource,
} from "@ramulus/core";
import { type ReactNode, type Ref, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { cameraAllowed, isStudioDesktop } from "./camera.ts";
import { type PickAction, recorder, type StudioStep } from "./float.ts";
import { QuickPicker } from "./QuickPicker.tsx";
import { RegionPicker } from "./RegionPicker.tsx";
import { useMicPreview } from "./use-mic-preview.ts";

type Region = NonNullable<StudioCapture["region"]>;
export function CaptureSetup({
  caps,
  previous,
  resumeButton,
  suspended = false,
  busy,
  hasCamera,
  cameraSettings,
  onCamera,
  fps,
  setFps,
  onWindow,
  refreshCapabilities,
  onStart,
  onFloat,
  quick,
}: {
  caps: StudioResult["capabilities"];
  previous: StudioCapture | undefined;
  resumeButton?: Ref<HTMLButtonElement>;
  suspended?: boolean;
  busy: boolean;
  hasCamera: boolean;
  cameraSettings?: ReactNode;
  onWindow?: (enabled: boolean) => void;
  refreshCapabilities?: () => void;
  fps: StudioCapture["fps"];
  setFps: (fps: StudioCapture["fps"]) => void;
  onCamera: (enabled: boolean) => void;
  quick?:
    | {
        workspace: string;
        agentId: string;
        agents: { id: string; title: string }[];
        setAgent: (id: string) => void;
        error: string;
        finish: (step?: StudioStep) => void;
        cameras: { id: string; label: string }[];
        cameraId: string;
        cameraActual: string;
        cameraLimited?: boolean;
        resolution: number;
        configureCamera: (id: string, resolution: number) => void;
        cutout: boolean;
        toggleCutout?: (() => void) | undefined;
        previewHidden: boolean;
        togglePreview: () => void;
      }
    | undefined;
  onFloat?: (() => void) | undefined;
  onStart: (capture: StudioCapture) => void;
}) {
  const api = useShell();
  const computer = api.host.client.computer;
  const rates = studioFrameRates(caps.fps120);
  const chooseRate = (value: number | undefined) => {
    const next = rates.find((rate) => rate === value);
    if (next) setFps(next);
  };
  const t = useT();
  const locale = useLocale();
  const [targets, setTargets] = useState<ComputerTarget[]>();
  // The previous take seeds this setup once. Camera loss or a locale
  // change must never replace the window the operator has since authorized.
  const [initial] = useState(previous);
  const initialized = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<ComputerTarget | null>(null);
  useEffect(() => onWindow?.(selected?.kind === "window"), [onWindow, selected]);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [micRequested, setMicRequested] = useState(previous?.microphone ?? false);
  const audio = useMicPreview((issue) => {
    setRemaining(null);
    setChecking(false);
    setError(t(issue));
  }, caps.microphoneSelection);
  const mic = audio.enabled;
  const checkMic = micRequested && !mic && !audio.pending;
  const endMic = audio.end;
  useEffect(() => {
    if (suspended || !caps.microphone || (audio.id && !caps.microphoneSelection)) endMic();
  }, [suspended, caps.microphone, caps.microphoneSelection, audio.id, endMic]);
  const toggleMic = (checked: boolean) => {
    setError("");
    setMicRequested(checked);
    void audio.toggle(checked, checked && checkMic && caps.microphoneSelection ? audio.id : "");
  };
  const chooseMic = (id: string) => {
    if (
      !caps.microphoneSelection ||
      !caps.microphone ||
      audio.pending ||
      (id && !audio.inputs.some((input) => input.id === id))
    )
      return;
    setError("");
    void audio.toggle(true, id);
  };
  const [system, setSystem] = useState(previous?.systemAudio ?? false);
  const [appAudio, setAppAudio] = useState(false);
  const [region, setRegion] = useState<Region | undefined>(previous?.region);
  const [reselect, setReselect] = useState<string>();
  const missingRegion = !!selected && selected.id === reselect && !region;
  const [delay, setDelay] = useState(3);
  const [spoken, setSpoken] = useState(previous?.spokenMarkers ?? false);
  const [separateCursor, setSeparateCursor] = useState(false);
  const [shortcutHints, setShortcutHints] = useState(false);
  const canCursor =
    !!selected && selected.onCurrentSpace !== false && studioCursorAllowed(caps, region ? "region" : selected.kind);
  const canShortcuts = selected?.kind === "window" && selected.onCurrentSpace !== false && caps.shortcutHints === true;
  const cursorDescription = t(
    canCursor
      ? "studio.region.cursorHint"
      : caps.cursorUnavailable === "protected"
        ? "studio.input.protected"
        : caps.cursorUnavailable === "permission"
          ? "studio.input.permission"
          : "studio.input.unsupported",
  );
  const changeRegion = (next: Region | undefined) => {
    setRegion(next);
    if (next) setReselect(undefined);
    setSeparateCursor(false);
    setShortcutHints(false);
  };
  const [remaining, setRemaining] = useState<number | null>(null);
  const listError = useEffectEvent((err: unknown) => setError(formatUserError(err, t)));
  const regionChanged = useEffectEvent(() => setError(t("studio.region.changed")));
  useEffect(() => {
    if (initialized.current) {
      // A new Host connection or recording permission requires reselection.
      setTargets(undefined);
      setSelected(null);
      setRegion(undefined);
      setAppAudio(false);
      setSystem(false);
      setShortcutHints(false);
      setSeparateCursor(false);
      setChecking(false);
      setRemaining(null);
    }
    if (!caps.recording) return;
    const ac = new AbortController();
    void computer
      .listTargets({ signal: ac.signal })
      .then((list) => {
        if (ac.signal.aborted) return;
        setTargets(list);
        const prior = !initialized.current && refresh === 0 ? list.find((x) => x.id === initial?.targetId) : undefined;
        initialized.current = true;
        if (initial?.region && (!prior || !initial.inputSource || !studioInputMatches(initial.inputSource, prior))) {
          setRegion(undefined);
          setReselect(initial.targetId);
          regionChanged();
          setSelected(null);
          return;
        }
        setSelected(prior ?? null);
      })
      .catch((err) => {
        if (!ac.signal.aborted) listError(err);
      });
    return () => ac.abort();
  }, [caps.recording, computer, initial, refresh]);
  const allowApp = !!caps.applicationAudio && selected?.kind === "window";
  const allowSystem = caps.systemAudio && selected?.kind === "display" && !region;
  const cameraAvailable =
    isStudioDesktop() && caps.camera && (cameraAllowed(selected) || (!selected && (!!quick || hasCamera)));
  const starting = useRef(false);
  const canStart =
    caps.recording &&
    !!selected &&
    !busy &&
    !suspended &&
    !missingRegion &&
    (!region || caps.region) &&
    !audio.pending &&
    !checkMic;
  const [requested, setRequested] = useState({ camera: false, computer });
  const countDown = () => {
    setRequested({ camera: hasCamera, computer });
    setRemaining(delay);
  };
  const invalidated =
    suspended ||
    !caps.recording ||
    requested.computer !== computer ||
    (requested.camera && (!hasCamera || !caps.camera)) ||
    !!(region && !caps.region) ||
    (mic && (!caps.microphone || (!!audio.id && !caps.microphoneSelection))) ||
    (shortcutHints && !canShortcuts) ||
    (separateCursor && !canCursor) ||
    (appAudio && !allowApp) ||
    (system && !caps.systemAudio);
  useLayoutEffect(() => {
    if (!caps.recording || !canShortcuts) setShortcutHints(false);
    if (!caps.recording || !canCursor) setSeparateCursor(false);
    if (!caps.recording || !allowApp) setAppAudio(false);
    if (!caps.recording || !caps.systemAudio) setSystem(false);
  }, [caps.recording, canShortcuts, canCursor, allowApp, caps.systemAudio]);
  const begin = async (signal: AbortSignal) => {
    if (!selected || !canStart) {
      setRemaining(null);
      return;
    }
    setChecking(true);
    setError("");
    try {
      const list = await computer.listTargets({ signal });
      if (signal.aborted) return;
      const found = list.find((x) => x.id === selected.id);
      if (!found || !studioInputMatches(studioInputSource(selected), found)) {
        setSelected(null);
        setTargets(list);
        if (region) setReselect(selected.id);
        changeRegion(undefined);
        onCamera(false);
        setError(t(region ? "studio.region.changed" : "studio.changed"));
        return;
      }
      if (mic && (!caps.microphone || (audio.id && !caps.microphoneSelection) || !audio.live())) {
        audio.end();
        setError(t("studio.micLost"));
        return;
      }
      audio.end();
      starting.current = true;
      await onStart({
        targetId: selected.id,
        fps,
        microphone: mic,
        ...(mic && audio.id && caps.microphoneSelection ? { microphoneName: audio.label } : {}),
        ...(mic && spoken ? { spokenMarkers: true } : {}),
        systemAudio: allowSystem && system,
        ...(allowApp && appAudio ? { applicationAudio: true } : {}),
        ...(region ||
        (canCursor && separateCursor && caps.separateCursorTargets !== undefined) ||
        (canShortcuts && shortcutHints)
          ? { inputSource: studioInputSource(selected) }
          : {}),
        ...(canCursor && separateCursor ? { separateCursor: true } : {}),
        ...(canShortcuts && shortcutHints ? { shortcutHints: true } : {}),
        camera: hasCamera && cameraAvailable,
        ...(selected.kind === "display" && region ? { region } : {}),
      });
    } catch (err) {
      if (!signal.aborted) setError(formatUserError(err, t));
    } finally {
      starting.current = false;
      if (!signal.aborted) {
        setChecking(false);
        setRemaining(null);
      }
    }
  };
  const beginChecked = useEffectEvent(begin);
  // Abort the in-flight identity check in the same commit that loses a
  // requested track. A late Host reply cannot start a different capture.
  useLayoutEffect(() => {
    if (remaining === null) return;
    if (invalidated) {
      setRemaining(null);
      setChecking(false);
      return;
    }
    const ac = new AbortController();
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !starting.current) {
        ac.abort();
        e.preventDefault();
        e.stopPropagation();
        setChecking(false);
        setRemaining(null);
      }
    };
    window.addEventListener("keydown", cancel, true);
    const timer = setTimeout(
      () => {
        if (remaining === 0) void beginChecked(ac.signal);
        else setRemaining(remaining - 1);
      },
      remaining ? 1000 : 0,
    );
    return () => {
      ac.abort();
      clearTimeout(timer);
      window.removeEventListener("keydown", cancel, true);
    };
  }, [remaining, invalidated]);
  const refreshTargets = () => {
    refreshCapabilities?.();
    setError("");
    setShortcutHints(false);
    setSeparateCursor(false);
    setAppAudio(false);
    setSystem(false);
    onCamera(false);
    setTargets(undefined);
    if (region && selected) setReselect(selected.id);
    setSelected(null);
    setRegion(undefined);
    setRefresh((v) => v + 1);
  };
  const pickRef = useRef<(m: PickAction) => void>(() => {});
  pickRef.current = (m) => {
    if (!quick || checking || starting.current || (busy && m.action !== "close")) return;
    if (m.action === "cancel" || (m.action === "close" && remaining !== null)) {
      setRemaining(null);
      return;
    }
    if (m.action === "close") {
      quick.finish();
      return;
    }
    if (remaining !== null) return;
    const source = targets?.find((t) => t.id === m.id);
    switch (m.action) {
      case "select":
        if (!source || (m.region && (source.kind !== "display" || !caps.region))) return;
        if (source.id !== selected?.id) {
          if (hasCamera && !cameraAllowed(source)) onCamera(false);
        }
        setAppAudio(false);
        setSelected(source);
        changeRegion(m.region);
        if (source.kind !== "display" || m.region) setSystem(false);
        setError("");
        return;
      case "micDevice":
        if (mic) chooseMic(m.id ?? "");
        return;
      case "mic":
        if (caps.microphone && !audio.pending) toggleMic(!mic);
        return;
      case "appAudio":
        if (allowApp && selected?.id === m.id) setAppAudio(!appAudio);
        return;
      case "system":
        if (allowSystem) setSystem(!system);
        return;
      case "camera":
        if (cameraAvailable) onCamera(!hasCamera);
        return;
      case "configureCamera":
        if (
          cameraAvailable &&
          hasCamera &&
          typeof m.id === "string" &&
          (!m.id || quick.cameras.some((c) => c.id === m.id)) &&
          m.value !== undefined &&
          [720, 1080, 2160].includes(m.value)
        )
          quick.configureCamera(m.id, m.value);
        return;
      case "cursor":
        if (canCursor) setSeparateCursor((v) => !v);
        return;
      case "shortcutHints":
        if (canShortcuts && selected?.id === m.id) setShortcutHints((v) => !v);
        return;
      case "spoken":
        if (mic) setSpoken((v) => !v);
        return;
      case "cutout":
        if (hasCamera) quick.toggleCutout?.();
        return;
      case "preview":
        if (hasCamera) quick.togglePreview();
        return;
      case "delay":
        if (m.value !== undefined && [0, 3, 5, 10].includes(m.value)) setDelay(m.value);
        return;
      case "fps":
        chooseRate(m.value);
        return;
      case "agent":
        if (!m.id || quick.agents.some((a) => a.id === m.id)) quick.setAgent(m.id ?? "");
        return;
      case "refresh":
        refreshTargets();
        return;
      case "details":
        quick.finish("record");
        return;
      case "projects":
        quick.finish("recent");
        return;
      case "import":
        quick.finish("import");
        return;
      case "record":
        if (checkMic) quick.finish("record");
        else if (canStart) countDown();
        return;
    }
  };
  useEffect(() => {
    if (!quick) return;
    const listen = (event: Event) => pickRef.current((event as CustomEvent<PickAction>).detail);
    window.addEventListener("ramulus:studio-pick", listen);
    return () => window.removeEventListener("ramulus:studio-pick", listen);
  }, [quick]);
  useEffect(() => {
    if (!quick || starting.current) return;
    let valid = true;
    const bridge = recorder();
    if (bridge)
      void bridge
        .prepare({
          workspace: quick.workspace,
          targets: targets ?? [],
          selected: selected?.id ?? null,
          region,
          mic,
          micLabel: audio.label,
          ...(mic && caps.microphoneSelection ? { microphones: audio.inputs, micId: audio.id } : {}),
          spoken,
          canCursor,
          cursorDescription,
          separateCursor: canCursor && separateCursor,
          canShortcuts,
          shortcutHints: canShortcuts && shortcutHints,
          shortcutLabel: t("studio.input.capture"),
          shortcutDescription: t(canShortcuts ? "studio.input.hint" : "studio.input.blocked"),
          cameras: quick.cameras,
          cameraId: quick.cameraId,
          resolution: quick.resolution,
          cameraActual: quick.cameraActual,
          cameraLimited: quick.cameraLimited,
          camera: hasCamera,
          supportsApplicationAudio: caps.applicationAudio === true,
          applicationAudio: allowApp,
          system: allowApp ? appAudio : allowSystem && system,
          canMic: caps.microphone,
          canSystem: allowSystem || allowApp,
          canCamera: cameraAvailable,
          canRegion: caps.region,
          delay,
          fps,
          fps120: caps.fps120 === true,
          remaining,
          previewHidden: quick.previewHidden,
          cutout: quick.cutout,
          canCutout: !!quick.toggleCutout,
          agents: quick.agents,
          agentId: quick.agentId,
          error: error || quick.error || (targets && !targets.length ? t("studio.noTargets") : ""),
          loading: !targets && !error,
          pending: busy || checking || audio.pending,
        })
        .catch(() => false)
        .then((shown) => {
          if (valid && !shown) quick.finish("record");
        });
    return () => {
      valid = false;
    };
  }, [
    quick,
    checking,
    targets,
    selected,
    region,
    mic,
    hasCamera,
    allowSystem,
    allowApp,
    appAudio,
    system,
    caps,
    cameraAvailable,
    delay,
    fps,
    remaining,
    error,
    t,
    busy,
    audio.pending,
    audio.label,
    audio.id,
    audio.inputs,
    spoken,
    canCursor,
    cursorDescription,
    canShortcuts,
    shortcutHints,
    separateCursor,
  ]);
  if (quick) return <meter hidden ref={audio.meter} aria-label={t("studio.mic")} min={0} max={1} value={0} />;
  if (!caps.recording) return <p>{t("studio.unavailable")}</p>;
  return (
    <div className="vs-stack">
      <div className="vs-row">
        <strong>{t("studio.choose")}</strong>
        {onFloat ? (
          <button
            type="button"
            className="btn"
            disabled={busy || checking || remaining !== null || audio.pending}
            onClick={onFloat}
          >
            <Icon name="panels" />
            {t("studio.toolbar")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn ghost"
          disabled={busy || checking || remaining !== null}
          onClick={refreshTargets}
        >
          <Icon name="reload" />
          {t("studio.refresh")}
        </button>
      </div>
      {error ? (
        <div role="alert" className="vs-alert">
          {error}
        </div>
      ) : null}
      {!targets && !error ? <SurfacePending variant="inline" /> : null}
      {targets && !targets.length ? <p>{t("studio.noTargets")}</p> : null}
      <fieldset className="vs-stack" disabled={busy || remaining !== null}>
        {targets?.length ? (
          <QuickPicker
            targets={targets}
            selected={selected}
            disabled={busy || remaining !== null}
            onSelect={(item) => {
              if (item.id !== selected?.id) {
                onCamera(false);
                changeRegion(undefined);
                setAppAudio(false);
                setSystem(false);
                setSelected(item);
                setError(item.id === reselect ? t("studio.region.changed") : "");
              }
            }}
          />
        ) : null}
        {selected && caps.region && selected.kind === "display" ? (
          <RegionPicker
            key={selected.id}
            target={selected}
            value={region}
            onChange={changeRegion}
            disabled={busy || remaining !== null}
          />
        ) : null}
        <WizardToggleList>
          {mic ? (
            <WizardToggleRow
              title={t("studio.spoken")}
              description={t("studio.spokenHint")}
              checked={spoken}
              onChange={setSpoken}
            />
          ) : null}
          {selected ? (
            <WizardToggleRow
              icon="cursor"
              title={t("studio.region.cursor")}
              disabled={!canCursor}
              checked={canCursor && separateCursor}
              onChange={setSeparateCursor}
              description={cursorDescription}
            />
          ) : null}
          {selected?.kind === "window" ? (
            <WizardToggleRow
              title={t("studio.input.capture")}
              checked={canShortcuts && shortcutHints}
              disabled={!canShortcuts}
              onChange={setShortcutHints}
              description={t(canShortcuts ? "studio.input.hint" : "studio.input.blocked")}
            />
          ) : null}
          <WizardToggleRow
            icon="mic"
            title={t("studio.mic")}
            checked={mic}
            disabled={!caps.microphone || audio.pending}
            onChange={toggleMic}
            description={
              mic && isStudioDesktop() ? (
                <meter ref={audio.meter} aria-label={t("studio.mic")} min={0} max={1} value={0} />
              ) : undefined
            }
          />
          <WizardToggleRow
            icon="camera"
            title={t("studio.camera")}
            description={!cameraAvailable ? t("studio.cameraOnly") : undefined}
            checked={hasCamera}
            disabled={!cameraAvailable}
            onChange={onCamera}
          />
          <WizardToggleRow
            icon="volume"
            title={t(allowApp ? "studio.appAudio" : "studio.system")}
            checked={allowApp ? appAudio : allowSystem && system}
            description={
              allowApp
                ? t("studio.appAudioHint")
                : !allowSystem
                  ? t(
                      selected?.kind === "display" && !region && caps.region
                        ? "studio.systemProtected"
                        : "studio.systemHint",
                    )
                  : undefined
            }
            disabled={!allowApp && !allowSystem}
            onChange={allowApp ? setAppAudio : setSystem}
          />
        </WizardToggleList>
        {checkMic ? (
          <div className="vs-row">
            <span role="status">{t("studio.mix.checkMic")}</span>
            <button className="btn sm" type="button" onClick={() => toggleMic(false)}>
              {t("studio.mix.withoutMic")}
            </button>
          </div>
        ) : null}
        {mic && caps.microphoneSelection && isStudioDesktop() ? (
          <label className="vs-inline">
            {t("studio.mix.input")}
            <select
              className="input"
              value={audio.id}
              disabled={busy || checking || audio.pending || remaining !== null}
              onChange={(e) => chooseMic(e.currentTarget.value)}
            >
              <option value="">{t("studio.mix.defaultInput")}</option>
              {audio.inputs.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {hasCamera && cameraAvailable ? cameraSettings : null}
        <div className="vs-row">
          <label className="vs-inline">
            {t("studio.fps")}
            <select className="input" disabled={busy} value={fps} onChange={(e) => chooseRate(Number(e.target.value))}>
              {rates.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString(locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="vs-inline">
            {t("studio.delay")}
            <select className="input" value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {[0, 3, 5, 10].map((n) => (
                <option key={n} value={n}>
                  {n ? t("duration.s", { s: n }) : t("studio.none")}
                </option>
              ))}
            </select>
          </label>
        </div>
      </fieldset>
      <div className="vs-row vs-foot">
        <span className="ell">{selected?.label}</span>
        {remaining !== null ? (
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => {
              setChecking(false);
              setRemaining(null);
            }}
          >
            {busy ? (
              <span className="spin" role="status" aria-label={t("common.loading")} />
            ) : checking ? (
              t("common.cancel")
            ) : (
              `${t("common.cancel")} · ${remaining.toLocaleString(locale)}`
            )}
          </button>
        ) : (
          <button className="btn primary" type="button" ref={resumeButton} disabled={!canStart} onClick={countDown}>
            <Icon name="play" cls="sm" />
            {t(previous ? "studio.resume" : "studio.start")}
          </button>
        )}
      </div>
    </div>
  );
}
