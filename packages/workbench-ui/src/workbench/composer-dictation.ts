import { type Editor, Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, type Node as PMNode, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { speechAtCaret } from "./speech-text.ts";

type Preview = { from: number; to: number; text: string };
const previewKey = new PluginKey<Preview | null>("dictation");

function insertion(doc: PMNode, { from, to, text }: Preview) {
  if (from !== to || !text) return text;
  const { nodeBefore, nodeAfter } = doc.resolve(from);
  const left = nodeBefore?.text?.slice(-1) ?? "";
  const right = nodeAfter?.text?.slice(0, 1) ?? "";
  return speechAtCaret(left, text, right);
}

// Provisional speech is not part of the document, undo stack, autosaved
// draft or clipboard. Track the original range through edits elsewhere.
export const DictationExtension = Extension.create({
  name: "composerDictation",
  addProseMirrorPlugins() {
    return [
      new Plugin<Preview | null>({
        key: previewKey,
        state: {
          init: () => null,
          apply(tr, prev) {
            const text = tr.getMeta(previewKey) as string | null | undefined;
            if (text === null) return null;
            if (text !== undefined) {
              const { from, to } = prev ?? tr.selection;
              return { from, to, text };
            }
            if (!prev || !tr.docChanged) return prev;
            let { from, to } = prev;
            for (const step of tr.mapping.maps) {
              let touched = false;
              step.forEach((start, end) => {
                if (start < to && end > from) touched = true;
              });
              // A manual edit inside the selection takes precedence. Collapse
              // to an insertion point instead of deleting the new content.
              const end = step.map(to, -1);
              from = step.map(from, 1);
              to = touched ? from : Math.max(from, end);
            }
            return { ...prev, from, to };
          },
        },
        props: {
          decorations(state) {
            const preview = previewKey.getState(state);
            if (!preview?.text) return null;
            const { from, to } = preview;
            const value = insertion(state.doc, preview);
            const widget = Decoration.widget(
              from,
              () => {
                const span = document.createElement("span");
                span.className = "composer-dictation-preview";
                // Keep earlier clauses visually quiet. Only mark the last
                // phrase, where recognizers usually revise the wording.
                const tail = value.match(/[^\p{Terminal_Punctuation}\s]+[\p{Terminal_Punctuation}\s]*$/u)?.[0] ?? value;
                const pending = document.createElement("span");
                pending.className = "composer-dictation-tail";
                pending.textContent = tail;
                span.append(value.slice(0, -tail.length), pending);
                return span;
              },
              { key: value, side: -1, ignoreSelection: true },
            );
            const decorations = [widget];
            if (to > from) decorations.push(Decoration.inline(from, to, { class: "composer-dictation-replaced" }));
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

export function previewSpeech(editor: Editor, text: string | null) {
  const { state, dispatch, dom } = editor.view;
  const prev = previewKey.getState(state);
  if ((prev?.text ?? null) === text) return;
  const follow = dom.scrollTop + dom.clientHeight >= dom.scrollHeight - 4;
  dispatch(state.tr.setMeta(previewKey, text).setMeta("addToHistory", false));
  if (text && follow && (prev?.to ?? state.selection.to) === state.doc.content.size - 1) {
    dom.scrollTop = dom.scrollHeight;
  }
}

export function commitSpeech(editor: Editor, text: string) {
  const { state, dispatch } = editor.view;
  const { from, to } = previewKey.getState(state) ?? state.selection;
  const value = insertion(state.doc, { from, to, text: text.trim() });
  if (!value) return;
  const tr = closeHistory(state.tr).setMeta(previewKey, null);
  const paragraph = state.schema.nodes.paragraph;
  if (paragraph && /[\r\n]/.test(value)) {
    const blocks = value.split(/\r\n?|\n/).map((line) => paragraph.create(null, line ? state.schema.text(line) : null));
    tr.replace(from, to, new Slice(Fragment.fromArray(blocks), 1, 1));
  } else {
    tr.insertText(value, from, to);
  }
  if (state.selection.from === from && state.selection.to === to) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(to, 1))));
    tr.scrollIntoView();
  }
  dispatch(tr);
  dispatch(closeHistory(editor.state.tr));
}
