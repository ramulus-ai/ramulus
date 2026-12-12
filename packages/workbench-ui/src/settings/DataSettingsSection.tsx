// Settings › General › Data Portability: ChatGPT/Claude chat import, AES-256-GCM backup/restore & scheduled auto-backup.
import type {
  BackupScheduleConfig,
  BackupScheduleInterval,
  BackupScheduleRunResult,
  BackupScheduleTarget,
  BackupScheduleUpdate,
  ChatImportResult,
  ChatImportSource,
} from "@ramulus/core";
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Row, Seg, SetSection } from "./controls.tsx";

function formatBackupTimestamp(ts: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mime = "application/octet-stream"): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function DataSettingsSection() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const workspaces = useHostTree((s) => s.workspaces);
  const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archived), [workspaces]);
  const client = api.host.client;
  const supportsSchedule =
    typeof client.getBackupSchedule === "function" && typeof client.updateBackupSchedule === "function";
  const supportsData =
    typeof client.importChats === "function" ||
    typeof client.exportBackup === "function" ||
    typeof client.restoreBackup === "function" ||
    supportsSchedule;

  // Chat import state
  const [importSource, setImportSource] = useState<ChatImportSource>("chatgpt");
  const [targetWorkspaceId, setTargetWorkspaceId] = useState("");
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ChatImportResult | null>(null);
  const chatInputRef = useRef<HTMLInputElement>(null);

  // Export backup state
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [showExportPass, setShowExportPass] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportSummary, setExportSummary] = useState<string | null>(null);

  // Restore backup state
  const [restoreFile, setRestoreFile] = useState<{ name: string; archiveBase64: string } | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [showRestorePass, setShowRestorePass] = useState(false);
  const [mergeMode, setMergeMode] = useState<"merge" | "overwrite_settings">("merge");
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);
  const backupInputRef = useRef<HTMLInputElement>(null);

  // Scheduled auto-backup state
  const [scheduleConfig, setScheduleConfig] = useState<BackupScheduleConfig | null>(null);
  const [scheduleLoadError, setScheduleLoadError] = useState<unknown>(null);
  const [schedTarget, setSchedTarget] = useState<BackupScheduleTarget>("off");
  const [schedInterval, setSchedInterval] = useState<BackupScheduleInterval>("daily");
  const [schedLocalDir, setSchedLocalDir] = useState("");
  const [schedWebdavUrl, setSchedWebdavUrl] = useState("");
  const [schedWebdavUser, setSchedWebdavUser] = useState("");
  const [schedWebdavPass, setSchedWebdavPass] = useState("");
  const [showSchedWebdavPass, setShowSchedWebdavPass] = useState(false);
  const [schedPassphrase, setSchedPassphrase] = useState("");
  const [showSchedPass, setShowSchedPass] = useState(false);
  const [schedKeepLast, setSchedKeepLast] = useState("7");
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [runningSchedule, setRunningSchedule] = useState(false);
  const [scheduleRunResult, setScheduleRunResult] = useState<BackupScheduleRunResult | null>(null);

  const applyScheduleConfig = useCallback((cfg: BackupScheduleConfig) => {
    setScheduleConfig(cfg);
    setSchedTarget(cfg.target);
    setSchedInterval(cfg.interval);
    setSchedLocalDir(cfg.localDir ?? "");
    setSchedWebdavUrl(cfg.webdavUrl ?? "");
    setSchedWebdavUser(cfg.webdavUsername ?? "");
    setSchedKeepLast(String(cfg.keepLast));
  }, []);

  useEffect(() => {
    if (!client.getBackupSchedule) return;
    const ctrl = new AbortController();
    setScheduleLoadError(null);
    void client
      .getBackupSchedule(ctrl.signal)
      .then((cfg) => {
        if (!ctrl.signal.aborted) applyScheduleConfig(cfg);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setScheduleLoadError(err);
        }
      });
    return () => ctrl.abort();
  }, [applyScheduleConfig, client]);

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !client.importChats || importing) return;
    setImporting(true);
    setImportResult(null);
    try {
      const jsonText = await file.text();
      const res = await client.importChats({
        source: importSource,
        ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
        jsonText,
      });
      setImportResult(res);
      api.overlays.toast(t("data.importDone", { imported: res.importedCount, skipped: res.skippedCount }), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(t("data.importFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setImporting(false);
    }
  };

  const handleExportBackup = async () => {
    if (!client.exportBackup || exporting) return;
    if (exportPassphrase.length < 8) {
      api.overlays.toast(t("data.passphraseShort"), { kind: "err" });
      return;
    }
    setExporting(true);
    setExportSummary(null);
    try {
      const res = await client.exportBackup({
        passphrase: exportPassphrase,
      });
      const blob = base64ToBlob(res.archiveBase64);
      await saveClientFile(
        {
          filename: res.fileName,
          blob,
          mimeType: blob.type || "application/octet-stream",
        },
        api.platform,
      );
      const summary = t("data.exportDone", { file: res.fileName });
      setExportSummary(summary);
      setExportPassphrase("");
      api.overlays.toast(summary, { kind: "ok" });
    } catch (err) {
      api.overlays.toast(t("data.exportFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setExporting(false);
    }
  };

  const handlePickBackup = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setRestoreFile({ name: file.name, archiveBase64: bytesToBase64(bytes) });
      setRestored(false);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const handleRestoreBackup = async () => {
    if (!client.restoreBackup || !restoreFile || restoring) return;
    if (restorePassphrase.length < 8) {
      api.overlays.toast(t("data.passphraseShort"), { kind: "err" });
      return;
    }
    if (mergeMode === "overwrite_settings") {
      const ok = await api.overlays.confirm({
        title: t("data.restoreConfirmTitle"),
        body: t("data.restoreConfirmBody"),
        ok: t("data.restoreBtn"),
        danger: true,
      });
      if (!ok) return;
    }
    setRestoring(true);
    try {
      await client.restoreBackup({
        passphrase: restorePassphrase,
        archiveBase64: restoreFile.archiveBase64,
        mergeMode,
      });
      setRestored(true);
      setRestorePassphrase("");
      api.overlays.toast(t("data.restoreDone"), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(t("data.restoreFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setRestoring(false);
    }
  };

  const handleSaveSchedule = async () => {
    if (!client.updateBackupSchedule || savingSchedule) return;
    const parsedKeep = Number.parseInt(schedKeepLast.trim(), 10);
    if (!Number.isInteger(parsedKeep) || parsedKeep < 1 || parsedKeep > 30) {
      api.overlays.toast(t("data.scheduleKeepLastInvalid"), { kind: "err" });
      return;
    }
    if (schedPassphrase.length > 0 && schedPassphrase.length < 8) {
      api.overlays.toast(t("data.passphraseShort"), { kind: "err" });
      return;
    }
    if (schedTarget === "local_dir" && !schedLocalDir.trim()) {
      api.overlays.toast(t("data.scheduleLocalDirRequired"), { kind: "err" });
      return;
    }
    if (schedTarget === "webdav" && !schedWebdavUrl.trim()) {
      api.overlays.toast(t("data.scheduleWebdavUrlRequired"), { kind: "err" });
      return;
    }
    if (schedTarget !== "off" && !scheduleConfig?.passphraseConfigured && schedPassphrase.length < 8) {
      api.overlays.toast(t("data.schedulePassphraseRequired"), { kind: "err" });
      return;
    }
    setSavingSchedule(true);
    try {
      const patch: BackupScheduleUpdate = {
        target: schedTarget,
        interval: schedInterval,
        localDir: schedLocalDir.trim() || null,
        webdavUrl: schedWebdavUrl.trim() || null,
        webdavUsername: schedWebdavUser.trim() || null,
        keepLast: parsedKeep,
        ...(schedWebdavPass ? { webdavPassword: schedWebdavPass } : {}),
        ...(schedPassphrase ? { passphrase: schedPassphrase } : {}),
      };
      const updated = await client.updateBackupSchedule(patch);
      applyScheduleConfig(updated);
      setSchedPassphrase("");
      setSchedWebdavPass("");
      setScheduleLoadError(null);
      api.overlays.toast(t("data.scheduleSaved"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(t("data.scheduleSaveFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setSavingSchedule(false);
    }
  };

  const handleRunScheduleNow = async () => {
    if (!client.runBackupSchedule || runningSchedule) return;
    setRunningSchedule(true);
    setScheduleRunResult(null);
    try {
      const res = await client.runBackupSchedule();
      setScheduleRunResult(res);
      if (client.getBackupSchedule) {
        void client
          .getBackupSchedule()
          .then((cfg) => applyScheduleConfig(cfg))
          .catch(() => {
            setScheduleConfig((prev) =>
              prev
                ? {
                    ...prev,
                    lastRunAt: res.ranAt,
                    lastStatus: res.ok ? "ok" : "error",
                    lastError: res.error ?? null,
                  }
                : prev,
            );
          });
      } else {
        setScheduleConfig((prev) =>
          prev
            ? {
                ...prev,
                lastRunAt: res.ranAt,
                lastStatus: res.ok ? "ok" : "error",
                lastError: res.error ?? null,
              }
            : prev,
        );
      }
      if (res.ok) {
        api.overlays.toast(t("data.scheduleRunDone", { dest: res.destination ?? "" }), { kind: "ok" });
      } else {
        api.overlays.toast(t("data.scheduleRunFailed", { message: res.error ?? t("err.generic") }), { kind: "err" });
      }
    } catch (err) {
      api.overlays.toast(t("data.scheduleRunFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setRunningSchedule(false);
    }
  };

  const canRunScheduleNow =
    !runningSchedule &&
    !savingSchedule &&
    typeof client.runBackupSchedule === "function" &&
    scheduleConfig !== null &&
    scheduleConfig.target !== "off" &&
    scheduleConfig.passphraseConfigured;

  return (
    <SetSection setting="data.section" title={t("data.section")} tip={t("data.tip")}>
      {!supportsData ? (
        <div className="data-port-pad">
          <div className="notice">{t("data.unavailable")}</div>
        </div>
      ) : (
        <>
          <div data-setting="data.importTitle">
            <Disclosure variant="section" className="set-disc-in-group" summary={t("data.importTitle")}>
              <Row
                sub={t("data.importSub")}
                extra={
                  <div className="data-port-stack">
                    <div className="data-port-inline">
                      <Seg
                        label={t("data.importTitle")}
                        value={importSource}
                        options={[
                          ["chatgpt", t("data.source.chatgpt")],
                          ["claude", t("data.source.claude")],
                        ]}
                        onChange={setImportSource}
                      />
                      {activeWorkspaces.length > 0 ? (
                        <select
                          className="input"
                          aria-label={t("data.workspaceLabel")}
                          value={targetWorkspaceId}
                          onChange={(e) => setTargetWorkspaceId(e.target.value)}
                        >
                          <option value="">{t("data.workspaceAuto")}</option>
                          {activeWorkspaces.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.name}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>
                    {importResult ? (
                      <div className="notice ok data-port-result" data-testid="chat-import-result">
                        <span>
                          {t("data.importDone", {
                            imported: importResult.importedCount,
                            skipped: importResult.skippedCount,
                          })}
                        </span>
                        {importResult.warnings.length > 0 ? (
                          <small className="dim">{importResult.warnings.join(" · ")}</small>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                }
              >
                <input
                  ref={chatInputRef}
                  type="file"
                  accept=".json,application/json"
                  aria-label={t("data.pickJsonBtn")}
                  style={{ display: "none" }}
                  onChange={(e) => void handleImportFile(e)}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={importing || !client.importChats}
                  onClick={() => chatInputRef.current?.click()}
                >
                  <Icon name="importData" cls="xs" />
                  {importing ? t("data.importing") : t("data.pickJsonBtn")}
                </button>
              </Row>
            </Disclosure>
          </div>

          <div data-setting="data.backupExportTitle">
            <Disclosure variant="section" className="set-disc-in-group" summary={t("data.backupExportTitle")}>
              <Row
                sub={t("data.backupExportSub")}
                extra={
                  <div className="data-port-stack">
                    <div className="data-port-inline">
                      <input
                        type={showExportPass ? "text" : "password"}
                        className="input data-pass-input"
                        value={exportPassphrase}
                        placeholder={t("data.passphrasePlaceholder")}
                        aria-label={t("data.backupExportTitle")}
                        onChange={(e) => setExportPassphrase(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={showExportPass ? t("auth.hideSecret") : t("auth.showSecret")}
                        onClick={() => setShowExportPass((v) => !v)}
                      >
                        <Icon name={showExportPass ? "lock" : "read"} cls="xs" />
                      </button>
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={exporting || exportPassphrase.length < 8 || !client.exportBackup}
                        onClick={() => void handleExportBackup()}
                      >
                        <Icon name="download" cls="xs" />
                        {exporting ? t("data.exporting") : t("data.exportBtn")}
                      </button>
                    </div>
                    {exportSummary ? (
                      <div className="notice ok data-port-result" data-testid="backup-export-result">
                        {exportSummary}
                      </div>
                    ) : null}
                  </div>
                }
              />
            </Disclosure>
          </div>

          <div data-setting="data.backupRestoreTitle">
            <Disclosure variant="section" className="set-disc-in-group" summary={t("data.backupRestoreTitle")}>
              <Row
                sub={t("data.backupRestoreSub")}
                extra={
                  <div className="data-port-stack">
                    <div className="data-port-inline">
                      <input
                        ref={backupInputRef}
                        type="file"
                        accept=".ramulus-backup,application/octet-stream"
                        aria-label={t("data.pickBackupBtn")}
                        style={{ display: "none" }}
                        onChange={(e) => void handlePickBackup(e)}
                      />
                      <button
                        type="button"
                        className="btn sm"
                        disabled={restoring || !client.restoreBackup}
                        onClick={() => backupInputRef.current?.click()}
                      >
                        <Icon name="folder" cls="xs" />
                        {t("data.pickBackupBtn")}
                      </button>
                      {restoreFile ? (
                        <span className="tag mono">{t("data.selectedBackup", { name: restoreFile.name })}</span>
                      ) : null}
                    </div>
                    <div className="data-port-inline">
                      <input
                        type={showRestorePass ? "text" : "password"}
                        className="input data-pass-input"
                        value={restorePassphrase}
                        placeholder={t("data.passphrasePlaceholder")}
                        aria-label={t("data.backupRestoreTitle")}
                        onChange={(e) => setRestorePassphrase(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={showRestorePass ? t("auth.hideSecret") : t("auth.showSecret")}
                        onClick={() => setShowRestorePass((v) => !v)}
                      >
                        <Icon name={showRestorePass ? "lock" : "read"} cls="xs" />
                      </button>
                    </div>
                    <div className="data-port-inline">
                      <Seg
                        label={t("data.mergeMode.merge")}
                        value={mergeMode}
                        options={[
                          ["merge", t("data.mergeMode.merge")],
                          ["overwrite_settings", t("data.mergeMode.overwrite_settings")],
                        ]}
                        onChange={setMergeMode}
                      />
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={restoring || !restoreFile || restorePassphrase.length < 8 || !client.restoreBackup}
                        onClick={() => void handleRestoreBackup()}
                      >
                        <Icon name="reset" cls="xs" />
                        {restoring ? t("data.restoring") : t("data.restoreBtn")}
                      </button>
                    </div>
                    {restored ? (
                      <div className="notice ok data-port-result" data-testid="backup-restore-result">
                        {t("data.restoreDone")}
                      </div>
                    ) : null}
                  </div>
                }
              />
            </Disclosure>
          </div>

          {supportsSchedule ? (
            <div data-setting="data.scheduleTitle">
              <Disclosure
                variant="section"
                className="set-disc-in-group"
                summary={t("data.scheduleTitle")}
                trailing={
                  <span className={`set-status${schedTarget !== "off" ? " ok" : ""}`}>
                    {t(`data.scheduleTarget.${schedTarget}`)}
                  </span>
                }
                open={schedTarget !== "off" ? true : undefined}
              >
                <Row
                  sub={t("data.scheduleSub")}
                  extra={
                    <div className="data-port-stack" data-testid="backup-schedule-card">
                      {scheduleLoadError ? (
                        <div className="notice err">
                          {t("data.scheduleLoadFailed", { message: formatUserError(scheduleLoadError, t) })}
                        </div>
                      ) : null}

                      <div className="data-port-inline">
                        <Seg
                          label={t("data.scheduleTargetLabel")}
                          value={schedTarget}
                          options={[
                            ["off", t("data.scheduleTarget.off")],
                            ["local_dir", t("data.scheduleTarget.local_dir")],
                            ["webdav", t("data.scheduleTarget.webdav")],
                          ]}
                          onChange={setSchedTarget}
                        />
                        {schedTarget !== "off" ? (
                          <Seg
                            label={t("data.scheduleIntervalLabel")}
                            value={schedInterval}
                            options={[
                              ["daily", t("data.scheduleInterval.daily")],
                              ["weekly", t("data.scheduleInterval.weekly")],
                            ]}
                            onChange={setSchedInterval}
                          />
                        ) : null}
                      </div>

                      {schedTarget === "local_dir" ? (
                        <div className="data-port-inline">
                          <input
                            type="text"
                            className="input data-pass-input"
                            value={schedLocalDir}
                            placeholder={t("data.scheduleLocalDirPlaceholder")}
                            aria-label={t("data.scheduleLocalDirLabel")}
                            onChange={(e) => setSchedLocalDir(e.target.value)}
                          />
                        </div>
                      ) : null}

                      {schedTarget === "webdav" ? (
                        <>
                          <div className="data-port-inline">
                            <input
                              type="url"
                              className="input data-pass-input"
                              value={schedWebdavUrl}
                              placeholder={t("data.scheduleWebdavUrlPlaceholder")}
                              aria-label={t("data.scheduleWebdavUrlLabel")}
                              onChange={(e) => setSchedWebdavUrl(e.target.value)}
                            />
                          </div>
                          <div className="data-port-inline">
                            <input
                              type="text"
                              className="input data-pass-input"
                              value={schedWebdavUser}
                              placeholder={t("data.scheduleWebdavUserPlaceholder")}
                              aria-label={t("data.scheduleWebdavUserLabel")}
                              onChange={(e) => setSchedWebdavUser(e.target.value)}
                            />
                            <input
                              type={showSchedWebdavPass ? "text" : "password"}
                              className="input data-pass-input"
                              value={schedWebdavPass}
                              placeholder={
                                scheduleConfig?.webdavPasswordConfigured
                                  ? t("data.scheduleWebdavPassReplacePlaceholder")
                                  : t("data.scheduleWebdavPassPlaceholder")
                              }
                              aria-label={t("data.scheduleWebdavPassLabel")}
                              onChange={(e) => setSchedWebdavPass(e.target.value)}
                            />
                            <button
                              type="button"
                              className="ibtn sm"
                              aria-label={showSchedWebdavPass ? t("auth.hideSecret") : t("auth.showSecret")}
                              onClick={() => setShowSchedWebdavPass((v) => !v)}
                            >
                              <Icon name={showSchedWebdavPass ? "lock" : "read"} cls="xs" />
                            </button>
                            {scheduleConfig?.webdavPasswordConfigured ? (
                              <span className="tag ok">{t("data.scheduleWebdavPassSaved")}</span>
                            ) : null}
                          </div>
                        </>
                      ) : null}

                      {schedTarget !== "off" ? (
                        <>
                          <div className="data-port-inline">
                            <span
                              className={scheduleConfig?.passphraseConfigured ? "tag ok" : "tag att"}
                              data-testid="backup-schedule-passphrase-status"
                            >
                              {scheduleConfig?.passphraseConfigured
                                ? t("data.schedulePassphraseSaved")
                                : t("data.schedulePassphraseUnset")}
                            </span>
                            <input
                              type={showSchedPass ? "text" : "password"}
                              className="input data-pass-input"
                              value={schedPassphrase}
                              placeholder={
                                scheduleConfig?.passphraseConfigured
                                  ? t("data.schedulePassphraseReplacePlaceholder")
                                  : t("data.passphrasePlaceholder")
                              }
                              aria-label={t("data.schedulePassphraseLabel")}
                              onChange={(e) => setSchedPassphrase(e.target.value)}
                            />
                            <button
                              type="button"
                              className="ibtn sm"
                              aria-label={showSchedPass ? t("auth.hideSecret") : t("auth.showSecret")}
                              onClick={() => setShowSchedPass((v) => !v)}
                            >
                              <Icon name={showSchedPass ? "lock" : "read"} cls="xs" />
                            </button>
                          </div>

                          <div className="data-port-inline">
                            <label className="dim" htmlFor="data-backup-keep-last">
                              {t("data.scheduleKeepLastLabel")}
                            </label>
                            <input
                              id="data-backup-keep-last"
                              type="number"
                              min={1}
                              max={30}
                              className="input usage-budget-input"
                              value={schedKeepLast}
                              aria-label={t("data.scheduleKeepLastLabel")}
                              onChange={(e) => setSchedKeepLast(e.target.value)}
                            />
                          </div>
                        </>
                      ) : null}

                      <div className="data-port-inline">
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={savingSchedule || runningSchedule}
                          onClick={() => void handleSaveSchedule()}
                        >
                          <Icon name="check" cls="xs" />
                          {savingSchedule ? t("data.scheduleSaving") : t("data.scheduleSaveBtn")}
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={!canRunScheduleNow}
                          onClick={() => void handleRunScheduleNow()}
                        >
                          <Icon name="play" cls="xs" />
                          {runningSchedule ? t("data.scheduleRunning") : t("data.scheduleRunBtn")}
                        </button>
                      </div>

                      {scheduleConfig ? (
                        <div className="data-port-inline" data-testid="backup-schedule-status">
                          {scheduleConfig.lastStatus === "ok" && scheduleConfig.lastRunAt ? (
                            <span className="tag ok">
                              {t("data.scheduleLastOk", {
                                time: formatBackupTimestamp(scheduleConfig.lastRunAt, locale),
                              })}
                            </span>
                          ) : scheduleConfig.lastStatus === "error" && scheduleConfig.lastRunAt ? (
                            <>
                              <span className="tag err">
                                {t("data.scheduleLastError", {
                                  time: formatBackupTimestamp(scheduleConfig.lastRunAt, locale),
                                })}
                              </span>
                              {scheduleConfig.lastError ? (
                                <small className="dim">{scheduleConfig.lastError}</small>
                              ) : null}
                            </>
                          ) : (
                            <small className="dim">{t("data.scheduleNeverRan")}</small>
                          )}
                        </div>
                      ) : null}

                      {scheduleRunResult ? (
                        <div
                          className={`notice ${scheduleRunResult.ok ? "ok" : "err"} data-port-result`}
                          data-testid="backup-schedule-run-result"
                        >
                          {scheduleRunResult.ok
                            ? t("data.scheduleRunDone", { dest: scheduleRunResult.destination ?? "" })
                            : t("data.scheduleRunFailed", { message: scheduleRunResult.error ?? t("err.generic") })}
                        </div>
                      ) : null}
                    </div>
                  }
                />
              </Disclosure>
            </div>
          ) : null}
        </>
      )}
    </SetSection>
  );
}
