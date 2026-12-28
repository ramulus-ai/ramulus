import { type PluginSourceBundle, pluginSourceLimits } from "@ramulus/core";
import { useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { storeBuild } from "./channel.ts";
import { readPluginDirectory, readPluginFile } from "./community-files.ts";

export function SourcePicker({
  disabled,
  compare,
  choose,
}: {
  disabled: boolean;
  compare?: boolean;
  choose: (read: () => Promise<PluginSourceBundle>) => void;
}) {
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
    if (files.length <= pluginSourceLimits.files)
      choose(() => (isFolder ? readPluginDirectory(files) : readPluginFile(first)));
  };
  const singleLabel = t(compare ? "plugins.comparePackage" : "plugins.importSource");
  const folderLabel = t(compare ? "plugins.compareFolder" : "plugins.importFolder");
  return (
    <>
      <div className="plugin-line">
        <input
          hidden
          ref={input}
          type="file"
          accept=".json,.ts,.tsx,application/json"
          aria-label={singleLabel}
          onChange={(event) => select(event.currentTarget)}
        />
        <button type="button" className="btn sm" disabled={disabled} onClick={() => input.current?.click()}>
          {singleLabel}
        </button>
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
            <button type="button" className="btn sm" disabled={disabled} onClick={() => folder.current?.click()}>
              {folderLabel}
            </button>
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
