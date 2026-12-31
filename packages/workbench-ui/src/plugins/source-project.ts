import {
  type PluginDraft,
  type PluginSourceRef,
  pluginSourceChanges,
  pluginSourceEntry,
  pluginSourceLimits,
} from "@ramulus/core";
import { type SourceEditor, savedSourceEditor } from "./source-editor.ts";

/** Keep the original reference even after a rename. Unopened files only need
 * this reference, never a download or a new upload. */
export type SourceFile = {
  path: string;
  origin?: PluginSourceRef;
  editor?: SourceEditor;
  removed?: boolean;
  historical?: boolean;
};

export type SourceProject = {
  revision: number;
  digest: string | undefined;
  files: SourceFile[];
  active: string;
};

export function sourceProject(draft: PluginDraft): SourceProject {
  return {
    revision: draft.revision,
    digest: draft.sourceDigest,
    files: draft.files.map((origin) => ({ origin, path: origin.path })),
    active: "",
  };
}

export function changedFile(file: SourceFile) {
  if (file.removed) return !!file.origin;
  if (file.editor && file.editor.original !== file.editor.text) return true;
  return !file.historical && file.origin?.path !== file.path;
}

export function included(file: SourceFile) {
  return !file.removed && (!file.historical || changedFile(file));
}

export function selectSource(project: SourceProject, file: SourceFile): SourceProject {
  return {
    ...project,
    active: file.path,
    files: project.files.some((row) => row.path === file.path)
      ? project.files.map((row) => (row.path === file.path ? file : row))
      : [...project.files, file],
  };
}

export function entryRename(project: SourceProject) {
  const files = project.files.filter(included);
  const single = files.length === 1 ? files[0] : undefined;
  if (!single || !pluginSourceEntry([single.path])) return;
  const path = single.path.endsWith(".tsx") ? "plugin.tsx" : "plugin.ts";
  if (path !== single.path) return { from: single.path, to: path };
}

function renamed(file: SourceFile, path: string): SourceFile {
  if (!file.editor) return { ...file, path };
  return { ...file, path, editor: { ...file.editor, file: { ...file.editor.file, path } } };
}

/** Convert a named single-file entry and create its first sibling together.
 * Do not alias a removed file, since its pending removal can still be undone. */
export function nameSource(project: SourceProject, path: string, rename: boolean): SourceProject | undefined {
  const move = rename ? { from: project.active, to: path } : entryRename(project);
  if (rename && (!project.active || project.active === path)) return;
  if (!rename && move?.from === path) return;
  const files = project.files.map((row) => (row.path === move?.from ? renamed(row, move.to) : row));
  if (!rename) {
    files.push({
      path,
      editor: {
        file: { path, revision: project.revision, digest: project.digest },
        original: "",
        text: "",
        previous: null,
        compared: 0,
        deleted: true,
      },
    });
  }
  if (new Set(files.map((row) => row.path)).size !== files.length) return;
  if (!pluginSourceEntry(files.filter(included).map((row) => row.path))) return;
  return { ...project, files, active: path };
}

export function toggleRemoval(project: SourceProject, file: SourceFile): SourceProject | undefined {
  if (!file.removed && pluginSourceEntry(project.files.filter(included).map((f) => f.path)) === file.path) return;
  const next = selectSource(project, { ...file, removed: !file.removed });
  if (file.historical || !pluginSourceEntry(next.files.filter(included).map((row) => row.path))) return;
  return next;
}

export function forkProject(project: SourceProject, revision: number): SourceProject {
  return {
    ...project,
    revision,
    files: project.files.map((row) => {
      if (!row.editor) return row;
      const editor = row.editor;
      return { ...row, editor: { ...editor, file: { ...editor.file, revision }, previous: null, compared: 0 } };
    }),
  };
}

export async function prepareProject(
  project: SourceProject,
  upload: (text: string) => Promise<{ blobId: string }>,
  progress?: (done: number, total: number) => void,
) {
  const before = project.files.flatMap((row) => row.origin ?? []);
  const files = project.files.filter(included);
  if (!pluginSourceEntry(files.map((file) => file.path))) throw Error("invalid_source");
  const sources = new Map<string, string>();
  let bytes = 0;
  for (const row of files) {
    if (!row.editor) continue;
    if (!row.origin || row.editor.text !== row.editor.original) sources.set(row.editor.text, "");
    const size = new TextEncoder().encode(row.editor.text).length;
    bytes += size;
    if (size > pluginSourceLimits.fileBytes || bytes > pluginSourceLimits.bytes) throw Error("quota_exceeded");
  }
  // Bound outstanding requests on remote Hosts. Checkpoint only after every
  // changed blob is present, including when several paths share the same text.
  const pending = [...sources.keys()];
  if (pending.length) progress?.(0, pending.length);
  for (let index = 0; index < pending.length; index += 4) {
    const batch = pending.slice(index, index + 4);
    const results = await Promise.allSettled(batch.map((text) => upload(text)));
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      const text = batch[i];
      if (text !== undefined) sources.set(text, result.value.blobId);
    }
    progress?.(index + batch.length, pending.length);
  }
  const after = files.map(({ path, origin, editor }) => {
    const blobId = editor && (!origin || editor.text !== editor.original) ? sources.get(editor.text) : origin?.blobId;
    if (!blobId) throw Error("invalid_source");
    return { path, blobId };
  });
  const changes = pluginSourceChanges(before, after);
  if (!changes.files.length && !changes.deletes.length) throw Error("draft_conflict");
  return { after, changes };
}

/** Structure is locked during the shortcut save, typing is not. Rebase
 * each open buffer on exactly what the Host accepted. */
export function savedProject(
  submitted: SourceProject,
  current: SourceProject,
  after: PluginSourceRef[],
  draftId: string,
  receipt: Record<string, string>,
): SourceProject {
  const files = after.map((origin): SourceFile => {
    const path = origin.path;
    const row = submitted.files.find((f) => f.path === path);
    const latest = current.files.find((f) => f.path === path)?.editor;
    if (!row?.editor || !latest) return { path, origin };
    const editor = savedSourceEditor(row.editor, latest, draftId, receipt);
    if (row.origin?.path !== path) editor.previous = null;
    return { path, origin, editor };
  });
  const active = files.some((f) => f.path === submitted.active) ? submitted.active : "";
  return { files, active, revision: submitted.revision + 1, digest: receipt.sourceDigest };
}
