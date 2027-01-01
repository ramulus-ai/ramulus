import { autocompletion, closeBrackets, closeBracketsKeymap, startCompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, highlightActiveLine, keymap, lineNumbers, tooltips } from "@codemirror/view";
import { useLayoutEffect, useRef } from "react";
import { useT } from "../i18n.tsx";
import {
  getLoadedLanguageForPath,
  loadLanguageForPath,
  sourceHighlightStyle,
} from "../workbench/preview/source-highlight.ts";
import { authorCompletion } from "./author-completion.ts";

export interface EditorInput {
  path: string;
  value: string;
  disabled: boolean;
  problem?: { line: number; column: number } | undefined;
  onLocated?: (() => void) | undefined;
  change: (value: string) => void;
  fallback: () => void;
}

const access = (disabled: boolean) => [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)];

export function CodeEditor(props: EditorInput) {
  const t = useT();
  const latest = useRef(props);
  const mount = useRef<HTMLDivElement>(null);
  const current = useRef<{ view: EditorView; mode: Compartment } | null>(null);
  const { path, disabled, problem, value } = props;
  useLayoutEffect(() => {
    latest.current = props;
  });
  useLayoutEffect(() => {
    const parent = mount.current;
    if (!parent) return;
    const initial = latest.current;
    const language = new Compartment(),
      mode = new Compartment();
    const ready = getLoadedLanguageForPath(path);

    try {
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: initial.value,
          extensions: [
            EditorState.tabSize.of(2),
            indentUnit.of("  "),
            lineNumbers(),
            EditorView.lineWrapping,
            tooltips({
              position: "absolute",
              tooltipSpace(view) {
                const box = view.dom.getBoundingClientRect();
                const pane = view.dom.closest(".dlg-b")?.getBoundingClientRect();
                return {
                  left: Math.max(0, box.left) + 6,
                  right: Math.min(window.innerWidth, box.right) - 6,
                  top: Math.max(0, pane?.top ?? 0) + 8,
                  bottom: Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight) - 8,
                };
              },
            }),
            history(),
            highlightActiveLine(),
            bracketMatching(),
            indentOnInput(),
            closeBrackets(),
            syntaxHighlighting(sourceHighlightStyle),
            language.of(ready ?? []),
            mode.of(access(initial.disabled)),
            autocompletion({ override: [authorCompletion], maxRenderedOptions: 12, icons: false, selectOnOpen: false }),
            keymap.of([...closeBracketsKeymap, ...historyKeymap, ...defaultKeymap]),
            EditorView.contentAttributes.of({
              "aria-label": path,
              spellcheck: "false",
              autocorrect: "off",
              autocapitalize: "off",
              dir: "ltr",
            }),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                const text = update.state.sliceDoc();
                if (text !== latest.current.value) latest.current.change(text);
              }
            }),
          ],
        }),
      });
      current.current = { view, mode };
      if (!ready)
        void loadLanguageForPath(path)
          .then((support) => {
            if (support && current.current?.view === view) view.dispatch({ effects: language.reconfigure(support) });
          })
          .catch(() => {
            /* Highlighting is optional. */
          });
      return () => {
        current.current = null;
        view.destroy();
      };
    } catch {
      parent.replaceChildren();
      initial.fallback();
    }
  }, [path]);
  useLayoutEffect(() => {
    const view = current.current?.view;
    if (view && view.state.sliceDoc() !== value) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: 0 } });
    }
  }, [value]);
  useLayoutEffect(() => {
    const active = current.current;
    if (active) active.view.dispatch({ effects: active.mode.reconfigure(access(disabled)) });
  }, [disabled]);
  function jump() {
    const view = current.current?.view;
    if (!view || !problem || disabled) return;
    const line = view.state.doc.line(Math.min(view.state.doc.lines, problem.line));
    const anchor = Math.min(line.to, line.from + problem.column - 1);
    view.dom.scrollIntoView({ block: "nearest" });
    view.focus();
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
  }
  useLayoutEffect(() => {
    if (!disabled && problem && props.onLocated && current.current) {
      jump();
      props.onLocated();
    }
  });
  const suggest = () => {
    const view = current.current?.view;
    if (!view || disabled || view.composing) return;
    view.focus();
    startCompletion(view);
  };
  return (
    <>
      <div className="plugin-code" dir="ltr" ref={mount} />
      <div className="plugin-line">
        <button type="button" className="btn xs" disabled={disabled} onClick={suggest}>
          {t("plugins.complete")}
        </button>
        {problem ? (
          <button type="button" className="btn xs" disabled={disabled} onClick={jump}>
            {t("editor.jumpToError", { line: problem.line })}
          </button>
        ) : null}
        <button type="button" className="btn xs ghost" disabled={disabled} onClick={props.fallback}>
          {t("plugins.plain")}
        </button>
      </div>
    </>
  );
}
