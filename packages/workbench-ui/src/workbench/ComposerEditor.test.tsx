import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { undo } from "@tiptap/pm/history";
import { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor.tsx";

afterEach(cleanup);

function selectionAt(view: EditorView, start: number) {
  const select = (from: number, to = from) => {
    const selection = TextSelection.create(view.state.doc, start + from, start + to);
    act(() => view.dispatch(view.state.tr.setSelection(selection)));
  };
  const expectReuse = (offset: number) => {
    const scan = vi.spyOn(view.state.doc, "forEach");
    const add = vi.spyOn(DecorationSet.prototype, "add");
    const inline = vi.spyOn(Decoration, "inline");
    try {
      select(offset + 1);
      select(offset + 2);
      select(offset + 1, offset + 3);
      expect(scan).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
      expect(inline).not.toHaveBeenCalled();
    } finally {
      inline.mockRestore();
      add.mockRestore();
      scan.mockRestore();
    }
  };
  return { select, expectReuse };
}

it.each([1000, 100_000])("reuses decorations across caret moves after %i characters", (size) => {
  const change = vi.fn();
  const trigger = vi.fn();
  const line = "plain **bold** `see @hidden` @file end";
  const prefix = `${"x".repeat(99)}\n`.repeat(size / 100);
  const mention = { kind: "file" as const, ref: "src/path.ts", label: "path.ts" };
  const value = `${prefix}@${mention.ref} ${line}`;
  const { container } = render(
    <ComposerEditor
      value={value}
      tokens={[mention]}
      placeholder="Type"
      ariaLabel="Editor"
      triggerOpen
      onChange={change}
      onTriggerChange={trigger}
    />,
  );
  const dom = container.querySelector<TiptapEditorHTMLElement>(".composer-editor")!;
  const { view } = dom.editor!;
  const start = view.state.doc.content.size - line.length - 1;
  const { select, expectReuse } = selectionAt(view, start);
  select(0);
  expectReuse(0);
  if (size === 1000) {
    const bold = line.indexOf("bold");
    select(bold);
    expect(dom.querySelectorAll(".cm-syntax.is-active")).toHaveLength(2);
    expectReuse(bold);
    select(bold + 1);
    fireEvent.compositionStart(dom);
    select(bold + 2);
    expect(dom.querySelector(".cm-syntax.is-active")).toBeNull();
    fireEvent.compositionEnd(dom);
    expect(dom.querySelectorAll(".cm-syntax.is-active")).toHaveLength(2);
    select(line.indexOf("@hidden") + 3);
    expect(dom.querySelector(".cm-syntax.is-active")).toBeNull();
    expect(dom.querySelectorAll(".cm-code-edge.is-active")).toHaveLength(2);
    expect(trigger).toHaveBeenLastCalledWith(null);
  }
  const file = line.indexOf("@file");
  select(file + 2);
  expect(dom.querySelector(".cm-code-edge.is-active")).toBeNull();
  expect(dom.querySelector(".composer-trigger-active")?.textContent).toBe("@f");
  select(file + 5);
  expect(dom.querySelector(".composer-trigger-active")?.textContent).toBe("@file");
  expect(trigger).toHaveBeenLastCalledWith({
    kind: "@",
    query: "file",
    from: start + file,
    to: start + file + 5,
    atStart: false,
  });
  select(line.length);
  expect(dom.querySelector(".composer-trigger-active")).toBeNull();
  expect(dom.querySelector(".inline-material.is-leading .im-lbl")?.textContent).toBe(mention.label);
  expect(change).not.toHaveBeenCalled();
  act(() => view.dispatch(view.state.tr.insertText("拼")));
  expect(change).toHaveBeenLastCalledWith(`${value}拼`, [mention]);
  act(() => {
    expect(undo(view.state, view.dispatch)).toBe(true);
  });
  expect(change).toHaveBeenLastCalledWith(value, [mention]);
});

it("ignores apparent syntax in a fence body and updates the indented closing marker", () => {
  const { container } = render(
    <ComposerEditor value={"~~~\n**bold**\n  ~~~"} placeholder="Type" ariaLabel="Editor" onChange={vi.fn()} />,
  );
  const dom = container.querySelector<TiptapEditorHTMLElement>(".composer-editor")!;
  const { view } = dom.editor!;
  const body = selectionAt(view, view.state.doc.child(0).nodeSize + 1);
  body.select(0);
  body.expectReuse(0);
  expect(dom.querySelector(".cm-syntax.is-active")).toBeNull();
  const closing = selectionAt(view, view.state.doc.content.size - "  ~~~".length - 1);
  closing.select(0);
  closing.select(2);
  expect(dom.querySelector(".is-close .cm-syntax.is-active")?.textContent).toBe("~~~");
  closing.expectReuse(2);
  closing.select(0);
  expect(dom.querySelector(".cm-syntax.is-active")).toBeNull();
});

it("keeps trigger positions in editor units and reads the current projection when submitting a long draft", () => {
  const ref = createRef<ComposerEditorHandle>();
  const change = vi.fn();
  const trigger = vi.fn();
  render(
    <ComposerEditor
      ref={ref}
      value=""
      placeholder="Type"
      ariaLabel="Editor"
      onChange={change}
      onTriggerChange={trigger}
    />,
  );
  const editor = ref.current!;
  const file = { kind: "file" as const, ref: "src/long-name.ts", label: "long-name.ts" };
  const body = "x".repeat(100_000);
  act(() => {
    editor.insertToken({ ...file, token: `@${file.ref}` });
    editor.insertText(body);
    editor.insertText("@inside");
  });
  expect(trigger).toHaveBeenLastCalledWith(null);
  act(() => {
    editor.insertText("\u3000@");
    editor.insertText("路径😀");
  });
  // One paragraph boundary, one atomic file and its trailing space.
  const from = 3 + body.length + "@inside\u3000".length;
  const to = from + "@路径😀".length;
  expect(trigger).toHaveBeenLastCalledWith({ kind: "@", query: "路径😀", from, to, atStart: false });
  const agent = { kind: "agent" as const, ref: "a-1", label: "Agent" };
  act(() => editor.insertToken({ ...agent, token: "@a-1" }, { from, to }));
  expect(change).toHaveBeenLastCalledWith(`@${file.ref} ${body}@inside\u3000@a-1 `, [file, agent]);
  const scan = vi.spyOn(PMNode.prototype, "forEach");
  try {
    const tokens = editor.getTokens();
    const command = editor.getLeadingCommand();
    expect(scan).not.toHaveBeenCalled();
    expect(command).toBeNull();
    expect(tokens).toEqual([file, agent]);
    tokens[0]!.label = "mutated";
    expect(editor.getTokens()[0]).toEqual(file);
  } finally {
    scan.mockRestore();
  }
});
