import { type PluginSourceBundle, pluginSourceLimits } from "@ramulus/core";
import { useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { storeBuild } from "./channel.ts";
import { readPluginDirectory, readPluginFile } from "./community-files.ts";
import { SourceButton } from "./SourceButton.tsx";

type ReadBundle = () => Promise<PluginSourceBundle>;

export function SourcePicker({
  disabled,
  gallery,
  compare,
  checkout,
  onExcess,
  choose,
}: {
  disabled: boolean;
  gallery?: boolean;
  compare?: boolean;
  onExcess?: () => void;
} & (
  | { checkout: true; choose: (read: ReadBundle, name: string) => void }
  | { checkout?: false; choose: (read: ReadBundle) => void }
)) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [excess, setExcess] = useState(0);
  if (storeBuild) return null;
  const supportsFolder = typeof document !== "undefined" && "webkitdirectory" in document.createElement("input");
  const select = (el: HTMLInputElement, isFolder = false) => {
    const files = Array.from(el.files ?? []);
    el.value = "";
    const first = files[0];
    if (disabled || !first) return;
    setExcess(files.length > pluginSourceLimits.files ? files.length : 0);
    if (files.length > pluginSourceLimits.files) return onExcess?.();
    const read = () => (isFolder ? readPluginDirectory(files) : readPluginFile(first));
    if (checkout) choose(read, isFolder ? (first.webkitRelativePath.split("/")[0] ?? "") : first.name);
    else choose(read);
  };
  const singleLabel = t(
    checkout ? "plugins.submit.oldFile" : compare ? "plugins.comparePackage" : "plugins.importSource",
  );
  const folderLabel = t(
    checkout ? "plugins.submit.oldFolder" : compare ? "plugins.compareFolder" : "plugins.importFolder",
  );
  return (
    <>
      <div className={gallery ? "plugin-source-options" : "plugin-line"}>
        <input
          hidden
          ref={input}
          type="file"
          accept={checkout ? ".ts,.tsx" : ".json,.ts,.tsx,.zip,application/json,application/zip"}
          aria-label={singleLabel}
          onChange={(event) => select(event.currentTarget)}
        />
        <SourceButton
          label={singleLabel}
          icon="code"
          hint={gallery ? t("plugins.localSourceHint") : undefined}
          disabled={disabled}
          onClick={() => input.current?.click()}
        />
        {supportsFolder ? (
          <>
            <input
              hidden
              type="file"
              multiple
              ref={(el) => {
                folder.current = el;
                if (el) el.webkitdirectory = true;
              }}
              aria-label={folderLabel}
              onChange={(event) => select(event.currentTarget, true)}
            />
            <SourceButton
              label={folderLabel}
              icon="folderOpen"
              hint={gallery ? t("plugins.localFolderHint", { count: pluginSourceLimits.files }) : undefined}
              disabled={disabled}
              onClick={() => folder.current?.click()}
            />
          </>
        ) : null}
      </div>
      {excess ? (
        <span role="status" className="plugin-warning">
          {t("plugins.packageLimit", {
            count: excess,
            limit: pluginSourceLimits.files,
            extra: excess - pluginSourceLimits.files,
          })}
        </span>
      ) : null}
    </>
  );
}
