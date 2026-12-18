import { getSchema } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { extensions, readDocument } from "./document.ts";

const schema = getSchema(extensions);
function load(src: string) {
  const codec = readDocument(src);
  const doc = schema.nodeFromJSON(codec.content);
  doc.check();
  codec.bind(doc);
  return { doc, write: codec.write };
}
describe("Markdown source preservation", () => {
  it.each([
    "",
    "---\ntitle: Test\n---\n",
    "# Title\r\n\r\nA\r\n\r\n* B\r\n",
    "Hi\n\n$$x$$\n\n<div>Raw</div>",
    "- [ ] A\n- [x] B\n",
    "a\n\n[b]: ./b\n",
    "| A | B |\n|---|---|\n|a|b|\n",
    "~~~mermaid\nA --> B\n~~~\n",
    "\uFEFF# Markdown\n",
  ])("unchanged source %j", (src) => {
    const { doc, write } = load(src);
    expect(write(doc)).toBe(src);
  });
  it.each([
    "- [ ] hello\n- [x] done",
    "| name | value |\n| --- | --- |\n| hello | test |",
    "hello ![photo](./pic.png) and [docs](./guide.md)",
    "~~~js\nhello\n~~~",
  ])("round-trips a changed rich block %j", (source) => {
    const { doc, write } = load(source);
    expect(doc.firstChild?.type.name).not.toBe("literal");
    const changed = schema.nodeFromJSON(JSON.parse(JSON.stringify(doc.toJSON()).replace("hello", "修改")));
    const saved = write(changed);
    expect(saved).toContain("修改");
    expect(load(saved).doc.toJSON()).toEqual(changed.toJSON());
  });
  it("preserves noncanonical formatting after undo recreates a node", () => {
    const src = "__bold__\r\n\r\n* item\r\n";
    const { doc, write } = load(src);
    const copy = schema.nodeFromJSON(doc.toJSON());
    expect(write(copy)).toBe(src);
    const next = copy.copy(copy.content.replaceChild(1, schema.nodes.paragraph!.create(null, schema.text("edited"))));
    expect(write(next)).toBe("__bold__\r\n\r\nedited\r\n");
  });
  it("changes only the touched paragraph including on CRLF", () => {
    const src = "---\r\ntitle: Test\r\n---\r\n# Title\r\n\r\nhello\r\n\r\n\r\n* foo\r\n* bar\r\n";
    const { doc, write } = load(src);
    const next = doc.copy(doc.content.replaceChild(1, schema.nodes.paragraph!.create(null, schema.text("edited"))));
    expect(write(next)).toBe(src.replace("hello", "edited"));
    expect(write(doc)).toBe(src);
  });
});
