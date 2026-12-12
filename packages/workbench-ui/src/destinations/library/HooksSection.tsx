import { newCommandId } from "@ramulus/client";
import { type HookTestResult, type LibraryEntry, LibraryResource, libraryHookHasMatcher } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { createLibraryHookDraft, type LibraryHookDraft, LibraryHookFields } from "../library-hooks.tsx";
import { LibraryError, useLibraryMutation } from "./shared.tsx";

function HookDryRunPanel({
  entryId,
  workspaceId,
  autoRun,
  isDirty,
}: {
  entryId: string;
  workspaceId?: string | null | undefined;
  autoRun?: boolean | undefined;
  isDirty: boolean;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<HookTestResult | null>(null);
  const autoRanRef = useRef(false);

  const runTest = useCallback(async () => {
    if (!host.client.libraryHookTest) return;
    setRunning(true);
    try {
      const res = await host.client.libraryHookTest(entryId, workspaceId ?? undefined);
      setResult(res);
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setRunning(false);
    }
  }, [api.overlays, entryId, host.client, workspaceId]);

  useEffect(() => {
    if (autoRun && !autoRanRef.current && host.client.libraryHookTest) {
      autoRanRef.current = true;
      void runTest();
    }
  }, [autoRun, host.client, runTest]);

  const copyOutput = (text: string) => {
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
    });
  };

  if (!host.client.libraryHookTest) return null;

  return (
    <div className="lib-hook-test-box">
      <div className="lib-subhead">
        <strong>{t("library.hook.testResult")}</strong>
        <button type="button" className="btn xs primary" disabled={running} onClick={() => void runTest()}>
          {running ? <span className="spin" /> : <Icon name="play" cls="xs" />}
          <span>{running ? t("library.hook.testing") : t("library.hook.test")}</span>
        </button>
      </div>
      {isDirty ? <div className="notice lib-hook-dirty-notice">{t("library.hook.dryRunSaveFirst")}</div> : null}
      {!result ? <p className="dim lib-hook-dryrun-intro">{t("library.hook.dryRunIntro")}</p> : null}
      {result ? (
        <div className="lib-sync-stack lib-hook-dryrun-result">
          <div className="lib-inline-title">
            <span className={`orch-pill ${result.timedOut ? "is-warn" : result.exitCode === 0 ? "is-run" : "is-err"}`}>
              {result.timedOut
                ? t("library.hook.timedOut")
                : t("library.hook.exitCode", { code: result.exitCode ?? -1 })}
            </span>
            <span className="dim num">{result.durationMs} ms</span>
          </div>
          {result.stdout ? (
            <div>
              <div className="lib-code-head">
                <span className="dim mono">stdout</span>
                <button
                  type="button"
                  className="btn xs ghost"
                  aria-label={`${t("common.copy")} stdout`}
                  onClick={() => copyOutput(result.stdout)}
                >
                  <Icon name="copy" cls="xs" />
                  <span>{t("common.copy")}</span>
                </button>
              </div>
              <pre className="lib-code-preview">{result.stdout}</pre>
            </div>
          ) : null}
          {result.stderr ? (
            <div>
              <div className="lib-code-head">
                <span className="dim mono">stderr</span>
                <button
                  type="button"
                  className="btn xs ghost"
                  aria-label={`${t("common.copy")} stderr`}
                  onClick={() => copyOutput(result.stderr)}
                >
                  <Icon name="copy" cls="xs" />
                  <span>{t("common.copy")}</span>
                </button>
              </div>
              <pre className="lib-code-preview">{result.stderr}</pre>
            </div>
          ) : null}
          <Disclosure className="lib-ref-item" mono summary={t("library.hook.sampleStdin")}>
            <pre className="lib-code-preview">{JSON.stringify(result.samplePayload, null, 2)}</pre>
          </Disclosure>
        </div>
      ) : null}
    </div>
  );
}

export function HookEditorModal({
  entry,
  workspaceId,
  initialTab = "config",
  close,
}: {
  entry?: LibraryEntry | undefined;
  workspaceId?: string | null | undefined;
  initialTab?: "config" | "test" | undefined;
  close: () => void;
}) {
  const t = useT();
  const overlays = useOverlays();
  const mutation = useLibraryMutation(workspaceId);
  const existing = entry?.resource.kind === "hook" ? entry.resource : null;
  const initialDraft = useMemo(() => createLibraryHookDraft(existing), [existing]);
  const [tab, setTab] = useState<"config" | "test">(entry ? initialTab : "config");
  const [draft, setDraft] = useState<LibraryHookDraft>(initialDraft);
  const [description, setDescription] = useState(existing?.description ?? "");
  const [note, setNote] = useState(entry?.note ?? "");
  const [localOnly, setLocalOnly] = useState(Boolean(entry?.localOnly));
  const [offHere, setOffHere] = useState(Boolean(entry?.offHere));
  const [validation, setValidation] = useState<string | null>(null);

  const patchDraft = useCallback((patch: Partial<LibraryHookDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const isDirty = useMemo(() => {
    return (
      draft.name !== initialDraft.name ||
      draft.event !== initialDraft.event ||
      draft.command !== initialDraft.command ||
      draft.matcher !== initialDraft.matcher ||
      draft.timeout !== initialDraft.timeout ||
      description !== (existing?.description ?? "") ||
      note !== (entry?.note ?? "") ||
      localOnly !== Boolean(entry?.localOnly) ||
      offHere !== Boolean(entry?.offHere)
    );
  }, [description, draft, entry, existing, initialDraft, localOnly, note, offHere]);

  const submit = async () => {
    const effectiveMatcher = libraryHookHasMatcher(draft.event) ? draft.matcher : "";
    const parsed = LibraryResource.safeParse({
      kind: "hook",
      name: draft.name,
      event: draft.event,
      command: draft.command,
      matcher: effectiveMatcher,
      timeout: Number(draft.timeout),
      ...(description.trim() ? { description: description.trim() } : {}),
    });
    if (!parsed.success) {
      setValidation(t("library.hook.invalid"));
      return;
    }
    setValidation(null);
    const commandId = newCommandId();
    const saved = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
            localOnly,
            offHere,
          }
        : {
            type: "library.add",
            commandId,
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
            ...(localOnly ? { localOnly: true } : {}),
            ...(offHere ? { offHere: true } : {}),
          },
    );
    if (saved) close();
  };

  return (
    <form
      className="library-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (!mutation.locked) void submit();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (tab === "test" && !isDirty) {
          setTab("config");
          return;
        }
        if (!mutation.locked) void submit();
      }}
    >
      {entry ? (
        <div className="lib-modal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "config"}
            className={`lib-tab-btn${tab === "config" ? " is-active" : ""}`}
            onClick={() => setTab("config")}
          >
            <Icon name="sliders" cls="xs" />
            <span>{t("library.hook.tabConfig")}</span>
            {isDirty ? <span className="lib-unsaved-badge">{t("library.editor.unsavedBadge")}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "test"}
            className={`lib-tab-btn${tab === "test" ? " is-active" : ""}`}
            onClick={() => setTab("test")}
          >
            <Icon name="play" cls="xs" />
            <span>{t("library.hook.test")}</span>
          </button>
        </div>
      ) : null}

      <div className="library-editor-body">
        {tab === "test" && entry ? (
          <HookDryRunPanel
            entryId={entry.id}
            workspaceId={workspaceId}
            autoRun={initialTab === "test"}
            isDirty={isDirty}
          />
        ) : (
          <fieldset disabled={mutation.locked}>
            <LibraryHookFields value={draft} onChange={patchDraft} assigned={Boolean(entry?.targets.length)} />
            <div className="lib-form-grid-2 lib-hook-meta-grid">
              <label className="field">
                <span className="lbl">{t("library.hook.description")}</span>
                <input
                  className="input"
                  maxLength={200}
                  placeholder={t("library.hook.descriptionPlaceholder")}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="lbl">{t("library.note")}</span>
                <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </div>
            <WizardToggleList cls="lib-editor-toggles">
              <WizardToggleRow
                title={t("library.wysiwyg.localOnly")}
                description={t("library.wysiwyg.localOnlyDesc")}
                checked={localOnly}
                disabled={mutation.locked}
                onChange={setLocalOnly}
              />
              <WizardToggleRow
                title={t("library.wysiwyg.offHereToggle")}
                checked={offHere}
                disabled={mutation.locked}
                onChange={setOffHere}
              />
            </WizardToggleList>
          </fieldset>
        )}

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <div className="dlg-f">
        {entry ? (
          <button
            type="button"
            className="btn ghost"
            disabled={mutation.locked}
            onClick={async () => {
              if (!(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true })))
                return;
              if (
                await mutation.perform({
                  type: "library.remove",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  revision: entry.revision,
                })
              )
                close();
            }}
          >
            {t("library.remove")}
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.cancel")}
        </button>
        {tab === "config" || isDirty ? (
          <button type="submit" className="btn primary" disabled={mutation.locked}>
            {t("common.save")}
          </button>
        ) : null}
      </div>
    </form>
  );
}
