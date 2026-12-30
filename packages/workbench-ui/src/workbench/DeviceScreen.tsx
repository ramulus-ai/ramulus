import { DeviceVideoEmptyStream, DeviceVideoKeyframeTimeout, type HostClient, HostRequestError } from "@ramulus/client";
import { NATIVE_APK_MAX_BYTES, type NativeDevice, type NativeDeviceAction } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ApkInstall } from "../native-operation.ts";
import { saveClientFileDetailed } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { usePresence } from "../ui/use-presence.ts";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { DeviceApps } from "./DeviceApps.tsx";
import { DeviceFiles } from "./DeviceFiles.tsx";
import { DeviceLogs } from "./DeviceLogs.tsx";
import { type DeviceBaseline, type DeviceCapture, DeviceReview } from "./DeviceReview.tsx";
import { DeviceSnapshots } from "./DeviceSnapshots.tsx";
import { DeviceBoot, DeviceStatus } from "./DeviceStatus.tsx";
import { type DeviceTransition, DeviceViewport } from "./DeviceViewport.tsx";
import { deviceInputMenu } from "./device-controls.ts";
import { returnToPane } from "./device-motion.ts";
import type { DeviceSession } from "./device-session.ts";
import { renderDeviceVideo } from "./device-video.ts";
import { frameDelay } from "./device-viewport.ts";

type Props = {
  devices: NonNullable<HostClient["nativeDevices"]>;
  device: NativeDevice;
  visible: boolean;
  disconnected?: boolean;
  paneId: string;
  workspace: string | null;
  capture: number;
  session?: DeviceSession;
  initialPanel?: DevicePanel | undefined;
  snapshots?: boolean;
  management?: boolean;
  androidKeyboard?: boolean;
  androidPreview?: boolean;
  androidVideo?: boolean;
  androidContact?: boolean;
  androidArtwork?: boolean;
  fileInstance?: string | undefined;
  contactPending?: boolean;
  inputPending?: boolean;
  heading?: ReactNode;
  menu?: MenuItem[];
  warning?: ReactNode;
  busy: boolean;
  installing?: boolean;
  perform: (action: NativeDeviceAction | ApkInstall, onSuccess?: (opened?: boolean) => void) => Promise<void>;
};

export const panelIcons = {
  screen: "phone",
  apps: "panels",
  files: "folder",
  snapshots: "clock",
  logs: "term",
} as const;
export type DevicePanel = keyof typeof panelIcons;

// The list and preview must agree on which panels can open without a screen read.
export function devicePanels({
  devices,
  device,
  management,
  snapshots,
  fileInstance,
}: Pick<Props, "devices" | "device" | "management" | "snapshots" | "fileInstance">) {
  const modes: DevicePanel[] = ["screen"];
  if (management && devices.apps) modes.push("apps");
  if (device.kind === "apple") return modes;
  if (device.kind === "android" && device.avd) {
    if (
      fileInstance &&
      devices.files &&
      devices.upload &&
      devices.download &&
      devices.cancelUpload &&
      globalThis.crypto?.subtle
    )
      modes.push("files");
    if (management && snapshots && devices.snapshots) modes.push("snapshots");
  }
  modes.push("logs");
  return modes;
}

export function DeviceMenu({ items, busy, name }: { items: MenuItem[]; busy: boolean; name?: string }) {
  const api = useShell();
  const t = useT();
  return (
    <button
      type="button"
      className="ibtn device-more"
      disabled={busy}
      aria-label={name ? `${t("common.more")} · ${name}` : t("common.more")}
      data-tip={t("common.more")}
      aria-haspopup="menu"
      onClick={(e) => {
        // Estimate vertical room in the same hit targets as the trigger, including touch and zoom.
        const { top, bottom, height } = e.currentTarget.getBoundingClientRect();
        const beside = name && Math.max(top, window.innerHeight - bottom) < items.length * height;
        api.overlays.menu(e.currentTarget, items, {
          side: beside ? "left" : "bottom",
          align: beside ? "center" : "end",
          toggle: true,
          focus: e.detail === 0,
        });
      }}
    >
      <Icon name="more" />
    </button>
  );
}

// Reserve the exact localized footer height before the first frame, even if the setup action wraps.
export function DeviceInputNote({
  device,
  ready = false,
  leave,
}: {
  device: NativeDevice;
  ready?: boolean;
  leave?: () => void;
}) {
  const t = useT();
  const api = useShell();
  if (device.kind !== "simulator" || device.simulatorInput === "axe") return null;
  return (
    <div className="device-input-note" inert={!ready} aria-hidden={!ready}>
      {device.simulatorInput ? (
        <button
          type="button"
          className="btn sm"
          disabled={!ready}
          onClick={() => {
            leave?.();
            api.openSettings("nativeCli", "nativeCli.axe");
          }}
        >
          <Icon name="sliders" cls="sm" />
          {device.simulatorInput === "setup" ? t("mobileTools.enableInput") : t("mobileTools.checkInput")}
        </button>
      ) : (
        <span>{t("mobileTools.viewOnly")}</span>
      )}
    </div>
  );
}

export function DeviceScreen({
  devices,
  device,
  paneId,
  visible,
  disconnected = false,
  workspace,
  capture,
  busy,
  perform,
  heading,
  session,
  initialPanel = "screen",
  snapshots = false,
  management = false,
  androidKeyboard = false,
  androidPreview = false,
  androidVideo = false,
  androidContact = false,
  androidArtwork = false,
  fileInstance,
  contactPending = false,
  inputPending = false,
  installing = false,
  menu = [],
  warning,
}: Props) {
  const t = useT();
  const api = useShell();
  const modes = devicePanels({ devices, device, management, snapshots, fileInstance });
  const [panel, setPanel] = useState<DevicePanel>(initialPanel);
  const snapshotReader = modes.includes("snapshots") ? devices.snapshots : undefined;
  const transfers = modes.includes("files");
  const [dropped, setDropped] = useState<File | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const tabs = useSlidingThumb<HTMLDivElement>(panel, { measureDeps: modes.length });
  const logs = panel === "logs";
  const apps = panel === "apps";
  const preview = panel === "screen";
  const [dragging, setDragging] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pendingFrame, present] = useState<Blob | null>(null);
  const [frame, setFrame] = useState<{ url: string; blob: Blob } | null>(null);
  const [error, setError] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const frozen = interrupted || disconnected;
  const blocked = disconnected || (preview && interrupted);
  const pendingAccess = useRef(blocked);
  pendingAccess.current = blocked;
  const [review, setReview] = useState<DeviceCapture | null>(null);
  const [baseline, pin] = useState<DeviceBaseline | null>(null);
  const sharing = !!review && !!workspace && !blocked;
  useEffect(() => {
    if (blocked || !workspace || error) {
      setReview(null);
      pin(null);
    }
  }, [blocked, workspace, error]);
  const [appRevision, refreshApps] = useState(0);
  const [revision, reload] = useState(0);
  const transition = useRef<DeviceTransition>(null);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [videoState, setVideoState] = useState<
    "initial" | "waiting" | "retry" | "startupCooldown" | "cooldown" | "lastRetry" | "fallback"
  >("initial");
  const imageReader = useRef<AbortController | null>(null);
  const videoReader = useRef<AbortController | null>(null);
  const android = device.kind === "android";
  const interactive = android || device.simulatorInput === "axe";
  const [freshSource, setFreshSource] = useState<"video" | "image" | null>(null);
  const [decoded, setDecoded] = useState(false);
  const boot = usePresence(!decoded && preview && !error);
  const [fallback, setFallback] = useState(false);
  const avd = device.avd;
  const supportsVideo =
    android &&
    androidVideo &&
    !!avd &&
    !!devices.video &&
    typeof VideoDecoder !== "undefined" &&
    typeof EncodedVideoChunk !== "undefined";
  const video = supportsVideo && (videoState === "initial" || videoState === "retry" || videoState === "lastRetry");
  // Keep the existing image stream during a retry. Only its visible image
  // can accept input until the first decoded video picture replaces it.
  const liveImage =
    android &&
    androidPreview &&
    !!devices.preview &&
    !fallback &&
    (!video || (videoState !== "initial" && !videoReady));
  const live = video || liveImage;
  const fresh = freshSource === (video && !liveImage ? "video" : "image");
  const showVideo = video || (videoReady && !frame);
  const active =
    visible &&
    !disconnected &&
    preview &&
    !paused &&
    !sharing &&
    !error &&
    (!busy || (live && (inputPending || contactPending)));
  const canInput = interactive && active && !blocked && !busy && fresh && decoded;
  const navigation = [
    ["back", "left", android ? "back" : "edgeBack"],
    ["home", "home", "home"],
    ["recent", "suites", android ? "recent" : "switcher"],
  ] as const;
  const id = device.id;
  const displayed = useRef<Blob | undefined>(undefined);
  // A late image load from a suspended read cannot authorize input on resume.
  const validated = useRef<Blob | undefined>(undefined);
  const lastCapture = useRef(capture);
  // The command receipt often arrives before its first visible frame.
  // Keep feedback responsive without restarting the stream on every move.
  const feedbackUntil = useRef(0);
  useLayoutEffect(() => {
    if (!inputPending && !contactPending) return;
    feedbackUntil.current = Infinity;
    return () => {
      feedbackUntil.current = performance.now() + 250;
    };
  }, [inputPending, contactPending]);
  const restored = useCallback((source: "video" | "image") => {
    setInterrupted(false);
    setFreshSource(source);
  }, []);
  const failed = useCallback(() => {
    imageReader.current?.abort();
    videoReader.current?.abort();
    setVideoReady(false);
    validated.current = undefined;
    displayed.current = undefined;
    present(null);
    setDecoded(false);
    setFreshSource(null);
    setInterrupted(false);
    setError(true);
  }, []);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (disconnected) {
      setFallback(false);
      setVideoState("initial");
      if (!paused && decoded) setInterrupted(true);
    }
  }, [disconnected, paused, decoded]);
  useEffect(() => {
    if (!active) {
      validated.current = undefined;
      setFreshSource(null);
    }
  }, [active]);
  const videoPainted = useEffectEvent((width: number, height: number) => {
    // Retire the image reader synchronously. A queued heartbeat or failure
    // may arrive before React cleans up the effect.
    imageReader.current?.abort();
    transition.current?.setSize(width, height);
    session?.remember(device, width, height);
    validated.current = undefined;
    displayed.current = undefined;
    present(null);
    setVideoReady(true);
    setDecoded(true);
    restored("video");
  });
  const videoUnavailable = useEffectEvent((firstPaint: number | undefined, cause?: unknown) => {
    // A connection that survived a full lease gets a fresh recovery budget.
    // Measure on failure so healthy playback needs no timer or re-render.
    const sustained = firstPaint !== undefined && performance.now() - firstPaint >= 60_000;
    // The producer can exit during startup after the Host accepted the read.
    // Unsupported renderers may also return an empty stream. Try it only once.
    const emptyStart = cause instanceof DeviceVideoEmptyStream && videoState === "initial";
    if (firstPaint === undefined && !(cause instanceof DeviceVideoKeyframeTimeout) && !emptyStart)
      setVideoState("fallback");
    else if (videoState === "initial" || sustained) setVideoState("waiting");
    else if (videoState === "retry") setVideoState(firstPaint === undefined ? "startupCooldown" : "cooldown");
    else setVideoState("fallback");
    if (firstPaint === undefined && liveImage) return;
    setFreshSource(null);
    if (decoded) setInterrupted(true);
  });
  // Keep the fallback usable during a transient overload. Only attempt a
  // switch after an uninterrupted idle period with a fresh fallback frame.
  useEffect(() => {
    if (videoState !== "waiting" && videoState !== "startupCooldown" && videoState !== "cooldown") return;
    if (!supportsVideo || !active || !fresh || blocked || busy || dragging) return;
    // A startup timeout already spent the keyframe deadline waiting. Only
    // repeated interruptions of painted video need the longer cooldown.
    const timer = setTimeout(
      () => {
        if (!liveImage) {
          validated.current = undefined;
          setFreshSource(null);
        }
        setVideoState(videoState === "waiting" ? "retry" : "lastRetry");
      },
      videoState === "cooldown" ? 30_000 : 3000,
    );
    return () => clearTimeout(timer);
  }, [videoState, supportsVideo, active, fresh, blocked, busy, dragging, liveImage]);
  useEffect(() => {
    const node = canvas.current;
    const stream = devices.video;
    if (!video || !active || !avd || !stream || !node) return;
    const controller = new AbortController();
    videoReader.current = controller;
    const { signal } = controller;
    let firstPaint: number | undefined;
    lastRevision.current = revision;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        await renderDeviceVideo(
          node,
          (lifetime) => stream(id, avd, lifetime),
          signal,
          (width, height) => {
            firstPaint ??= performance.now();
            videoPainted(width, height);
          },
          (now) => now < feedbackUntil.current,
        );
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof HostRequestError && (cause.status === 401 || cause.status === 403)) {
          failed();
          return;
        }
        videoUnavailable(firstPaint, cause);
        return;
      }
      if (!signal.aborted) videoUnavailable(firstPaint);
    });
    return () => {
      videoReader.current = null;
      controller.abort();
    };
  }, [video, active, avd, devices, id, failed, revision]);
  useEffect(() => {
    if (!liveImage || !active || !devices.preview) return;
    const controller = new AbortController();
    imageReader.current = controller;
    const { signal } = controller;
    const stream = devices.preview;
    lastRevision.current = revision;
    let silence: ReturnType<typeof setTimeout> | undefined;
    function stale() {
      if (signal.aborted) return;
      validated.current = undefined;
      setFreshSource(null);
      if (displayed.current) setInterrupted(true);
    }
    async function watch() {
      try {
        if (signal.aborted) return;
        let previous: Blob | undefined;
        for await (const blob of stream(id, signal)) {
          if (signal.aborted) return;
          clearTimeout(silence);
          // Idle confirmations keep the last decoded image actionable. A
          // stalled stream loses input before its transport timeout expires.
          silence = setTimeout(stale, 3500);
          if (blob === previous) {
            if (displayed.current === blob && !validated.current) {
              validated.current = blob;
              restored("image");
            }
            continue;
          }
          previous = blob;
          validated.current = blob;
          present(blob);
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof HostRequestError && (cause.status === 401 || cause.status === 403)) {
          failed();
          return;
        }
        // Older Android images may lack JPEG support. A dropped read is
        // recoverable through the regular screenshot path, never via input.
      }
      if (signal.aborted) return;
      stale();
      setFallback(true);
    }
    queueMicrotask(() => void watch());
    return () => {
      imageReader.current = null;
      clearTimeout(silence);
      controller.abort();
    };
  }, [id, devices, active, liveImage, revision, restored, failed]);
  useEffect(() => {
    if (!active || live) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous = displayed.current;
    let unchanged = 0;
    const afterInput = capture !== lastCapture.current || revision !== lastRevision.current;
    const until = afterInput ? performance.now() + 1200 : 0;
    let samples = 0;
    lastRevision.current = revision;
    let failures = 0;
    async function read() {
      const start = performance.now();
      try {
        const blob = await devices.screen(id, signal, previous);
        if (signal.aborted) return;
        if (previous !== blob) {
          validated.current = blob;
          present(blob);
          unchanged = 0;
        } else {
          unchanged++;
          // A 204 confirms the displayed pixels. Give an app one more sample
          // to begin animating after input before re-enabling the old frame.
          if ((!afterInput || samples > 0) && previous === displayed.current) {
            validated.current = blob;
            restored("image");
          }
        }
        previous = blob;
        lastCapture.current = capture;
        const now = performance.now();
        // Follow an animation while pixels keep changing. Bound both the
        // burst and the idle tail even when an operation has no visible effect.
        const burst = afterInput && (samples === 0 || (now < until && samples < 8 && unchanged < 3));
        samples++;
        const delay = frameDelay(now - start, unchanged, burst);
        timer = setTimeout(() => void read(), delay);
        failures = 0;
      } catch (cause) {
        if (signal.aborted) return;
        // Keep a decoded frame briefly, scoped to the same device. A denied
        // request clears pixels immediately, including while reconnecting.
        failures++;
        if (
          (cause instanceof HostRequestError && (cause.status === 401 || cause.status === 403)) ||
          failures >= (displayed.current || videoReady ? 5 : 2)
        ) {
          failed();
          return;
        }
        validated.current = undefined;
        setFreshSource(null);
        if (displayed.current) setInterrupted(true);
        previous = undefined;
        timer = setTimeout(() => void read(), Math.min(3000, 750 * 2 ** (failures - 1)));
      }
    }
    // A mount can be discarded before the first microtask (e.g. Strict Mode).
    queueMicrotask(() => {
      if (!signal.aborted) void read();
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, devices, active, live, revision, capture, restored, failed, videoReady]);
  // A single response chunk may contain several frames. Allocate a URL
  // only for the image React commits, including after a suspended render.
  useLayoutEffect(() => {
    if (!pendingFrame) {
      setFrame(null);
      return;
    }
    const url = URL.createObjectURL(pendingFrame);
    setFrame({ blob: pendingFrame, url });
    return () => URL.revokeObjectURL(url);
  }, [pendingFrame]);
  function snapshot(use: (shot: DeviceCapture) => void) {
    if (pendingAccess.current) return;
    const videoNode = canvas.current;
    if (videoNode && videoReady) {
      const { width, height } = videoNode;
      videoNode.toBlob((blob) => {
        if (pendingAccess.current || canvas.current !== videoNode) return;
        if (blob) use({ blob, width, height });
        else api.overlays.toast(t("media.downloadFailed"));
      }, "image/png");
      return;
    }
    const node = image.current;
    const blob = displayed.current;
    if (blob && node?.naturalWidth) use({ blob, width: node.naturalWidth, height: node.naturalHeight });
  }
  function share() {
    if (!workspace) return;
    snapshot((shot) => {
      leave();
      setReview(shot);
    });
  }
  const root = useRef<HTMLElement>(null);
  const enterButton = useRef<HTMLButtonElement>(null);

  const [immersive, setImmersive] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const leave = useCallback(() => {
    if (immersive) transition.current?.prepare();
    setZoomOpen(false);
    setImmersive(false);
  }, [immersive]);
  useLayoutEffect(() => {
    const shell = root.current;
    if (!immersive) {
      if (shell?.hasAttribute("popover")) {
        queueMicrotask(() => enterButton.current?.focus({ preventScroll: true }));
        return returnToPane(shell, () => transition.current?.resize());
      }
      transition.current?.resize();
      return;
    }
    if (!visible || !shell) {
      leave();
      return;
    }
    // Promote the existing subtree above clipped panes without restarting the
    // capture loop or transferring focus to another app.
    try {
      if (!shell.hasAttribute("popover")) {
        shell.setAttribute("popover", "manual");
        shell.showPopover();
      }
    } catch {
      shell.removeAttribute("popover");
      leave();
      api.overlays.toast(t("fullscreen.failed"));
      return;
    }
    transition.current?.resize();
    shell.focus({ preventScroll: true });
    let idle: ReturnType<typeof setTimeout>;
    function reveal() {
      if (!shell) return;
      shell.removeAttribute("data-idle");
      clearTimeout(idle);
      idle = setTimeout(() => shell?.setAttribute("data-idle", ""), 2400);
    }
    reveal();
    shell.addEventListener("pointermove", reveal);
    shell.addEventListener("pointerdown", reveal);
    window.addEventListener("keydown", reveal, true);
    function key(event: KeyboardEvent) {
      if (!shell) return;
      if (event.key === "Escape" && !shell.querySelector(".device-zoom:not([inert])")) {
        event.preventDefault();
        event.stopPropagation();
        leave();
      } else if (event.key === "Tab") {
        const items = Array.from(shell.querySelectorAll<HTMLElement>("button:enabled, input:enabled")).filter(
          (el) => !el.closest("[inert]") && el.getClientRects().length,
        );
        const first = items[0],
          last = items.at(-1);
        if (
          document.activeElement === shell ||
          !shell.contains(document.activeElement) ||
          document.activeElement === (event.shiftKey ? first : last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    window.addEventListener("keydown", key, true);
    return () => {
      clearTimeout(idle);
      shell?.removeAttribute("data-idle");
      shell?.removeEventListener("pointermove", reveal);
      shell?.removeEventListener("pointerdown", reveal);
      window.removeEventListener("keydown", reveal, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [immersive, visible, api, t, leave]);
  const exit = (
    <button
      type="button"
      className="ibtn device-exit"
      aria-label={t("computer.hud.immersiveExit")}
      data-tip={t("computer.hud.immersiveExit")}
      onClick={leave}
    >
      <Icon name="fullscreenExit" />
    </button>
  );
  const pauseLabel = t(paused ? "mobileTools.resume" : "mobileTools.pause");

  function show(next: typeof panel) {
    setZoomOpen(false);
    setError(false);
    setFreshSource(null);
    // The viewport stays mounted. Resume conditionally from the decoded frame.
    validated.current = undefined;
    if (next !== "files") setDropped(null);
    setPanel(next);
  }
  async function save(blob: Blob) {
    const filename = `screenshot-${Date.now()}.${blob.type === "image/jpeg" ? "jpg" : "png"}`;
    try {
      const result = await saveClientFileDetailed({ blob, filename }, api.platform);
      if (!result.canceled)
        api.overlays.toast(
          result.saved ? t("media.savedToast", { name: result.filename ?? filename }) : t("media.downloadFailed"),
        );
    } catch {
      api.overlays.toast(t("media.downloadFailed"));
    }
  }
  const apk = !blocked && management && android && !!devices.installApk;
  function install(file: File) {
    if (!apk || busy) return;
    if (!/\.apk$/i.test(file.name) || file.size < 4 || file.size > NATIVE_APK_MAX_BYTES) {
      api.overlays.toast(t("mobileTools.invalidApk"));
      return;
    }
    leave();
    void perform({ kind: "apk", id, file }, (opened) => {
      refreshApps((n) => n + 1);
      if (!opened) return;
      setPaused(false);
      show("screen");
    });
  }
  const actions: MenuItem[] = [];

  if (preview && !error && decoded && !blocked) {
    if (videoReady || displayed.current)
      actions.push({
        label: t("mobileTools.save"),
        icon: "download",
        run: () => {
          snapshot(({ blob }) => void save(blob));
        },
      });
    if (management && interactive)
      actions.push(
        ...deviceInputMenu(
          t,
          api.overlays,
          device,
          async (action) => {
            if (!pendingAccess.current) await perform(action);
          },
          canInput,
          androidKeyboard,
        ),
      );
  }
  return (
    <section
      className="device-live"
      ref={root}
      data-immersive={immersive}
      data-frozen={blocked || undefined}
      onDragOver={(event) => {
        if (sharing) return;
        if ((!apk && !transfers) || busy || fileBusy || blocked || !event.dataTransfer.types.includes("Files")) return;
        event.stopPropagation();
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)))
          setDragging(false);
      }}
      onDrop={(event) => {
        setDragging(false);
        if (sharing) return;
        if ((!apk && !transfers) || !event.dataTransfer.types.includes("Files")) return;
        event.stopPropagation();
        event.preventDefault();
        const files = event.dataTransfer.files;
        if (busy || fileBusy || blocked) return;
        const file = files[0];
        if (files.length !== 1 || !file)
          api.overlays.toast(t(transfers ? "mobileTools.invalidFile" : "mobileTools.invalidApk"));
        else if (transfers && (panel === "files" || !/\.apk$/i.test(file.name))) {
          leave();
          setDropped(file);
          show("files");
        } else install(file);
      }}
      {...(immersive ? { role: "dialog", "aria-modal": true } : {})}
      aria-label={device.name}
      tabIndex={-1}
    >
      {dragging && (
        <div className="device-drop" role="status">
          <Icon name="importData" />
          {t(transfers ? "mobileTools.dropFile" : "mobileTools.dropApk")}
        </div>
      )}
      <div className="device-toolbar" inert={fileBusy || sharing}>
        {heading}
        {installing && (
          <span role="status" className="device-installing">
            <span className="spin" />
            <span className="ell">{t("mobileTools.installingApk")}</span>
          </span>
        )}
        <div className="seg device-modes" ref={tabs.trackRef}>
          <span ref={tabs.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
          {modes.map((mode) => {
            const label = t(`mobileTools.${mode}`);
            return (
              <button
                type="button"
                key={mode}
                ref={tabs.setItemRef(mode)}
                aria-label={label}
                data-tip={label}
                aria-pressed={mode === panel}
                disabled={busy || disconnected}
                onClick={() => {
                  if (mode !== panel) show(mode);
                }}
              >
                <Icon name={panelIcons[mode]} />
              </button>
            );
          })}
        </div>
        <DeviceMenu items={actions.length ? [...actions, { sep: true }, ...menu] : menu} busy={busy || blocked} />
        {preview && !error && decoded && !sharing && (
          <button
            type="button"
            className="ibtn device-enter"
            ref={enterButton}
            aria-label={t("computer.hud.immersiveEnter")}
            data-tip={t("computer.hud.immersiveEnter")}
            onClick={() => {
              transition.current?.prepare();
              setZoomOpen(false);
              setImmersive(true);
            }}
          >
            <Icon name="fullscreen" />
          </button>
        )}
      </div>
      {warning}
      {error ? (
        <DeviceStatus alert device={device} icon="info" label={t("mobileTools.screenFailed")}>
          <button
            type="button"
            className="btn"
            onClick={() => {
              displayed.current = undefined;
              setInterrupted(false);
              present(null);
              setDecoded(false);
              setError(false);
              setFallback(false);
              setVideoState("initial");
              setPaused(false);
              reload((n) => n + 1);
            }}
          >
            {t("common.retry")}
          </button>
          {immersive && exit}
        </DeviceStatus>
      ) : null}
      {panel === "files" && transfers && device.avd && fileInstance && (
        <DeviceFiles
          devices={devices}
          instance={fileInstance}
          id={id}
          avd={device.avd}
          visible={visible && !disconnected}
          dropped={dropped}
          consume={() => setDropped(null)}
          setBusy={setFileBusy}
        />
      )}
      {panel === "snapshots" && snapshotReader && device.avd && (
        <DeviceSnapshots
          id={id}
          avd={device.avd}
          visible={visible && !disconnected}
          read={snapshotReader}
          artwork={androidArtwork ? devices.artwork : undefined}
          busy={busy || disconnected}
          perform={(action, done) => perform(action, done)}
        />
      )}
      {management && devices.apps && (
        <DeviceApps
          artwork={android && androidArtwork ? devices.artwork : undefined}
          devices={devices}
          id={id}
          active={apps}
          visible={visible && !disconnected && apps}
          busy={busy || disconnected}
          revision={appRevision}
          perform={(action) =>
            perform(action, () => {
              if (action.kind === "app" && action.operation === "uninstall") refreshApps((n) => n + 1);
              if (action.kind === "app" && action.operation === "launch") {
                setPaused(false);
                show("screen");
              }
            })
          }
          install={apk ? install : undefined}
        />
      )}
      <DeviceLogs
        devices={devices}
        id={id}
        active={logs}
        visible={logs && visible && !disconnected && !busy && !sharing}
      />
      {sharing && review && workspace && (
        <DeviceReview
          {...{ device, devices, workspace, paneId }}
          previous={baseline}
          capture={review}
          close={(next) => {
            if (next !== undefined) pin(next);
            setReview(null);
          }}
        />
      )}
      {(!error || !preview) && (
        <div className="device-surface" hidden={!preview || sharing}>
          {boot.mounted && preview && (
            <DeviceBoot
              compact
              ratio={session?.ratio(device)}
              device={device}
              label={t("common.loading")}
              closing={boot.state === "closing"}
            />
          )}
          <DeviceViewport
            status={
              frozen &&
              preview &&
              !error && (
                <div className="device-reconnect" role="status">
                  <span className="spin" aria-hidden="true" />
                  <span className="ell">{t("mobileTools.reconnecting")}</span>
                  {!disconnected && (
                    <button
                      type="button"
                      className="ibtn"
                      aria-label={t("common.retry")}
                      data-tip={t("common.retry")}
                      onClick={() => {
                        setFallback(false);
                        setVideoState("initial");
                        reload((n) => n + 1);
                      }}
                    >
                      <Icon name="reload" cls="sm" />
                    </button>
                  )}
                </div>
              )
            }
            ref={transition}
            {...{ device, image, canInput, perform, zoomOpen }}
            keyboard={
              management &&
              !blocked &&
              interactive &&
              visible &&
              preview &&
              decoded &&
              !paused &&
              !sharing &&
              !zoomOpen &&
              !warning
            }
            androidKeyboard={androidKeyboard}
            contact={androidContact && live && active && fresh && (!busy || contactPending)}
            panOnly={paused || !interactive}
            busy={(busy && !contactPending) || (decoded && active && !fresh)}
            toggleZoom={setZoomOpen}
            video={showVideo ? canvas : undefined}
            videoReady={videoReady}
            url={frame?.url}
            onReady={(width, height) => {
              if (imageReader.current?.signal.aborted || (video && !liveImage)) return;
              transition.current?.setSize(width, height);
              setVideoReady(false);
              session?.remember(device, width, height);
              displayed.current = frame?.blob;
              setDecoded(true);
              if (active && frame && validated.current === frame.blob) restored("image");
              else setFreshSource(null);
            }}
            onError={() => {
              if (imageReader.current?.signal.aborted || (video && !liveImage)) return;
              setVideoReady(false);
              displayed.current = undefined;
              validated.current = undefined;
              present(null);
              setDecoded(false);
              setFreshSource(null);
              setInterrupted(false);
              if (live) setFallback(true);
              else if (preview) setError(true);
            }}
            navigation={
              interactive ? (
                <div className="device-navigation">
                  {navigation.map(([key, icon, label]) => (
                    <button
                      type="button"
                      key={key}
                      className="ibtn"
                      data-tip={t(`mobileTools.${label}`)}
                      aria-label={t(`mobileTools.${label}`)}
                      disabled={!canInput}
                      onClick={() => void perform({ kind: "key", key, id })}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </div>
              ) : null
            }
            actions={
              <>
                <button
                  type="button"
                  className="ibtn device-playback"
                  aria-label={pauseLabel}
                  data-tip={pauseLabel}
                  data-paused={paused}
                  disabled={blocked || !decoded || busy}
                  onClick={() => {
                    if (paused) {
                      setFallback(false);
                      setVideoState("initial");
                    }
                    setPaused(!paused);
                  }}
                >
                  <Icon name={paused ? "play" : "pause"} />
                </button>
                {workspace && (
                  <button
                    type="button"
                    className="ibtn device-share"
                    aria-label={t("mobileTools.agent")}
                    data-tip={t("mobileTools.agent")}
                    disabled={blocked || !decoded || sharing || busy || (!paused && !fresh)}
                    onClick={share}
                  >
                    {sharing ? <span className="spin" /> : <Icon name="camera" />}
                  </button>
                )}
                {immersive && exit}
              </>
            }
          />
        </div>
      )}
      {preview && !error && !sharing && <DeviceInputNote device={device} ready={decoded} leave={leave} />}
    </section>
  );
}
