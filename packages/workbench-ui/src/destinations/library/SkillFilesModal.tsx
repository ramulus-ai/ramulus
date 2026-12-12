import type { LibraryEntry, SkillFileContent, SkillFileList, SkillFileSummary } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { Markdown } from "../../markdown.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useOverlays } from "../../ui/overlays.tsx";
import { estimateTokens } from "./shared.tsx";

const QUICK_NEW_FILE_PATHS = ["references/", "scripts/", "code.js"] as const;

export function splitMarkdownFrontmatter(text: string): {
  frontmatter: Array<{ key: string; value: string }>;
  body: string;
} {
  const cleaned = text.replace(/^\uFEFF/, "");
  const fm: Array<{ key: string; value: string }> = [];
  const fmMatch = cleaned.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch || fmMatch[1] === undefined) {
    return { frontmatter: fm, body: cleaned };
  }
  const body = cleaned.slice(fmMatch[0].length);
  for (const rawLine of fmMatch[1].split(/\r?\n/)) {
    const idx = rawLine.indexOf(":");
    if (idx > 0) {
      const key = rawLine.slice(0, idx).trim();
      const value = rawLine
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (key && value) fm.push({ key, value });
    }
  }
  return { frontmatter: fm, body };
}

/** Shared read-only Markdown preview with YAML frontmatter badge strip for Skill & Library documents. */
export function SkillMarkdownDocument({ text, className = "" }: { text: string; className?: string }) {
  const api = useShell();
  const { frontmatter, body } = useMemo(() => splitMarkdownFrontmatter(text), [text]);
  const handleLink = useCallback(
    (href: string) => {
      if (/^https?:\/\//i.test(href)) api.platform.openExternal?.(href);
    },
    [api.platform],
  );
  return (
    <div className={`lib-md-preview${className ? ` ${className}` : ""}`}>
      {frontmatter.length > 0 ? (
        <div className="lib-md-frontmatter">
          {frontmatter.map((item) => (
            <span key={`${item.key}:${item.value}`} className="lib-md-fm-item">
              <span className="dim mono">{item.key}:</span>
              <span>{item.value}</span>
            </span>
          ))}
        </div>
      ) : null}
      <Markdown text={body} cls="lib-md-prose" onLink={handleLink} />
    </div>
  );
}

/**
 * Full-directory Skill Markdown reader & multi-file editor backed by the Host's SkillStoreService.
 * Supports reading/editing SKILL.md, references/*, scripts/*, code.js, adding/deleting files,
 * inspecting binary assets, and safe optimistic concurrency via expectedHash.
 */
export function SkillFilesModal({ entry, close }: { entry: LibraryEntry; close: () => void }) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();

  const [fileList, setFileList] = useState<SkillFileList | null>(null);
  const [activePath, setActivePath] = useState<string>("SKILL.md");
  const [loaded, setLoaded] = useState<SkillFileContent | null>(null);
  const [draft, setDraft] = useState("");
  const [viewMode, setViewMode] = useState<"preview" | "edit">("preview");
  const [loadingList, setLoadingList] = useState(true);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addingFile, setAddingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (addingFile) {
      newFileInputRef.current?.focus();
    }
  }, [addingFile]);

  const loadList = useCallback(
    async (selectPath?: string) => {
      if (!host.client.librarySkillFiles) {
        setLoadingList(false);
        return;
      }
      setLoadingList(true);
      setError(null);
      try {
        const list = await host.client.librarySkillFiles(entry.id);
        setFileList(list);
        setActivePath((prev) =>
          selectPath && list.files.some((f) => f.path === selectPath)
            ? selectPath
            : list.files.some((f) => f.path === prev)
              ? prev
              : (list.files[0]?.path ?? "SKILL.md"),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingList(false);
      }
    },
    [host.client, entry.id],
  );

  const activeSummary: SkillFileSummary | undefined = useMemo(
    () => fileList?.files.find((f) => f.path === activePath),
    [fileList, activePath],
  );

  const loadFile = useCallback(
    async (relPath: string, summary?: SkillFileSummary) => {
      if (!host.client.librarySkillFileRead) return;
      if (summary?.binary) {
        setLoaded(null);
        setDraft("");
        return;
      }
      setLoadingFile(true);
      setError(null);
      try {
        const content = await host.client.librarySkillFileRead(entry.id, relPath);
        setLoaded(content);
        setDraft(content.text);
        if (!relPath.toLowerCase().endsWith(".md")) setViewMode("edit");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingFile(false);
      }
    },
    [host.client, entry.id],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!fileList || !activePath) return;
    const summary = fileList.files.find((f) => f.path === activePath);
    void loadFile(activePath, summary);
  }, [fileList, activePath, loadFile]);

  const isMarkdown = activePath.toLowerCase().endsWith(".md");
  const dirty = loaded !== null && draft !== loaded.text;
  const tokens = useMemo(() => (draft.trim() ? estimateTokens(draft) : 0), [draft]);

  const confirmDiscardIfDirty = useCallback(async (): Promise<boolean> => {
    if (!dirty) return true;
    return overlays.confirm({
      title: t("library.editor.unsavedTitle"),
      body: t("library.editor.unsavedBody"),
      ok: t("library.editor.discard"),
      danger: true,
    });
  }, [dirty, overlays, t]);

  const requestSelectFile = useCallback(
    async (nextPath: string) => {
      if (nextPath === activePath) return;
      if (!(await confirmDiscardIfDirty())) return;
      setActivePath(nextPath);
    },
    [activePath, confirmDiscardIfDirty],
  );

  const requestClose = useCallback(async () => {
    if (!(await confirmDiscardIfDirty())) return;
    close();
  }, [close, confirmDiscardIfDirty]);

  const handleSave = async () => {
    if (!host.client.librarySkillFileWrite || !loaded || saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await host.client.librarySkillFileWrite(entry.id, {
        path: activePath,
        text: draft,
        expectedHash: loaded.hash,
      });
      setLoaded(saved);
      setDraft(saved.text);
      api.overlays.toast(t("library.skill.fileSaved", { path: activePath }), { kind: "ok" });
      await loadList(activePath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async () => {
    const rel = newFilePath.trim().replace(/^\/+/, "");
    if (!rel || !host.client.librarySkillFileWrite) return;
    if (!(await confirmDiscardIfDirty())) return;
    setSaving(true);
    setError(null);
    try {
      const starter = rel.endsWith(".js")
        ? `// Export a default async function callable as skills.${entry.resource.name.replace(/[^a-zA-Z0-9_]/g, "_")}(args)\nexport default async function (args) {\n  return { ok: true, args };\n}\n`
        : rel.endsWith(".md")
          ? `# ${rel.split("/").pop()}\n\n`
          : "";
      await host.client.librarySkillFileWrite(entry.id, { path: rel, text: starter });
      setAddingFile(false);
      setNewFilePath("");
      setViewMode("edit");
      await loadList(rel);
      api.overlays.toast(t("library.skill.fileSaved", { path: rel }), { kind: "ok" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteFile = async (relPath: string) => {
    if (!host.client.librarySkillFileDelete || relPath === "SKILL.md") return;
    const ok = await overlays.confirm({
      title: t("common.delete"),
      body: relPath,
      danger: true,
    });
    if (!ok) return;
    try {
      await host.client.librarySkillFileDelete(entry.id, relPath);
      api.overlays.toast(t("library.skill.fileDeleted", { path: relPath }), { kind: "ok" });
      await loadList("SKILL.md");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const applyQuickPath = (chip: (typeof QUICK_NEW_FILE_PATHS)[number]) => {
    if (chip.endsWith("/")) {
      const stripped = newFilePath.replace(/^(?:references|scripts)\//, "");
      setNewFilePath(`${chip}${stripped}`);
    } else {
      setNewFilePath(chip);
    }
    newFileInputRef.current?.focus();
  };

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        {loadingList && !fileList ? (
          <p className="empty-note">{t("library.loading")}</p>
        ) : (
          <div className="lib-multifile-editor">
            <div className="lib-multifile-tree">
              {(fileList?.files ?? []).map((f) => {
                const active = f.path === activePath;
                return (
                  <div key={f.path} className={`lib-file-tab-row${active ? " is-active" : ""}`}>
                    <button
                      type="button"
                      className={`lib-file-tab${active ? " is-active" : ""}`}
                      title={f.path}
                      onClick={() => void requestSelectFile(f.path)}
                    >
                      <Icon
                        name={f.path === "SKILL.md" ? "sparkles" : f.path === "code.js" ? "code" : "file"}
                        cls="xs"
                      />
                      <span className="mono ell">{f.path}</span>
                      <small className="lib-file-size num">
                        {f.size >= 1024 ? `${(f.size / 1024).toFixed(1)}K` : `${f.size}B`}
                      </small>
                    </button>
                    {f.path !== "SKILL.md" && host.client.librarySkillFileDelete ? (
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("common.delete")}
                        onClick={() => void handleDeleteFile(f.path)}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    ) : null}
                  </div>
                );
              })}

              {addingFile ? (
                <form
                  className="lib-sync-stack lib-new-file-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleCreateFile();
                  }}
                >
                  <input
                    ref={newFileInputRef}
                    className="input sm mono"
                    aria-label={t("library.skill.newFile")}
                    value={newFilePath}
                    placeholder={t("library.skill.newFilePlaceholder")}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setAddingFile(false);
                        setNewFilePath("");
                      }
                    }}
                    onChange={(e) => setNewFilePath(e.target.value)}
                  />
                  <div className="lib-pill-checks lib-quick-path-chips">
                    {QUICK_NEW_FILE_PATHS.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        className={`lib-mini-pill mono${newFilePath === chip || (chip.endsWith("/") && newFilePath.startsWith(chip)) ? " is-on" : ""}`}
                        onClick={() => applyQuickPath(chip)}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                  <div className="acts">
                    <button type="submit" className="btn xs primary" disabled={saving || !newFilePath.trim()}>
                      {t("common.save")}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        setAddingFile(false);
                        setNewFilePath("");
                      }}
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </form>
              ) : host.client.librarySkillFileWrite ? (
                <button type="button" className="btn xs ghost" onClick={() => setAddingFile(true)}>
                  <Icon name="plus" cls="xs" />
                  <span>{t("library.skill.newFile")}</span>
                </button>
              ) : null}
            </div>

            <div className="lib-multifile-pane">
              <div className="lib-subhead">
                <div className="lib-subhead-title">
                  <strong
                    className="mono ell"
                    title={fileList ? `${fileList.linkedDir ?? fileList.dirPath}/${activePath}` : activePath}
                  >
                    {activePath}
                  </strong>
                  {dirty ? <span className="lib-unsaved-badge">{t("library.editor.unsavedBadge")}</span> : null}
                  {fileList ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("common.copy")}
                      data-tip={fileList.linkedDir ?? fileList.dirPath}
                      onClick={() =>
                        void copyClientText(fileList.linkedDir ?? fileList.dirPath, api.platform).then((ok) => {
                          if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
                        })
                      }
                    >
                      <Icon name="copy" cls="xs" />
                    </button>
                  ) : null}
                  {fileList?.linkedDir ? (
                    <span className="orch-pill is-run lib-inline-pill">{t("library.skill.linkedDirTag")}</span>
                  ) : null}
                  {fileList?.hasCode ? (
                    <span className="orch-pill is-run lib-inline-pill mono">{t("library.skill.hasCodeTag")}</span>
                  ) : null}
                </div>
                <div className="acts">
                  {!activeSummary?.binary ? (
                    <span className="lib-subhead-meta num">{t("library.tokens", { count: tokens })}</span>
                  ) : null}
                  {isMarkdown && !activeSummary?.binary ? (
                    <div className="lib-seg" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === "preview"}
                        className={`lib-seg-btn${viewMode === "preview" ? " is-active" : ""}`}
                        onClick={() => setViewMode("preview")}
                      >
                        {t("library.editor.preview")}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === "edit"}
                        className={`lib-seg-btn${viewMode === "edit" ? " is-active" : ""}`}
                        onClick={() => setViewMode("edit")}
                      >
                        {t("library.editor.source")}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>

              {loadingFile ? (
                <p className="empty-note">{t("library.loading")}</p>
              ) : activeSummary?.binary ? (
                <div className="notice">{t("library.skill.binaryNote", { size: activeSummary.size })}</div>
              ) : (
                <div key={`${activePath}:${viewMode}`} className="lib-tab-panel">
                  {isMarkdown && viewMode === "preview" ? (
                    <SkillMarkdownDocument text={draft} />
                  ) : (
                    <textarea
                      className="input mono"
                      rows={16}
                      spellCheck={false}
                      value={draft}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && dirty && !saving) {
                          e.preventDefault();
                          void handleSave();
                        }
                      }}
                      onChange={(e) => setDraft(e.target.value)}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {error ? <div className="notice err">{error}</div> : null}
      </div>

      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={() => void requestClose()}>
          {t("common.close")}
        </button>
        {!activeSummary?.binary && host.client.librarySkillFileWrite ? (
          <button type="button" className="btn primary" disabled={saving || !dirty} onClick={() => void handleSave()}>
            {saving ? <span className="spin" /> : null}
            <span>{t("common.save")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
