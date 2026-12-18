import { type JSONContent, Node } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { MarkdownManager } from "@tiptap/markdown";
import type { Node as PMNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { marked } from "marked";

// These blocks are rendered by DocumentPreview. Keep their source opaque during edits.
const Literal = Node.create({
  name: "literal",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes: () => ({ source: { default: "", rendered: false } }),
  renderHTML: ({ node }) => ["pre", { class: "md-literal" }, String(node.attrs.source)],
});
// Workspace paths must never be requested relative to the Workbench origin.
const Picture = Image.extend({
  renderHTML: ({ node }) => ["span", { class: "md-picture" }, String(node.attrs.alt || node.attrs.src)],
}).configure({ inline: true });
export const extensions = [
  StarterKit.configure({ link: { openOnClick: false, autolink: false }, underline: false, trailingNode: false }),
  TaskList,
  TaskItem.configure({ nested: true, a11y: { checkboxLabel: (n) => n.textContent || "☐" } }),
  TableKit,
  Picture,
  Literal,
];
const manager = new MarkdownManager({ extensions });
type Piece = { node: JSONContent; raw: string; after: string };
export function readDocument(source: string) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const prefix = /^\uFEFF?(?:---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))?/.exec(source)?.[0] ?? "";
  const body = source.slice(prefix.length);
  const normalized = body.replaceAll("\r\n", "\n");
  const blocks: Piece[] = [];
  let offset = 0,
    start = 0,
    leading = prefix;
  function gap(value: string) {
    const last = blocks.at(-1);
    if (last) last.after += value;
    else leading += value;
  }
  for (const token of marked.lexer(normalized)) {
    const pos = normalized.indexOf(token.raw, offset);
    if (pos < 0 || !token.raw) {
      const rest = body.slice(start);
      blocks.push({ node: { type: "literal", attrs: { source: rest } }, raw: rest, after: "" });
      start = body.length;
      break;
    }
    const end = pos + token.raw.length;
    const advance = (count: number) => {
      const before = start;
      while (offset < count) {
        if (body.startsWith("\r\n", start)) start++;
        start++;
        offset++;
      }
      return body.slice(before, start);
    };
    gap(advance(pos));
    const full = advance(end);
    const raw = full.replace(/(?:\r?\n)+$/, "");
    if (!raw.trim()) {
      gap(full);
      continue;
    }
    let node: JSONContent | undefined;
    if (token.type !== "def" && !/(?:<\/?[a-z!]|\$\$|\$[^$\n]+\$|^>\s*\[!|^\s*[`~]{3,}\s*mermaid|\]\[)/i.test(raw)) {
      const parsed = manager.parse(raw).content;
      if (parsed?.length === 1) node = parsed[0];
    }
    blocks.push({ node: node ?? { type: "literal", attrs: { source: raw } }, raw, after: full.slice(raw.length) });
  }
  gap(body.slice(start));
  const content: JSONContent = {
    type: "doc",
    content: blocks.length ? blocks.map((b) => b.node) : [{ type: "paragraph" }],
  };
  // ProseMirror retains unchanged node identities across transactions, including undo.
  const original = new WeakMap<PMNode, Piece>();
  const before = new WeakMap<PMNode, string>();
  const serialized = new WeakMap<PMNode, string>();
  const trailing = blocks.at(-1)?.after ?? "";
  let initial: PMNode | undefined;
  function bind(doc: PMNode) {
    initial = doc;
    doc.forEach((n, _, i) => {
      const part = blocks[i];
      if (part) original.set(n, part);
      if (i) before.set(n, blocks[i - 1]?.after ?? "");
    });
  }
  function write(doc: PMNode) {
    // Undo can recreate nodes with equivalent content and different identities.
    if (initial?.eq(doc)) return source;
    let result = leading;
    doc.forEach((n, _, i) => {
      const old =
        original.get(n) ?? (initial?.childCount === doc.childCount && initial.child(i).eq(n) ? blocks[i] : undefined);
      let value = old?.raw ?? serialized.get(n);
      if (value === undefined) {
        value =
          n.type.name === "literal"
            ? String(n.attrs.source)
            : manager.serialize({ type: "doc", content: [n.toJSON()] }).replaceAll("\n", eol);
        serialized.set(n, value);
      }
      result += value;
      if (i === doc.childCount - 1) result += trailing;
      else
        result +=
          old?.after ||
          before.get(doc.child(i + 1)) ||
          (doc.childCount === blocks.length ? blocks[i]?.after : null) ||
          eol + eol;
    });
    return result;
  }
  return { content, bind, write };
}
