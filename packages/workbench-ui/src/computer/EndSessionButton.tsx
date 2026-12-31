import { type HostStore, newCommandId } from "@ramulus/client";
import type { BrowserSession, ComputerSession } from "@ramulus/core";
import { createStore, type StoreApi, useStore } from "zustand";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { computerSessionTitle } from "../workbench/model/runtime-sessions.ts";
import { computerSessionOwnerKey, hostCanControlComputer } from "./host-helpers.ts";

type Session = ComputerSession | BrowserSession;

export function canEndComputerSession(host: HostStore, session: ComputerSession) {
  if (session.state === "closed") return false;
  const key = computerSessionOwnerKey(host, session);
  if (!key) return false;
  const state = host.getState();
  const owner = state.hostSources?.find((source) => source.key === key);
  if (!owner) return key === "local" && !host.directory && state.connection === "live";
  return owner.enabled && owner.connection === "live" && hostCanControlComputer(owner);
}

type ClosePhase = "confirming" | "sending" | "unknown";
type Closures = ReadonlyMap<string, { commandId: string; phase: ClosePhase }>;

// A viewer, its sidebar and the device list can all refer to the same session.
// Keep one pending gesture across those surfaces, scoped to the owning store.
const closures = new WeakMap<HostStore, StoreApi<Closures>>();
function closuresFor(host: HostStore) {
  let store = closures.get(host);
  if (!store) {
    store = createStore<Closures>(() => new Map());
    closures.set(host, store);
  }
  return store;
}

export async function endSession(api: ShellApi, session: Session, name?: string) {
  const { host, t, overlays } = api;
  const desktop = "target" in session;
  if (desktop && !canEndComputerSession(host, session)) return;
  const sessionId = session.id;
  const store = closuresFor(host);
  const pending = store.getState().get(sessionId);
  if (pending && pending.phase !== "unknown") return;
  const type = desktop ? "computer.session.close" : "browser.session.close";
  const commandId = pending?.commandId ?? newCommandId();
  const command = { type, commandId, sessionId } as const;
  let unresolved = Boolean(pending);
  const setPhase = (phase: ClosePhase) =>
    store.setState(new Map(store.getState()).set(sessionId, { commandId, phase }), true);
  if (!pending) setPhase("confirming");
  try {
    if (
      !pending &&
      !(await overlays.confirm({
        title: t(desktop ? "computer.dest.closeDesktopTitle" : "computer.dest.closeBrowserTitle", {
          name: name ?? (desktop ? computerSessionTitle(session, t("tab.computer")) : session.title),
        }),
        body: t(desktop ? "computer.dest.closeDesktopBody" : "computer.dest.closeBrowserBody"),
        ok: t(desktop ? "sessions.endSession" : "computer.dest.closeBrowser"),
        danger: true,
      }))
    )
      return;

    if (desktop && !canEndComputerSession(host, session)) return;

    setPhase("sending");
    // Host projections remove the matching tab and return its viewer to the
    // device list. Never discard a view just because a close was requested.
    let receipt = pending ? await host.recoverReceipt?.(command) : null;
    if (!receipt) {
      const result = await runCommand(host, type, { sessionId }, commandId);
      receipt = result.receipt;
      unresolved = result.transportUnknown;
      if (unresolved) {
        receipt = await host.recoverReceipt?.(command).catch(() => null);
        unresolved = !receipt;
      }
      if (!receipt && result.error) overlays.toast(result.error, { kind: "err" });
    }
    if (receipt) {
      unresolved = false;
      if (receipt.status === "rejected") {
        overlays.toast(formatUserError(receipt.error ?? receipt.status, t), { kind: "err" });
      }
    }
  } catch (err) {
    overlays.toast(formatUserError(err, t), { kind: "err" });
  } finally {
    const next = new Map(store.getState());
    if (unresolved) next.set(sessionId, { commandId, phase: "unknown" });
    else next.delete(sessionId);
    store.setState(next, true);
  }
}

export function EndSessionButton({
  session,
  name,
  descriptionId,
  disabled,
  className = "btn xs ghost comp-end-session",
  onOpen,
}: {
  session: Session;
  name?: string;
  descriptionId?: string;
  disabled?: boolean;
  className?: string;
  onOpen?(): void;
}) {
  const api = useShell();
  const t = useT();
  const available = useHostTree(() => !("target" in session) || canEndComputerSession(api.host, session));
  const pending = useStore(closuresFor(api.host), (state) => state.get(session.id));
  const retry = pending?.phase === "unknown";
  const sending = pending?.phase === "sending";
  const label = t(
    retry && descriptionId
      ? "common.retry"
      : "target" in session
        ? "sessions.endSession"
        : "computer.dest.closeBrowser",
  );
  const iconOnly = descriptionId && !retry;
  return (
    <button
      type="button"
      className={
        descriptionId ? (retry ? "btn sm comp-deck-close is-retry" : "ibtn sm comp-deck-close is-icon") : className
      }
      disabled={disabled || !available || sending || pending?.phase === "confirming"}
      aria-label={label}
      aria-describedby={descriptionId}
      aria-busy={sending || undefined}
      data-tip={iconOnly ? label : undefined}
      onClick={() => {
        onOpen?.();
        void endSession(api, session, name);
      }}
    >
      {sending ? (
        <span className="spin" aria-hidden="true" />
      ) : iconOnly ? (
        <Icon name="x" cls="xs" />
      ) : retry ? (
        <Icon name="reload" cls="xs" />
      ) : null}
      {!iconOnly && <span>{label}</span>}
    </button>
  );
}
