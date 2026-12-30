// Shared Ramulus Voice Dictation UI primitives:
// - `VoiceDictationButton`: circular composer mic button with starting/listening/transcribing states
// - `VoiceDictationBar`: concentric recording, live waveform, transcribing, and error-recovery dock
//   shared by Workbench Composer, Companion Composer, and Settings › Voice live test.
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { formatChordText } from "../state/shortcuts.ts";
import { useShortcutChord } from "../state/ui-store.ts";
import { formatDictationDuration, useVoiceLevels, type VoiceDictationController } from "./use-voice-dictation.ts";

const BAR_SLOTS = [
  { id: "w0", weight: 0.42 },
  { id: "w1", weight: 0.58 },
  { id: "w2", weight: 0.74 },
  { id: "w3", weight: 0.88 },
  { id: "w4", weight: 0.96 },
  { id: "w5", weight: 1.0 },
  { id: "w6", weight: 0.95 },
  { id: "w7", weight: 1.0 },
  { id: "w8", weight: 0.95 },
  { id: "w9", weight: 1.0 },
  { id: "w10", weight: 0.94 },
  { id: "w11", weight: 0.86 },
  { id: "w12", weight: 0.72 },
  { id: "w13", weight: 0.56 },
  { id: "w14", weight: 0.42 },
] as const;

export function VoiceDictationButton({
  voice,
  disabled,
}: {
  voice: VoiceDictationController & { undo?: (() => void) | undefined };
  disabled?: boolean | undefined;
}) {
  const t = useT();
  const env = useDeviceEnvironment();
  const voiceKbd = useShortcutChord("voice-dictate");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const listening = voice.phase === "listening";
  const busy = voice.phase === "starting" || voice.phase === "transcribing";
  const label = listening
    ? t("chat.dictateStop")
    : voice.phase === "transcribing"
      ? t("chat.dictateTranscribing")
      : voice.phase === "starting"
        ? t("chat.dictateStarting")
        : t("chat.dictateStart");

  return (
    <>
      {voice.undo ? (
        <button
          type="button"
          className="chip icon voice-undo"
          aria-label={t("chat.dictateUndo")}
          data-tip={t("chat.dictateUndo")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={voice.undo}
        >
          <Icon name="undo" />
        </button>
      ) : null}
      <button
        type="button"
        className={`chip icon voice-btn${listening ? " on is-listening" : busy ? " is-transcribing" : voice.phase === "error" ? " is-error" : ""}`}
        data-voice-state={voice.phase}
        disabled={!listening && (disabled || busy || voice.phase === "review" || voice.phase === "confirming")}
        aria-pressed={listening}
        aria-busy={busy || undefined}
        aria-label={label}
        aria-keyshortcuts={voiceKbd ? formatChordText(voiceKbd) : undefined}
        data-tip={listening ? undefined : label}
        data-kbd={isVirtualKb ? undefined : voiceKbd}
        onPointerEnter={voice.warmup}
        onFocus={voice.warmup}
        onMouseDown={(e) => e.preventDefault()}
        onClick={voice.toggle}
      >
        {busy ? <span className="spin" aria-hidden="true" /> : <Icon name={listening ? "stop" : "mic"} />}
      </button>
    </>
  );
}

export function VoiceDictationBar({
  voice,
  compact = false,
  inlinePreview = false,
  stopButton,
  hideSettingsAction = false,
}: {
  voice: VoiceDictationController;
  compact?: boolean | undefined;
  inlinePreview?: boolean;
  stopButton?: ReactNode;
  /** Hide the "Voice" settings jump button when already mounted inside Settings › Voice. */
  hideSettingsAction?: boolean | undefined;
}) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const voiceKbd = useShortcutChord("voice-dictate");
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const audioFileInputRef = useRef<HTMLInputElement>(null);
  const captionRef = useRef<HTMLSpanElement>(null);
  const [details, setDetails] = useState(false);
  const levels = useVoiceLevels(voice);
  const { phase, error, interimText } = voice;
  useLayoutEffect(() => {
    if (phase === "idle") setDetails(false);
    const caption = captionRef.current;
    if (caption && interimText) caption.scrollTop = caption.scrollHeight;
  }, [interimText, phase]);

  const listening = phase === "listening";
  const reviewing = phase === "review";
  const confirmAction = reviewing || phase === "confirming";
  const [confirmationReady, setConfirmationReady] = useState(false);
  useLayoutEffect(() => {
    if (!confirmAction) {
      setConfirmationReady(false);
      return;
    }
    // The previous mic or Done button can occupy the same hit target.
    // A second tap must never authorize an upload or remote input.
    const id = window.setTimeout(() => setConfirmationReady(true), 400);
    return () => window.clearTimeout(id);
  }, [confirmAction]);

  const busy = phase === "starting" || phase === "transcribing";
  if (phase === "idle") return null;
  const browser = voice.mode === "os_dictation";
  const quiet = listening && voice.silenceWarning && !interimText;
  const route = browser
    ? t("voice.mode.os_dictation")
    : voice.usesCloud
      ? t("voice.cloud.externalMode")
      : t("voice.mode.local_model");
  const routeLabel = [route, voice.targetHostName, !browser && voice.targetModelLabel].filter(Boolean).join(" · ");
  const status =
    phase === "starting"
      ? t("chat.dictateStarting")
      : phase === "transcribing"
        ? t("chat.dictateTranscribing")
        : t("chat.dictating");
  const doneLabel = reviewing
    ? t("chat.dictateRemote")
    : phase === "confirming"
      ? t("common.confirm")
      : t("chat.dictateDone");
  const cancelLabel = error || reviewing || voice.confirmation ? t("common.close") : t("chat.dictateCancel");
  const cancel = (
    <button
      type="button"
      className="voice-dock-cancel"
      aria-label={cancelLabel}
      data-tip={cancelLabel}
      data-kbd={isVirtualKb ? undefined : "Esc"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={error ? voice.dismissError : voice.cancel}
    >
      <Icon name="x" cls="sm" />
    </button>
  );

  return (
    <div
      className={`composer-voice-status voice-dock${compact ? " is-compact" : ""}`}
      data-state={phase}
      data-silence={quiet || undefined}
    >
      {error ? (
        <>
          <div className="voice-dock-row">
            <span className="voice-dock-text" role="alert">
              {error.message}
            </span>
            {stopButton}
            {cancel}
          </div>
          <div className="voice-dock-acts">
            {error.canUploadFile ? (
              <>
                <input
                  ref={audioFileInputRef}
                  type="file"
                  accept="audio/*"
                  hidden
                  tabIndex={-1}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) voice.transcribeFile(file);
                  }}
                />
                <button type="button" className="btn sm" onClick={() => audioFileInputRef.current?.click()}>
                  <Icon name="clip" cls="xs" />
                  {t("chat.dictateUploadAudio")}
                </button>
              </>
            ) : null}
            {error.canOpenMicPermission ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  voice.dismissError();
                  api.openSettings("systemPermissions", "sysPerm.microphone");
                }}
              >
                <Icon name="lock" cls="xs" />
                {t("voice.micPermissionLink")}
              </button>
            ) : null}
            {error.canOpenSettings && !hideSettingsAction ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  voice.dismissError();
                  api.openSettings("voice", "voice.sttSection");
                }}
              >
                <Icon name="sliders" cls="xs" />
                {t("voice.title")}
              </button>
            ) : null}
            {!error.canUploadFile && (!error.canOpenSettings || error.canRetry) ? (
              <button
                type="button"
                className="btn sm"
                onClick={voice.toggle}
                data-tip={error.canRetry ? t("chat.dictateReplace") : undefined}
              >
                <Icon name="mic" cls="xs" />
                {t("chat.dictateRecordAgain")}
              </button>
            ) : null}
            {error.canRetry ? (
              <button type="button" className="btn sm primary" onClick={voice.retry}>
                <Icon name="reload" cls="xs" />
                {t("common.retry")}
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          {!inlinePreview && interimText ? (
            <span ref={captionRef} className={`voice-dock-text${reviewing ? "" : " is-interim"}`}>
              {interimText}
            </span>
          ) : null}
          {voice.confirmation ? (
            <span role="status" className="voice-dock-text">
              {voice.confirmation}
            </span>
          ) : null}
          {quiet ? (
            <span role="status" className="voice-dock-text">
              {t("chat.dictateSilenceHint")}
            </span>
          ) : null}
          {details && voice.mode ? <span className="voice-dock-text">{routeLabel}</span> : null}
          <div className="voice-dock-row">
            {cancel}
            {listening || busy ? (
              <>
                {!quiet ? (
                  <span role="status" className="sr-only">
                    {status}
                  </span>
                ) : null}
                {listening && voice.hasMeter ? (
                  <span className="voice-wave" aria-hidden="true">
                    {BAR_SLOTS.map((slot, idx) => (
                      <span
                        key={slot.id}
                        className="voice-wave-bar"
                        style={
                          {
                            "--bar-level": Math.min(1, 0.16 + (levels[idx] ?? 0) * slot.weight).toFixed(3),
                          } as React.CSSProperties
                        }
                      />
                    ))}
                  </span>
                ) : listening ? (
                  <span className="voice-dock-mic" aria-hidden="true">
                    <Icon name="mic" />
                  </span>
                ) : null}
                <span className="voice-dock-timer num" aria-hidden="true">
                  {formatDictationDuration(voice.elapsedMs)}
                </span>
              </>
            ) : null}
            <span className="voice-dock-space" />
            {voice.mode ? (
              <button
                type="button"
                className="voice-dock-target"
                aria-label={routeLabel}
                data-tip={routeLabel}
                aria-expanded={details}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setDetails(!details)}
              >
                <Icon
                  name={browser ? "globe" : voice.usesCloud ? "cloud" : voice.isRemoteTarget ? "server" : "monitor"}
                />
                {voice.isRemoteTarget && voice.targetHostName ? (
                  <span className="ell">{voice.targetHostName}</span>
                ) : null}
              </button>
            ) : null}
            {stopButton}
            <button
              type="button"
              className="voice-dock-done"
              disabled={busy || (confirmAction && !confirmationReady)}
              aria-label={busy ? status : doneLabel}
              data-tip={busy ? status : doneLabel}
              data-kbd={!isVirtualKb && listening ? voiceKbd : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={listening ? voice.finish : voice.accept}
            >
              {busy ? <span className="spin" aria-hidden="true" /> : <Icon name={reviewing ? "keyboard" : "check"} />}
              {!listening && !busy ? <span>{doneLabel}</span> : null}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
