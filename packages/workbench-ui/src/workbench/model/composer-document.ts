import type { Mention } from "@ramulus/core";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

// ProseMirror replaces edited blocks and shares the rest, including undo/redo.
// Clone mentions at the public editor boundary so callers cannot mutate this cache.
const serializedBlocks = new WeakMap<PMNode, { text: string; tokens: Mention[] | null }>();

function serializeBlock(block: PMNode) {
  const cached = serializedBlocks.get(block);
  if (cached) return cached;
  let line = "";
  const row: { text: string; tokens: Mention[] | null } = { text: "", tokens: null };
  block.forEach((child) => {
    if (child.isText) {
      line += child.text ?? "";
    } else if (child.type.name === "hardBreak") {
      line += "\n";
    } else if (child.type.name === "inlineToken") {
      const kind = (child.attrs.kind as Mention["kind"]) || "file";
      const ref = String(child.attrs.ref || "");
      const label = String(child.attrs.label || ref);
      const invokeText = String(child.attrs.invokeText || "");
      const gitStatus = String(child.attrs.gitStatus || "") as Mention["gitStatus"] | "";
      const token = String(
        child.attrs.token || invokeText || (kind === "skill" || kind === "command" ? `/${ref}` : `@${ref}`),
      );
      line += token;
      if (ref) {
        row.tokens ??= [];
        row.tokens.push({
          kind,
          ref,
          label,
          ...(invokeText ? { invokeText } : {}),
          ...(gitStatus ? { gitStatus } : {}),
        });
      }
    }
  });
  row.text = line;
  serializedBlocks.set(block, row);
  return row;
}

export interface ParagraphEdit {
  index: number;
  pos: number;
  before: PMNode;
  after: PMNode;
  /** A single text insertion at the end of the final paragraph. */
  appendedText?: string;
}

/** Accept only step maps wholly within one top-level text block. A split,
 * join, replacement across paragraphs or unmapped mutation needs validation. */
export function paragraphEdit(tr: Transaction, caret?: ResolvedPos): ParagraphEdit | undefined {
  // An early step can edit a paragraph removed by a later join.
  if (tr.before.childCount !== tr.doc.childCount) return;
  let edit: ParagraphEdit | undefined;
  for (let i = 0; i < tr.steps.length; i++) {
    const before = tr.docs[i];
    const after = tr.docs[i + 1] ?? tr.doc;
    const map = tr.mapping.maps[i];
    if (!before || !map || before.childCount !== after.childCount) return;
    let local = true;
    let mapped = false;
    map.forEach((start, end, nextStart, nextEnd) => {
      mapped = true;
      // Resolving a position walks every preceding child of the root. The
      // active selection and the final block already give us exact bounds.
      // All ranges of a local edit must stay inside those same boundaries.
      if (!edit) {
        const last = before.lastChild;
        const lastPos = last ? before.content.size - last.nodeSize : before.content.size;
        let index: number;
        let pos: number;
        if (start > lastPos) {
          index = before.childCount - 1;
          pos = lastPos;
        } else {
          const from =
            caret?.doc === before && caret.depth === 1 && start >= caret.start() && start <= caret.end()
              ? caret
              : before.resolve(start);
          if (from.depth !== 1) {
            local = false;
            return;
          }
          index = from.index(0);
          pos = from.before();
        }
        edit = { index, pos, before: tr.before.child(index), after: tr.doc.child(index) };
      }
      const { index, pos } = edit;
      const oldBlock = before.child(index);
      const newBlock = after.child(index);
      if (
        !oldBlock.isTextblock ||
        !newBlock.isTextblock ||
        start <= pos ||
        nextStart <= pos ||
        end >= pos + oldBlock.nodeSize ||
        nextEnd >= pos + newBlock.nodeSize
      ) {
        local = false;
        return;
      }
      // Read the inserted text from the step, without forcing a slice
      // of a possibly very long merged text node.
      const step = tr.steps[0];
      if (
        tr.steps.length === 1 &&
        step instanceof ReplaceStep &&
        step.from === step.to &&
        step.to === before.content.size - 1 &&
        !step.slice.openStart &&
        !step.slice.openEnd &&
        step.slice.content.childCount === 1
      ) {
        const inserted = step.slice.content.firstChild;
        if (inserted?.isText && inserted.text) edit.appendedText = inserted.text;
      }
    });
    if (!mapped || !local) return;
  }
  return edit;
}

interface MentionRow {
  index: number;
  extra: number;
  /** Total plain-text expansion of inline atoms through this paragraph. */
  totalExtra: number;
  tokens: Mention[] | null;
}

export interface ComposerDocument {
  text: string;
  mentions: readonly MentionRow[];
  tokens: readonly Mention[];
}

function mentionRow(block: PMNode, index: number, priorExtra: number): MentionRow | undefined {
  const row = serializeBlock(block);
  // Text and hard breaks occupy the same space in PM and plain text.
  const extra = row.text.length - block.content.size;
  return row.tokens || extra ? { index, extra, totalExtra: priorExtra + extra, tokens: row.tokens } : undefined;
}

function collectTokens(rows: readonly MentionRow[]) {
  const tokens = new Map<string, Mention>();
  for (const row of rows) {
    if (row.tokens) {
      for (const token of row.tokens) tokens.set(`${token.kind}:${token.ref}`, token);
    }
  }
  return [...tokens.values()];
}

export function serializeEditorDoc(doc: PMNode): ComposerDocument {
  const lines: string[] = [];
  const mentions: MentionRow[] = [];
  doc.forEach((block, _pos, index) => {
    lines.push(serializeBlock(block).text);
    const row = mentionRow(block, index, mentions.at(-1)?.totalExtra ?? 0);
    if (row) mentions.push(row);
  });
  return { text: lines.join("\n"), mentions, tokens: collectTokens(mentions) };
}

// Trigger recognition only depends on the final whitespace-delimited word.
// A non-trigger word must still block an immediately appended sigil. Use
// the same non-whitespace sentinel that textBetween uses for inline atoms.
const triggerTails = new WeakMap<PMNode, string>();

function triggerTail(text: string, previous = "") {
  // Inside an existing word only another copy of its sigil can
  // invalidate the query. Never rescan the query on ordinary appends.
  if (previous && !/\s/.test(text)) {
    return previous === "\0" || text.includes(previous.charAt(0)) ? "\0" : previous + text;
  }
  if (!text || /\s$/.test(text)) return "";
  return /(?:^|\s)(@[^\s@]*|\/[^\s/]*|#[^\s#]*)$/.exec(text)?.[1] ?? "\0";
}

export function triggerTextBefore(block: PMNode, offset: number): string {
  if (offset !== block.content.size) return triggerTail(block.textBetween(0, offset, "\0", "\0"));
  const cached = triggerTails.get(block);
  if (cached !== undefined) return cached;
  const tail = triggerTail(block.textBetween(0, offset, "\0", "\0"));
  triggerTails.set(block, tail);
  return tail;
}

function sameTokens(a: Mention[] | null, b: Mention[] | null) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((token, i) => {
    const other = b[i];
    return (
      other &&
      token.kind === other.kind &&
      token.ref === other.ref &&
      token.label === other.label &&
      token.gitStatus === other.gitStatus &&
      token.invokeText === other.invokeText
    );
  });
}

// The editor owns only the current projection. Look up offsets by block
// number so ordinary edits don't walk or shift preceding mention rows.
export function updateEditorDoc(previous: ComposerDocument, edit: ParagraphEdit): ComposerDocument {
  const { index, pos, before, after, appendedText } = edit;
  if (appendedText) {
    const block = serializeBlock(before);
    serializedBlocks.set(after, { text: block.text + appendedText, tokens: block.tokens });
    const tail = triggerTails.get(before);
    if (tail !== undefined) triggerTails.set(after, triggerTail(appendedText, tail));
    return { ...previous, text: previous.text + appendedText };
  }
  // Each preceding paragraph has two PM boundaries but just one newline.
  let i = 0;
  let end = previous.mentions.length;
  while (i < end) {
    const mid = (i + end) >>> 1;
    const at = previous.mentions[mid];
    if (at && at.index < index) i = mid + 1;
    else end = mid;
  }
  const priorExtra = previous.mentions[i - 1]?.totalExtra ?? 0;
  const start = pos - index + priorExtra;
  const text =
    previous.text.slice(0, start) +
    serializeBlock(after).text +
    previous.text.slice(start + serializeBlock(before).text.length);
  const removed = previous.mentions[i]?.index === index ? previous.mentions[i] : undefined;
  const row = mentionRow(after, index, priorExtra);
  const delta = (row?.extra ?? 0) - (removed?.extra ?? 0);
  const unchanged = sameTokens(removed?.tokens ?? null, row?.tokens ?? null);
  if (!delta && unchanged) return { ...previous, text };
  const mentions = previous.mentions.slice();
  mentions.splice(i, Number(!!removed), ...(row ? [row] : []));
  if (delta) {
    for (let j = i + Number(!!row); j < mentions.length; j++) {
      const following = mentions[j];
      if (following) mentions[j] = { ...following, totalExtra: following.totalExtra + delta };
    }
  }
  return { text, mentions, tokens: unchanged ? previous.tokens : collectTokens(mentions) };
}

export function copyMentions(doc: ComposerDocument): Mention[] {
  return doc.tokens.map((token) => ({ ...token }));
}
