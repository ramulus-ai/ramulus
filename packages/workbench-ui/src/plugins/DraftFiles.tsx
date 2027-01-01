import { type PluginSourceRef, pluginSourceLimits } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import {
  changedFile,
  entryRename,
  included,
  nameSource,
  type SourceFile,
  type SourceProject,
  toggleRemoval,
} from "./source-project.ts";

export function DraftFiles({
  project,
  previous,
  open,
  update,
  manage,
  disabled,
  localOnly,
}: {
  project: SourceProject;
  previous: PluginSourceRef[] | undefined;
  open: (file: SourceFile) => void;
  update: (next: SourceProject) => void;
  manage: boolean;
  disabled: boolean;
  localOnly: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const [action, setAction] = useState<"new" | "rename" | null>(null);
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLFieldSetElement>(null);
  const { active, files } = project;
  const current = files.find((file) => file.path === active);
  const removal = current && toggleRemoval(project, current);
  const size = files.filter(included).length;
  const move = action === "new" && entryRename(project);
  const path = name.trim().normalize("NFC");
  const next = action && path ? nameSource(project, path, action === "rename") : undefined;
  const invalid = !!path && !next && !(action === "rename" && path === active);
  const submit = () => {
    if (!next || !manage || disabled) return;
    setAction(null);
    update(next);
  };
  useLayoutEffect(() => {
    if (action) input.current?.focus();
    if (action === "rename") input.current?.select();
  }, [action]);
  useLayoutEffect(() => {
    if (!active) return;
    const container = list.current;
    const selected = container?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!container || !selected) return;
    const bounds = container.getBoundingClientRect();
    const row = selected.getBoundingClientRect();
    if (row.top < bounds.top) container.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) container.scrollTop += row.bottom - bounds.bottom;
  }, [active]);
  const historical: SourceFile[] = (previous ?? [])
    .filter((old) => !files.some((f) => f.origin?.path === old.path || f.path === old.path))
    .map(({ path }) => ({ path, historical: true }));
  return (
    <div className="plugin-stack">
      <fieldset className="plugin-files" ref={list} aria-label={t("plugins.source")}>
        {[...files, ...historical].map((file) => {
          const before = previous?.find((f) => f.path === file.path);
          const renamed = file.origin && file.origin.path !== file.path;
          const label = file.removed
            ? t("plugins.reviewRemove")
            : changedFile(file)
              ? t(!file.origin ? "plugins.reviewAdd" : renamed ? "common.rename" : "plugins.fileModified")
              : "";
          const mark =
            label || !previous || project.revision === 1
              ? ""
              : file.historical
                ? "−"
                : !before
                  ? "+"
                  : before.blobId !== file.origin?.blobId
                    ? "±"
                    : "";
          return (
            <button
              key={file.path}
              className="plugin-file"
              type="button"
              aria-pressed={active === file.path}
              disabled={disabled || (localOnly && !file.editor)}
              onClick={() => {
                setAction(null);
                open(file);
              }}
            >
              <bdi dir="ltr">
                {mark}{" "}
                {renamed ? (
                  <>
                    <s>{file.origin?.path}</s> →{" "}
                  </>
                ) : null}
                {file.removed ? <s>{file.path}</s> : file.path}
              </bdi>
              {label ? <span>{label}</span> : null}
            </button>
          );
        })}
      </fieldset>
      {manage &&
        (action ? (
          <div className="plugin-stack">
            <div className="plugin-line">
              <input
                ref={input}
                dir="ltr"
                className="input plugin-grow"
                aria-label={t("files.pathLabel")}
                aria-invalid={invalid}
                placeholder="lib/format.ts"
                value={name}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={disabled}
                onChange={(e) => setName(e.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter" || event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Enter") submit();
                    else setAction(null);
                  }
                }}
              />
              <button className="btn sm primary" type="button" disabled={!next || disabled} onClick={submit}>
                {t(action === "new" ? "files.newFile" : "common.rename")}
              </button>
              <button className="btn sm ghost" type="button" onClick={() => setAction(null)}>
                {t("common.cancel")}
              </button>
            </div>
            {invalid ? (
              <span className="plugin-warning" role="status">
                {t("plugins.sourcePath")}
              </span>
            ) : null}
            {move ? (
              <span className="plugin-caption">{t("plugins.moveEntry", { from: move.from, to: move.to })}</span>
            ) : null}
          </div>
        ) : (
          <div className="plugin-line">
            <button
              type="button"
              className="btn xs"
              disabled={disabled || size >= pluginSourceLimits.files}
              onClick={() => {
                setName("");
                setAction("new");
              }}
            >
              <Icon name="plus" cls="xs" /> {t("files.newFile")}
            </button>
            {current && !current.historical && !current.removed ? (
              <button
                type="button"
                className="btn xs ghost"
                disabled={disabled}
                onClick={() => {
                  setName(active);
                  setAction("rename");
                }}
              >
                {t("common.rename")}
              </button>
            ) : null}
            {removal ? (
              <button type="button" className="btn xs ghost" disabled={disabled} onClick={() => update(removal)}>
                {t(current?.removed ? "common.undo" : "plugins.reviewRemove")}
              </button>
            ) : null}
            <span className="plugin-caption">
              {size.toLocaleString(locale)} / {pluginSourceLimits.files.toLocaleString(locale)}
            </span>
          </div>
        ))}
    </div>
  );
}
