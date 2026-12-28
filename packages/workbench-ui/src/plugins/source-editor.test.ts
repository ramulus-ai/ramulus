import { describe, expect, it } from "vitest";
import { editorText, fileText, type SourceEditor, savedSourceEditor, sourcePosition } from "./source-editor.ts";

describe("fileText", () => {
  const original = "a\r\nb\r\n";
  it("keeps CRLF across paste, deletion, retyping and undo", () => {
    expect(editorText(original)).toBe("a\nb\n");
    expect(fileText(original, "x\ny\n", original)).toBe("x\r\ny\r\n");
    expect(fileText(original, "", original)).toBe("");
    expect(fileText("", "x\ny\n", original)).toBe("x\r\ny\r\n");
    expect(fileText("x\ny", "a\nb\n", original)).toBe(original);
    expect(fileText("x\ny", original, "x\ny")).toBe("a\nb\n");
  });
  it("preserves distinct separators in unchanged lines", () => {
    const mixed = "a\r\nb\nc\r";
    expect(fileText(mixed, "a\nz\nc\n", mixed)).toBe("a\r\nz\nc\r");
    expect(fileText(mixed, "a\nz\nb\nc\n", mixed)).toBe("a\r\nz\r\nb\nc\r");
    expect(fileText(mixed, "a\nc\n", mixed)).toBe("a\r\nc\r");
  });
});

describe("sourcePosition", () => {
  it.each([
    ["a\n🌳b", 2, 3, 2, 5, 4],
    ["a\r\n🌳b", 2, 3, 3, 6, 5],
    ["a\rb\rc", 2, 5, 2, 3, 3],
    ["a\nb\n", 3, 1, 4, 4, 4],
    ["a\nb", 90, 1, 2, 3, 2],
    ["", 1, 1, 0, 0, 0],
  ] as const)("locates %j at %i, %i", (text, line, column, from, to, anchor) => {
    expect(sourcePosition(text, { line, column })).toEqual({ from, to, anchor });
  });
});

const first: SourceEditor = {
  file: { path: "plugin.tsx", revision: 2, digest: "a".repeat(64) },
  original: "// old",
  text: "// committed",
  previous: null,
  deleted: false,
  compared: 1,
};
const receipt = { draftId: "draft", revision: "3", sourceDigest: "b".repeat(64) };
const save = (current: SourceEditor, submitted = first) => savedSourceEditor(submitted, current, "draft", receipt);

describe("saving a plugin editor snapshot", () => {
  it("advances the base and preserves the editor across a second save", () => {
    const next = save(first);
    expect(next).toEqual({
      ...first,
      file: { path: first.file.path, revision: 3, digest: receipt.sourceDigest },
      previous: first.original,
      compared: 2,
      original: first.text,
      openedAt: 2,
    });
    const edited = { ...next, text: first.original };
    const undone = savedSourceEditor(edited, edited, "draft", {
      ...receipt,
      revision: "4",
      sourceDigest: "c".repeat(64),
    });
    expect(undone.openedAt).toBe(2);
    expect(undone.previous).toBe(first.text);
    expect(undone.original).toBe(first.original);
    expect(undone.file.revision).toBe(4);
  });
  it.each(["// 已完成选词", first.original, ""])("preserves later typing or undo to %j during upload", (text) => {
    const next = save({ ...first, text });
    expect(next.original).toBe(first.text);
    expect(next.text).toBe(text);
    expect(next.text).not.toBe(next.original);
  });
  it("rebases a restored entry on the new revision", () => {
    const restored = { ...first, deleted: true };
    expect(save(restored, restored)).toMatchObject({ deleted: false, previous: null });
  });
  it.each([
    { draftId: "other" },
    { revision: "2" },
    { revision: "4" },
    { sourceDigest: "" },
    { sourceDigest: "z".repeat(64) },
  ])("rejects an unrelated or incomplete receipt %o", (changes) => {
    expect(() => savedSourceEditor(first, first, "draft", { ...receipt, ...changes })).toThrow("outcome_unknown");
  });
  it("never applies the response to a reopened editor", () => {
    expect(() => save({ ...first, file: { ...first.file } })).toThrow("draft_conflict");
  });
});
