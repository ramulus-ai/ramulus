import type { HostClient, HostSourceSummary } from "@ramulus/client";
import type { MagpieObservation } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { magpieScope } from "./magpie-bridge.ts";

type Background = NonNullable<MagpieObservation["background"]>;

function loginAvailable(data: MagpieObservation) {
  const bg = data.background;
  return (
    data.canOpen &&
    data.canEmbed &&
    bg?.login === "off" &&
    (bg.service === "absent" || bg.service === "unsupported") &&
    (data.state === "healthy" || data.state === "unauthorized") &&
    data.sync.automatic === true &&
    data.sync.state !== "off" &&
    data.sync.state !== "unknown"
  );
}

// Service installation is intentionally a user action in a terminal on the
// selected machine. Never suggest installing over a login item or an existing service.
function guidance(bg: Background) {
  if (bg.service === "stopped")
    return ["magpie.serviceStopped", bg.login === "off" ? "magpie daemon start" : "magpie daemon status"] as const;
  if (bg.service === "manual") return ["magpie.serviceManual", "magpie daemon status"] as const;
  if (bg.service === "enabled")
    return [
      bg.role === "serve" ? "magpie.serviceOn" : "magpie.serviceCheck",
      bg.role === "serve" ? null : "magpie daemon status",
    ] as const;
  if (bg.login === "approval") return ["magpie.loginApproval", null] as const;
  if (bg.login === "on")
    return [bg.role === "web" || bg.role === "unknown" ? "magpie.loginNext" : "magpie.loginOn", null] as const;
  if (bg.login === "off" && bg.service === "absent") return ["magpie.serviceGuide", "magpie daemon install"] as const;
  if (bg.login === "off" && bg.service === "unsupported") return ["magpie.loginGuide", "magpie autostart on"] as const;
  return ["magpie.syncBackground", null] as const;
}

export function BackgroundGuide({ background, scope }: { background: Background; scope: string }) {
  const api = useShell();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const enable = useUi((s) => (s.magpieSync?.scope === scope ? s.magpieSync.enableLogin : null));
  const [key, command] = guidance(background);
  const showGuide = !(enable && key === "magpie.loginGuide");
  const copy = async () => {
    if (!command) return;
    const copied = await copyClientText(command, api.platform);
    api.overlays.toast(t(copied ? "msg.copied" : "common.copyFailed"), { kind: copied ? "ok" : "err" });
  };
  return (
    <>
      {enable && (
        <div className="magpie-row magpie-startup">
          <p>{t("magpie.loginGuide")}</p>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void enable().finally(() => setBusy(false));
            }}
          >
            {busy && <span className="spin" />}
            {t("magpie.loginEnable")}
          </button>
        </div>
      )}
      {showGuide && <p role="status">{t(key)}</p>}
      {showGuide && command && (
        <div className="magpie-row">
          <code>{command}</code>
          <button type="button" className="btn xs" onClick={() => void copy()}>
            <Icon name="copy" cls="xs" />
            {t("set.copyCommand")}
          </button>
        </div>
      )}
    </>
  );
}

// Keep the session ID in the mounted frame. Connections and the one-time
// prompt after setup both invoke the same action, even across layout changes.
export function useMagpieLogin({
  data,
  bridge,
  scope,
  target,
  session,
  refresh,
}: {
  data: MagpieObservation;
  bridge: NonNullable<HostClient["magpie"]>;
  scope: string;
  target: HostSourceSummary | undefined;
  session: { id: string; signal: AbortSignal } | null;
  refresh: () => Promise<boolean>;
}) {
  const { host, ui, overlays } = useShell();
  const t = useT();
  const busy = useRef(false);
  const pending = useRef<"setup" | "enable" | null>(null);
  const local = !target || target.local;
  const available = !!(session && local && bridge.request && loginAvailable(data));
  const key = target?.key ?? "local";
  const turnOn = useCallback(async () => {
    const current = () => {
      if (!session || session.signal.aborted || ui.getState().magpieSync?.scope !== scope) return false;
      if ((ui.getState().magpieHostKey ?? key) !== key) return false;
      if (!host.directory) return host.getState().connection === "live" && host.client.magpie === bridge;
      const source = host.getState().hostSources?.find((s) => s.key === key);
      return (
        source?.local &&
        source.enabled &&
        source.connection === "live" &&
        magpieScope(source) === scope &&
        host.directory.clientForHost?.(key)?.magpie === bridge
      );
    };
    if (!session || !current() || busy.current || !bridge.request || !ui.getState().magpieSync?.enableLogin) return;
    busy.current = true;
    try {
      // Recheck competing services after the click. A lost reply is followed
      // by a read, never another write.
      const fresh = await bridge.status(session.signal);
      if (current() && ui.getState().magpieSync?.enableLogin && loginAvailable(fresh)) {
        await bridge.request(
          { id: session.id, path: "api/settings/login", method: "POST", body: '{"on":true}' },
          session.signal,
        );
      }
    } catch {
      // Native diagnostics can contain private paths. Rely on OS readback below.
    } finally {
      if (current()) {
        pending.current = "enable";
        if (!(await refresh()) && current()) {
          pending.current = null;
          overlays.toast(t("magpie.loginUnknown"), { kind: "err" });
        }
      }
      busy.current = false;
    }
  }, [bridge, host, key, overlays, refresh, scope, session, t, ui]);

  // The refresh promise can settle before the cache publishes its observation.
  // Never prompt just because an existing installation was opened or resized.
  useEffect(() => {
    const action = pending.current;
    pending.current = null;
    if (!action || !session || session.signal.aborted || !local) return;
    const active = ui.getState().magpieSync;
    if (active?.scope !== scope) return;
    if (action === "setup") {
      if (!available || !active.enableLogin) return;
      const prompt = new AbortController();
      const enable = active.enableLogin;
      overlays.toast(t("magpie.loginGuide"), {
        signal: prompt.signal,
        action: {
          label: t("magpie.loginEnable"),
          run: () => {
            if (ui.getState().magpieSync === active) void enable();
          },
        },
      });
      return () => prompt.abort();
    }
    const bg = data.background;
    // Connections already announces the readback while it is open.
    if (overlays.hasOverlay() && (bg?.login === "on" || bg?.login === "approval")) return;
    if (bg?.login === "on")
      overlays.toast(t(bg.role === "web" ? "magpie.loginNext" : "magpie.loginOn"), { kind: "ok" });
    else if (bg?.login === "approval") overlays.toast(t("magpie.loginApproval"));
    else if (bg?.service !== "enabled") overlays.toast(t("magpie.loginUnknown"), { kind: "err" });
  }, [data, session, scope, local, available, ui, overlays, t]);

  return {
    enableLogin: available ? turnOn : null,
    saved() {
      if (data.sync.automatic !== true && !busy.current) pending.current = "setup";
    },
  };
}
