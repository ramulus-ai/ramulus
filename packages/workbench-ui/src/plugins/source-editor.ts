/** Both textareas and CodeMirror edit LF. Preserve the original separators
 * when the document is pasted, edited in place, restored or temporarily empty. */
export const editorText = (source: string) => source.replace(/\r\n?/g, "\n");

export function fileText(current: string, edited: string, original: string) {
  const next = editorText(edited);
  if (next === editorText(original)) return original;
  const preferred = /\r\n?|\n/.exec(current)?.[0] ?? /\r\n?|\n/.exec(original)?.[0] ?? "\n";
  if (preferred === "\n" && !current.includes("\r")) return next;
  if (preferred === "\r\n" && !/\r(?!\n)|(^|[^\r])\n/.test(current)) return next.replaceAll("\n", preferred);

  // For mixed separators leave unchanged lines on both sides byte-for-byte intact.
  const before = editorText(current).split("\n");
  const after = next.split("\n");
  const breaks = current.match(/\r\n?|\n/g) ?? [];
  let suffix = after.length;
  const offset = before.length - after.length;
  while (suffix > 0 && after[suffix - 1] === before[suffix - 1 + offset]) suffix--;
  return after
    .map((line, i) => {
      if (i === after.length - 1) return line;
      const separator = i >= suffix ? breaks[i + offset] : i < suffix + offset ? breaks[i] : undefined;
      return line + (separator ?? preferred);
    })
    .join("");
}

/** The compiler and the editor both count UTF-16 code units. Textareas
 * normalize CRLF to LF, so use the element's value for the final offset. */
export function sourcePosition(text: string, { line, column }: { line: number; column: number }) {
  const breaks = /\r\n?|\n/g;
  let from = 0;
  for (let n = 1; n < line; n++) {
    if (!breaks.exec(text)) return { from, to: text.length, anchor: Math.min(text.length, from + column - 1) };
    from = breaks.lastIndex;
  }
  const to = breaks.exec(text)?.index ?? text.length;
  return { from, to, anchor: Math.min(to, from + column - 1) };
}

export interface SourceEditor {
  file: { path: string; revision: number; digest?: string | undefined };
  original: string;
  text: string;
  previous: string | null;
  compared: number;
  deleted: boolean;
  /** Keep the editor instance across saves of this file, including its IME and undo history. */
  openedAt?: number;
}

export function savedSourceEditor(
  submitted: SourceEditor,
  current: SourceEditor,
  draftId: string,
  receipt: Record<string, string>,
): SourceEditor {
  const revision = submitted.file.revision + 1;
  if (
    receipt.draftId !== draftId ||
    receipt.revision !== String(revision) ||
    !receipt.sourceDigest ||
    !/^[a-f0-9]{64}$/.test(receipt.sourceDigest)
  )
    throw new Error("outcome_unknown");
  if (current.file !== submitted.file) throw new Error("draft_conflict");
  return {
    file: { path: submitted.file.path, revision, digest: receipt.sourceDigest },
    openedAt: submitted.openedAt ?? submitted.file.revision,
    previous: submitted.deleted ? null : submitted.original,
    compared: submitted.file.revision,
    deleted: false,
    original: submitted.text,
    text: current.text,
  };
}
