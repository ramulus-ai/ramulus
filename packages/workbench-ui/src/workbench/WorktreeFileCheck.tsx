import { type Workspace, WorktreeSparseFilePath } from "@ramulus/core";
import { useId, useRef, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { Disclosure } from "../ui/Disclosure.tsx";

/** Extract one path locally. Never forward diagnostics, resolve '..' against
 * the Host filesystem or execute anything from a pasted command. */
export function missingFileInput(text: string, root: string) {
  if (text.length > 4096) return null;
  const line = text.trim();
  if (/[\r\n]/.test(line)) return null;
  const vite = /new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\) doesn't exist at build time/.exec(line);
  const node = /(?:ENOENT: [^'"]*?, (?:open|stat|lstat|access)|Cannot find module) ['"]([^'"]+)['"]/.exec(line);
  let file = (vite?.[1] ?? node?.[1] ?? line).replaceAll("\\", "/");
  const prefix = `${root.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
  if (root && file.startsWith(prefix)) file = file.slice(prefix.length);
  else if (node && line.includes("Cannot find module")) return null;
  // Vite omits the importer in this warning. Show an editable root-relative
  // candidate and require explicit confirmation before even checking Git.
  const candidate = !!vite && file.startsWith("../");
  if (candidate) file = file.replace(/^(?:\.\.\/)+/, "");
  else file = file.replace(/^\.\//, "");
  if (!WorktreeSparseFilePath.safeParse(file).success) return null;
  if (!vite && !node && !file.includes("/") && !file.includes(".")) return null;
  return { file, candidate };
}

export function useWorktreeFileCheck(ws: Workspace) {
  const host = useHostStore();
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<{ input: string; parsed: ReturnType<typeof missingFileInput> }>({
    input: "",
    parsed: null,
  });
  const [request, setRequest] = useState<{ file: string; id: number } | null>(null);
  const instance = useId();
  const next = useRef(0);
  const { input, parsed } = field;
  const read = useHostResource(
    host,
    open && request ? `sparseFile:${ws.id}:${instance}:${request.id}` : null,
    async (signal) => {
      if (!request || !host.client.workspaceSparseFile) throw new Error("sparse_checkout_unavailable");
      const check = await host.client.workspaceSparseFile(ws.id, request.file, signal);
      if (check.file !== request.file) throw new Error("invalid_sparse_path");
      return check;
    },
    { staleTimeMs: 60_000, gcTimeMs: 15_000 },
  );
  const loading = read.loading || read.refreshing;
  const result = open && request && !read.error && !loading ? read.data : null;
  return {
    open,
    input,
    parsed,
    loading,
    result,
    error: read.error,
    review: result?.status === "excluded" ? result : null,
    reset: () => setRequest(null),
    toggle: (value: boolean) => {
      setOpen(value);
      setRequest(null);
    },
    edit: (text: string) => {
      const path = missingFileInput(text, ws.path);
      // Replace the warning with its editable path, keeping the root hint
      // until the user checks or changes the candidate.
      const extracted = path && path.file !== text.trim().replaceAll("\\", "/");
      setField({ input: extracted ? path.file : text, parsed: path });
      setRequest(null);
    },
    check: () => {
      if (parsed && !loading) setRequest({ file: parsed.file, id: ++next.current });
    },
  };
}

export function WorktreeFileCheck({
  state,
  disabled,
  onEdit,
}: {
  state: ReturnType<typeof useWorktreeFileCheck>;
  disabled: boolean;
  onEdit: () => void;
}) {
  const t = useT();
  const { result, parsed } = state;
  const edit = (text: string) => {
    onEdit();
    state.edit(text);
  };
  return (
    <Disclosure
      variant="section"
      summary={t("wt.file.title")}
      open={state.open}
      onToggle={(open) => {
        if (disabled || open === state.open) return;
        onEdit();
        state.toggle(open);
      }}
      bodyClassName="wt-scope"
    >
      <textarea
        rows={2}
        className="input wt-file-input"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={t("wt.file.input")}
        aria-label={t("wt.file.input")}
        value={state.input}
        onChange={(e) => edit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (!state.review) state.check();
        }}
      />
      <div aria-live="polite">
        {state.input && !parsed ? (
          <span className="help">{t("wt.file.invalid")}</span>
        ) : parsed?.candidate && !result && !state.error ? (
          <span className="help">{t("wt.file.candidate")}</span>
        ) : null}
        {state.error ? (
          <span className="help" role="alert">
            {t("wt.file.failed")}
          </span>
        ) : result?.status === "excluded" ? (
          <>
            <div className="wt-scope-path">
              <Icon name="folder" cls="sm" />
              {t("wt.file.folder")}
            </div>
            <strong className="wt-created-path">{result.directory}</strong>
          </>
        ) : result ? (
          <span className="help">{t(`wt.file.${result.status}`)}</span>
        ) : null}
      </div>
    </Disclosure>
  );
}
