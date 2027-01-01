import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { captureTextSelection } from "./text-selection.ts";

const input = "River\nriver\nMoss\nRiver";
const doc = `before\n${input}\nafter`;
function editor(readOnly = false) {
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: 7, head: 7 + input.length },
      extensions: [history(), EditorState.readOnly.of(readOnly)],
    }),
  });
}
it("replaces exactly the selected text as one independently undoable edit", () => {
  const view = editor();
  try {
    const snapshot = captureTextSelection(view, () => true);
    expect(snapshot?.input).toBe(input);
    expect(view.state.doc.toString()).toBe(doc);
    expect(snapshot?.replace?.("River\nMoss")).toBe(true);
    expect(view.state.doc.toString()).toBe("before\nRiver\nMoss\nafter");
    expect(snapshot?.replace?.("again")).toBe(false);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  } finally {
    view.destroy();
  }
});
it("rejects an edited document, moved range, replaced editor or a read-only target", () => {
  const view = editor(),
    readOnly = editor(true);
  try {
    expect(captureTextSelection(readOnly, () => true)?.replace).toBeUndefined();
    expect(captureTextSelection(view, () => false)?.replace?.("gone")).toBe(false);
    const moved = captureTextSelection(view, () => true);
    view.dispatch({ selection: { anchor: 8, head: 11 } });
    expect(moved?.replace?.("gone")).toBe(false);
    const edited = captureTextSelection(view, () => true);
    view.dispatch({ changes: { from: 0, to: 1, insert: "B" } });
    expect(edited?.replace?.("gone")).toBe(false);
    expect(view.state.doc.toString()).toBe(doc.replace("before", "Before"));
  } finally {
    view.destroy();
    readOnly.destroy();
  }
});
