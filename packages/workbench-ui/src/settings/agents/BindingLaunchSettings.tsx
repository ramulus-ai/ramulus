import { CommandOutcomeUnknownError, type ExecutorBindingsClient, HostRequestError } from "@ramulus/client";
import type { ExecutorBinding } from "@ramulus/core";
import { useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";

function launchDraft(binding: ExecutorBinding | undefined, projection: number | null) {
  const binary = binding?.customBinary ?? "";
  const proxy = binding?.envOverrides.HTTPS_PROXY ?? binding?.envOverrides.HTTP_PROXY ?? "";
  return {
    projection,
    original: { binary, proxy, revision: binding?.updatedAt ?? null },
    binary,
    proxy,
    conflict: false,
  };
}

/** Keep edits tied to the displayed revision even when a second window updates the projection. */
export function BindingLaunchSettings({
  executor,
  binding,
  client,
  supported,
  connected,
  hydrated,
  onSaved,
}: {
  executor: string;
  binding: ExecutorBinding | undefined;
  client: ExecutorBindingsClient;
  supported: boolean;
  connected: boolean;
  hydrated: boolean;
  onSaved: () => void;
}) {
  const t = useT();
  const projection = binding?.updatedAt ?? null;
  const [draft, setDraft] = useState(() => launchDraft(binding, projection));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { original, binary, proxy } = draft;
  const dirty = proxy !== original.proxy || binary !== original.binary;
  const changed = projection !== draft.projection;
  if (changed && !dirty && !draft.conflict) setDraft(launchDraft(binding, projection));
  // The event for our own save or reload may arrive after the next edit began.
  const conflict = draft.conflict || (changed && dirty && projection !== original.revision);
  const unavailable =
    !supported || !client.updateLaunch
      ? t("accountChoice.upgrade")
      : !connected
        ? t("accountAction.offline")
        : !hydrated
          ? t("accountAction.loading")
          : null;
  const disabled = busy || !!unavailable;

  async function save() {
    if (disabled || conflict || !dirty || !client.updateLaunch) return;
    setBusy(true);
    setError(null);
    try {
      const value = proxy.trim() || null;
      const updated = await client.updateLaunch({
        executor,
        scope: { kind: "executor_default" },
        expectedRevision: original.revision,
        ...(binary !== original.binary ? { customBinary: binary.trim() || null } : {}),
        ...(proxy !== original.proxy ? { envPatch: { HTTP_PROXY: value, HTTPS_PROXY: value } } : {}),
      });
      setDraft(launchDraft(updated, projection));
      onSaved();
    } catch (cause) {
      if (cause instanceof HostRequestError && cause.code === "binding_changed")
        setDraft((current) => ({ ...current, conflict: true }));
      else
        setError(
          cause instanceof CommandOutcomeUnknownError
            ? t("accountAction.checkChange", { id: cause.commandId })
            : formatUserError(cause, t),
        );
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    if (disabled) return;
    setBusy(true);
    setError(null);
    try {
      const rows = await client.list(executor);
      const latest = rows.find((row) => row.executor === executor && row.scope.kind === "executor_default");
      setDraft(launchDraft(latest, projection));
    } catch (cause) {
      setError(formatUserError(cause, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="set-row">
        <label className="rt">
          <b>{t("agents.store.customBinary")}</b>
          <input
            className="input mono"
            style={{ marginTop: 6, width: "100%" }}
            value={binary}
            placeholder="/usr/local/bin/..."
            disabled={disabled}
            onChange={(ev) => setDraft({ ...draft, binary: ev.target.value })}
          />
        </label>
      </div>
      <div className="set-row">
        <label className="rt">
          <b>{t("agents.store.proxyEnv")}</b>
          <input
            className="input mono"
            style={{ marginTop: 6, width: "100%" }}
            value={proxy}
            placeholder="http://127.0.0.1:7890"
            disabled={disabled}
            onChange={(ev) => setDraft({ ...draft, proxy: ev.target.value })}
          />
        </label>
        <button
          type="button"
          className="btn sm primary"
          disabled={disabled || !dirty || conflict}
          onClick={() => void save()}
        >
          {t("common.save")}
        </button>
      </div>
      {unavailable && (
        <div className="set-note" role="status">
          {unavailable}
        </div>
      )}
      {conflict && !busy && (
        <div className="set-row">
          <div className="rt" role="alert">
            {t("accountAction.launchChanged")}
          </div>
          <button type="button" className="btn sm" disabled={disabled} onClick={() => void reload()}>
            {t("accountAction.reloadLaunch")}
          </button>
        </div>
      )}
      {error && (
        <div className="set-error" role="alert">
          {error}
        </div>
      )}
    </>
  );
}
