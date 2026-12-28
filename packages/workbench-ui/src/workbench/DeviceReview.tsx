import type { HostClient } from "@ramulus/client";
import type { NativeDevice } from "@ramulus/core";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { cropPixels, entireScreen, type Region, regionBetween } from "./device-crop.ts";
import { devicePlatform } from "./device-selection.ts";
import { sendVisualContextToAgent } from "./visual-context.ts";

export type DeviceCapture = { blob: Blob; width: number; height: number };
export type DeviceBaseline = { image: string; region: Region; portrait: boolean };
type Props = {
  capture: DeviceCapture;
  previous: DeviceBaseline | null;
  device: NativeDevice;
  devices: NonNullable<HostClient["nativeDevices"]>;
  workspace: string;
  paneId: string;
  close: (pinned?: DeviceBaseline | null) => void;
};

function point(event: PointerEvent<HTMLButtonElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
}

export function DeviceReview({ capture, previous, device, devices, workspace, paneId, close }: Props) {
  const t = useT();
  const api = useShell();
  const { blob, width, height } = capture;
  const portrait = height > width;
  const last = previous?.portrait === portrait ? previous : null;
  const [selection, select] = useState(last?.region ?? entireScreen);
  const [comparing, compare] = useState(false);
  const region = comparing && last ? last.region : selection;
  const [details, include] = useState(false);
  const [logs, wantLogs] = useState(false);
  const [lines, setLines] = useState<string>();
  const [failed, fail] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [src, setSource] = useState("");
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState("");
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; start: { x: number; y: number }; old: Region } | null>(null);
  const [drawing, draw] = useState(false);

  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  useEffect(() => {
    if (!logs || failed) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLines(undefined);

    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const result = await devices.logs(device.id, signal);
        if (!signal.aborted) setLines(result.text.trim().split(/\r?\n/).slice(-20).join("\n").slice(-3000));
      } catch {
        if (!signal.aborted) fail(true);
      }
    });
    return () => controller.abort();
  }, [logs, device.id, devices, failed]);
  const pixels = cropPixels(region, width, height);
  function render(edge?: number, area = pixels) {
    const node = image.current;
    if (!node || !ready || node.naturalWidth !== width || node.naturalHeight !== height) throw new Error("unavailable");
    const canvas = document.createElement("canvas");
    const scale = edge ? Math.min(1, edge / Math.max(area.width, area.height)) : 1;
    canvas.width = Math.max(1, Math.round(area.width * scale));
    canvas.height = Math.max(1, Math.round(area.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("unavailable");
    ctx.drawImage(node, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);
    const value = canvas.toDataURL(edge ? "image/jpeg" : "image/png", 0.9);
    if (value === "data:,") throw new Error("invalid");
    return value;
  }
  function toggleComparison() {
    if (!last) return;
    setError(false);
    try {
      if (!comparing) setPreview(render(800, cropPixels(last.region, width, height)));
      compare(!comparing);
    } catch {
      setError(true);
    }
  }
  function toggleBaseline() {
    try {
      close(last ? null : { image: render(800), region, portrait });
    } catch {
      setError(true);
    }
  }
  function start(e: PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || !e.isPrimary || !ready || busy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, start: point(e), old: region };
    draw(true);
  }
  function finish(e: PointerEvent<HTMLButtonElement>, cancel = false) {
    const current = drag.current;
    if (current?.id !== e.pointerId) return;
    const next = regionBetween(current.start, point(e));
    drag.current = null;
    draw(false);
    select(cancel || next.width * width < 4 || next.height * height < 4 ? current.old : next);
  }
  const target = device.kind === "android" ? `adb -s ${device.detail}` : `xcrun simctl ${device.id.slice(4)}`;
  const title = details ? t("mobileTools.draft", { target }) : t("mobileTools.reviewPrompt");
  const info = `${device.name} · ${devicePlatform(device)} · ${width} × ${height}`;
  const note = [
    details ? info : "",
    logs && lines
      ? t("mobileTools.logContext") +
        "\n" +
        lines
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const disabled = busy || drawing || !ready;
  async function draft() {
    if (disabled || (logs && lines === undefined)) return;
    setBusy(true);
    setError(false);
    try {
      const imageDataUrl = render();
      const pinned = { image: render(800), region, portrait };
      await sendVisualContextToAgent(
        api,
        { kind: "device", title, notes: note, imageDataUrl, imageWidth: pixels.width, imageHeight: pixels.height },
        { workspaceId: workspace, paneId },
      );
      close(pinned);
    } catch {
      setError(true);
      setBusy(false);
    }
  }
  return (
    <section className="device-review" aria-label={t("mobileTools.agent")}>
      <div className="device-review-media" data-compare={!!last && comparing}>
        {last && comparing && (
          <figure>
            <img src={last.image} alt={t("mobileTools.before")} />
            <figcaption>{t("mobileTools.before")}</figcaption>
          </figure>
        )}
        <figure hidden={!!last && comparing}>
          <button
            type="button"
            className="device-region"
            style={{ aspectRatio: width / height, width: `min(100cqw, ${(100 * width) / height}cqh)` }}
            aria-label={t("mobileTools.crop")}
            disabled={busy}
            onPointerDown={start}
            onPointerMove={(e) => {
              if (drag.current?.id === e.pointerId) select(regionBetween(drag.current.start, point(e)));
            }}
            onPointerUp={(e) => finish(e)}
            onPointerCancel={(e) => finish(e, true)}
            onLostPointerCapture={(e) => finish(e, true)}
            onKeyDown={(e) => {
              if (!e.key.startsWith("Arrow")) return;
              e.preventDefault();
              const dx = e.key === "ArrowLeft" ? -0.03 : e.key === "ArrowRight" ? 0.03 : 0;
              const dy = e.key === "ArrowUp" ? -0.03 : e.key === "ArrowDown" ? 0.03 : 0;
              select((r) =>
                e.shiftKey
                  ? {
                      ...r,
                      width: Math.min(1 - r.x, Math.max(0.05, r.width + dx)),
                      height: Math.min(1 - r.y, Math.max(0.05, r.height + dy)),
                    }
                  : {
                      ...r,
                      x: Math.min(1 - r.width, Math.max(0, r.x + dx)),
                      y: Math.min(1 - r.height, Math.max(0, r.y + dy)),
                    },
              );
            }}
          >
            {src && (
              <img
                ref={image}
                alt={device.name}
                src={src}
                onLoad={() => setReady(true)}
                onError={() => setError(true)}
                draggable={false}
              />
            )}
            {region !== entireScreen && (
              <span
                style={{
                  left: `${region.x * 100}%`,
                  top: `${region.y * 100}%`,
                  width: `${region.width * 100}%`,
                  height: `${region.height * 100}%`,
                }}
              />
            )}
          </button>
        </figure>
        {last && comparing && (
          <figure>
            {preview && <img alt={t("mobileTools.after")} src={preview} />}
            <figcaption>{t("mobileTools.after")}</figcaption>
          </figure>
        )}
      </div>
      <div className="device-review-options">
        <div className="device-review-caption">
          <strong>{t(comparing ? "mobileTools.compare" : "mobileTools.crop")}</strong>
          <span>
            {pixels.width} × {pixels.height}
          </span>
        </div>
        <div className="device-review-actions">
          {last && (
            <button className="btn sm" type="button" disabled={disabled} onClick={toggleComparison}>
              {t(comparing ? "mobileTools.crop" : "mobileTools.compare")}
            </button>
          )}
          {!comparing && region !== entireScreen && (
            <button className="btn sm" type="button" disabled={disabled} onClick={() => select(entireScreen)}>
              {t("mobileTools.fullImage")}
            </button>
          )}
          <button type="button" className="btn sm" disabled={disabled} onClick={toggleBaseline}>
            {t(last ? "mobileTools.clearBaseline" : "mobileTools.baseline")}
          </button>
        </div>
        <WizardToggleList>
          <WizardToggleRow
            icon="phone"
            title={t("mobileTools.details")}
            description={details ? info : undefined}
            checked={details}
            disabled={busy}
            onChange={include}
          />
          <WizardToggleRow
            icon="term"
            title={t("mobileTools.includeLogs")}
            checked={logs}
            disabled={busy}
            onChange={(v) => {
              setLines(undefined);
              fail(false);
              wantLogs(v);
            }}
          />
        </WizardToggleList>
        {logs &&
          (failed ? (
            <button type="button" className="btn sm" onClick={() => fail(false)}>
              {t("common.retry")}
            </button>
          ) : lines === undefined ? (
            <span className="spin" />
          ) : (
            <pre>{lines || t("mobileTools.noLogs")}</pre>
          ))}
        {error && (
          <div role="alert" className="device-issue">
            {t("mobileTools.failed")}
          </div>
        )}
        <div className="device-review-actions">
          <button className="btn" type="button" disabled={busy} onClick={() => close()}>
            {t("common.cancel")}
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={disabled || (logs && lines === undefined)}
            onClick={() => void draft()}
          >
            {busy ? <span className="spin" /> : <Icon name="edit" cls="sm" />}
            {t("mobileTools.toDraft")}
          </button>
        </div>
      </div>
    </section>
  );
}
