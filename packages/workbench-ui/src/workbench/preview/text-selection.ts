import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

// Keep an editor-local snapshot. Neither the file path nor unselected text is
// sent to the tool. A selection is never an authorization to save the file.
export function captureTextSelection(view: EditorView, current: () => boolean) {
  const { doc, selection } = view.state;
  const { from, to, empty } = selection.main;
  if (empty || selection.ranges.length !== 1 || to - from > 16384) return;
  const input = view.state.sliceDoc(from, to);
  const valid = () => current() && view.state.doc === doc && view.state.selection.eq(selection);
  const editable = () => !view.state.readOnly && view.state.facet(EditorView.editable);
  if (!editable()) return { input, valid };
  return {
    input,
    valid,
    replace: (value: string) => {
      if (!valid() || !editable() || view.composing) return false;
      const insert = view.state.toText(value);
      view.dispatch({
        changes: { from, to, insert },
        selection: EditorSelection.range(from, from + insert.length),
        annotations: isolateHistory.of("full"),
        userEvent: "input.replace",
        scrollIntoView: true,
      });
      view.focus();
      return true;
    },
  };
}
