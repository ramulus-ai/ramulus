import { history, redo, undo } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it, vi } from "vitest";
import {
  copyMentions,
  paragraphEdit,
  serializeEditorDoc,
  triggerTextBefore,
  updateEditorDoc,
} from "./composer-document.ts";
import { analyzeComposerDoc } from "./composer-markdown.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "inline*" },
    text: { group: "inline" },
    inlineToken: { inline: true, group: "inline", atom: true, attrs: { ref: {}, kind: {}, label: {}, token: {} } },
    hardBreak: { inline: true, group: "inline" },
  },
});
const mention = (label: string) => schema.node("inlineToken", { kind: "file", ref: "src/a", token: "@src/a", label });

describe("incremental composer transactions", () => {
  it.each([10, 1000])("keeps %i paragraphs intact on repeated typing and composition", (size) => {
    const rows = Array.from({ length: size }, () => schema.node("paragraph", null, [schema.text("x".repeat(100))]));
    rows[0] = schema.node("paragraph", null, [mention("first"), schema.node("hardBreak"), schema.text("中文")]);
    let state = EditorState.create({ doc: schema.node("doc", null, rows) });
    let value = serializeEditorDoc(state.doc);
    for (const piece of ["p", "in", "拼音", " 😀", " **bold**"]) {
      const tr = state.tr.insertText(piece, state.doc.content.size - 1);
      const before = vi.spyOn(tr.before, "resolve");
      const after = vi.spyOn(tr.doc, "resolve");
      const scan = vi.spyOn(tr.doc, "forEach");
      const edit = paragraphEdit(tr);
      expect(edit?.index).toBe(size - 1);
      value = updateEditorDoc(value, edit!);
      const partial = analyzeComposerDoc(tr.doc, tr.doc.content.size - 1, tr.doc.content.size - 1, false, true, edit);
      expect(before).not.toHaveBeenCalled();
      expect(after).not.toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
      before.mockRestore();
      after.mockRestore();
      scan.mockRestore();
      // Rebuild independent nodes so the full serializer cannot read the
      // edited paragraph's incremental WeakMap entry.
      expect(value).toEqual(serializeEditorDoc(schema.nodeFromJSON(tr.doc.toJSON())));
      expect(partial).toEqual(analyzeComposerDoc(tr.doc, tr.doc.content.size - 1, tr.doc.content.size - 1, false));
      state = state.apply(tr);
    }
  });
  it.each([1000, 100_000])(
    "appends to a single %i-character paragraph without re-reading its prefix for triggers",
    (size) => {
      const paragraph = schema.node("paragraph", null, [
        mention("a"),
        schema.node("hardBreak"),
        schema.text("x".repeat(size)),
      ]);
      let state = EditorState.create({ doc: schema.node("doc", null, [paragraph]) });
      let value = serializeEditorDoc(state.doc);
      expect(triggerTextBefore(paragraph, paragraph.content.size)).toBe("\0");
      for (const [piece, expected] of [
        ["@not-triggered", "\0"],
        ["\t@", "@"],
        ["路径😀", "@路径😀"],
        ["/file#L1", "@路径😀/file#L1"],
        ["@again", "\0"],
        [" /", "/"],
        ["skill", "/skill"],
        ["/sub", "\0"],
        ["\u3000#", "#"],
        ["diff", "#diff"],
        ["#", "\0"],
        [" ##", "\0"],
        [" ", ""],
        ["拼音", "\0"],
      ] as const) {
        const tr = state.tr.insertText(piece, state.doc.content.size - 1);
        const edit = paragraphEdit(tr)!;
        expect(edit.appendedText).toBe(piece);
        const scan = vi.spyOn(edit.after, "forEach");
        const read = vi.spyOn(edit.after, "textBetween");
        const next = updateEditorDoc(value, edit);
        expect(triggerTextBefore(edit.after, edit.after.content.size)).toBe(expected);
        expect(next.mentions).toBe(value.mentions);
        expect(next.tokens).toBe(value.tokens);
        expect(scan).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        scan.mockRestore();
        read.mockRestore();
        const fresh = schema.nodeFromJSON(tr.doc.toJSON());
        expect(triggerTextBefore(fresh.child(0), edit.after.content.size)).toBe(expected);
        expect(next).toEqual(serializeEditorDoc(fresh));
        value = next;
        state = state.apply(tr);
      }
    },
  );

  it("looks up a middle caret without walking 1,000 mention-bearing paragraphs or collecting unchanged tokens", () => {
    const rows = Array.from({ length: 1000 }, (_, i) =>
      schema.node("paragraph", null, [mention(String(i)), schema.text("x".repeat(99))]),
    );
    const doc = schema.node("doc", null, rows);
    const state = EditorState.create({ doc });
    const original = serializeEditorDoc(doc);
    const pos = 920 * rows[0]!.nodeSize + 2;
    const caret = doc.resolve(pos);
    const tr = state.tr.insertText("中😀", pos, pos + 2);
    const before = vi.spyOn(doc, "resolve");
    const after = vi.spyOn(tr.doc, "resolve");
    let reads = 0;
    const mentions = new Proxy(original.mentions, {
      get(rows, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(rows, key, receiver);
      },
    });
    const edit = paragraphEdit(tr, caret)!;
    expect(edit.index).toBe(920);
    const next = updateEditorDoc({ ...original, mentions }, edit);
    expect(reads).toBeLessThanOrEqual(16);
    expect(before).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    before.mockRestore();
    after.mockRestore();
    expect(next.tokens).toBe(original.tokens);
    expect(next.mentions).toBe(mentions);
    expect(next).toEqual(serializeEditorDoc(schema.nodeFromJSON(tr.doc.toJSON())));
  });

  it("adjusts later offsets only when atoms change and handles IME replacements and multi-step fallbacks", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [mention("first")]),
      schema.node("paragraph", null, [schema.text("😀"), schema.node("hardBreak"), mention("second")]),
      schema.node("paragraph", null, [schema.text("pin")]),
    ]);
    let state = EditorState.create({ doc });
    let value = serializeEditorDoc(doc);
    const apply = (tr: Transaction) => {
      const edit = paragraphEdit(tr)!;
      expect(edit.appendedText).toBeUndefined();
      value = updateEditorDoc(value, edit);
      expect(value).toEqual(serializeEditorDoc(schema.nodeFromJSON(tr.doc.toJSON())));
      state = state.apply(tr);
    };
    apply(state.tr.delete(1, 2));
    apply(
      state.tr.replaceWith(
        1,
        1,
        schema.node("inlineToken", { kind: "file", ref: "目录/😀", label: "目录", token: "@目录/😀" }),
      ),
    );
    const end = state.doc.content.size - 1;
    apply(state.tr.insertText("拼", end - 3, end).setMeta("composition", 1));
    expect(value.text).toBe("@目录/😀\n😀\n@src/a\n拼");
    expect(copyMentions(value).map((token) => token.label)).toEqual(["目录", "second"]);
    expect(paragraphEdit(state.tr.insertText("!", state.doc.content.size - 1).insertText("x", 1))).toBeUndefined();
  });
  it("keeps the same submitted text through undo and redo beside a mention", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [mention("first"), schema.text(" 标题")]),
      schema.node("paragraph", null, [schema.text("输入")]),
    ]);
    let state = EditorState.create({ doc, plugins: [history()] });
    let value = serializeEditorDoc(doc);
    const apply = (tr: Transaction) => {
      const edit = paragraphEdit(tr);
      if (!edit) throw new Error("expected a local edit");
      value = updateEditorDoc(value, edit);
      state = state.apply(tr);
      expect(value).toEqual(serializeEditorDoc(state.doc));
    };
    apply(state.tr.insertText("法 😀", doc.content.size - 1));
    expect(value.text).toBe("@src/a 标题\n输入法 😀");
    expect(undo(state, apply)).toBe(true);
    expect(value.text).toBe("@src/a 标题\n输入");
    expect(redo(state, apply)).toBe(true);
    expect(value.text).toBe("@src/a 标题\n输入法 😀");
  });
  it("preserves duplicate mention precedence and offsets, and invalidates on split and cross-paragraph replace", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [mention("first")]),
      schema.node("paragraph", null, [schema.text("xyz"), mention("second")]),
      schema.node("paragraph", null, [schema.text("tail")]),
    ]);
    const state = EditorState.create({ doc });
    const tr = state.tr.delete(7, 8);
    const old = serializeEditorDoc(doc);
    expect(copyMentions(old)[0]?.label).toBe("second");
    const updated = updateEditorDoc(old, paragraphEdit(tr)!);
    expect(updated).toEqual(serializeEditorDoc(tr.doc));
    expect(copyMentions(updated)[0]?.label).toBe("first");
    expect(paragraphEdit(state.tr.split(6))).toBeUndefined();
    const editThenJoin = state.tr
      .insertText("!", doc.content.size - 1)
      .join(doc.child(0).nodeSize + doc.child(1).nodeSize);
    expect(paragraphEdit(editThenJoin)).toBeUndefined();
    expect(paragraphEdit(state.tr.insertText("pasted", 1, 7))).toBeUndefined();
  });
});
