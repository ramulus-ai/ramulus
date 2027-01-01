import { formatRamulusUri, parseRamulusUri, unscopeIdentifier } from "@ramulus/core";
import type { ClipboardEvent } from "react";

const BLOCK_COPY_TAGS = new Set([
  "p",
  "div",
  "li",
  "pre",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "hr",
]);

function serializeFragmentToPlainText(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      parts.push("\n");
      return;
    }
    if (tag === "style" || tag === "script" || tag === "svg") return;
    const isBlock = BLOCK_COPY_TAGS.has(tag);
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]?.endsWith("\n")) {
      parts.push("\n");
    }
    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]?.endsWith("\n")) {
      parts.push("\n");
    }
  };
  walk(root);
  return parts
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
}

function normalizeChipForCopy(chip: Element, standalone = false): { plain: string; htmlReplacement: Node } {
  const doc = chip.ownerDocument;
  const mentionToken = chip.getAttribute("data-mention-token")?.trim();
  if (mentionToken) {
    return { plain: mentionToken, htmlReplacement: doc.createTextNode(mentionToken) };
  }
  const rawHref = chip.getAttribute("data-ramulus-href")?.trim() || "";
  const kind = chip.getAttribute("data-ramulus-kind")?.trim() || "";
  const rawIdAttr = chip.getAttribute("data-ramulus-id")?.trim() || "";
  const lbl = chip.querySelector(".im-lbl")?.textContent?.trim() || "";
  if (rawHref) {
    const parsed = parseRamulusUri(rawHref);
    // Share and invitation targets retain their original URI. Check the
    // actual destination before including it in either clipboard format.
    const url = parsed ? new URL(formatRamulusUri(parsed)) : null;
    if (!url || url.protocol !== "ramulus:" || url.username || url.password || url.port) {
      const plain = lbl || chip.textContent?.trim() || rawHref;
      return { plain, htmlReplacement: doc.createTextNode(plain) };
    }
    // Escape HTML and Markdown delimiters left by URL serialization without
    // double-encoding existing percent escapes or query separators.
    const cleanHref = url.href.replace(/[<>"'()`\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const label = lbl || (kind !== "file" && kind !== "diff" ? unscopeIdentifier(rawIdAttr) : rawIdAttr) || cleanHref;
    const a = doc.createElement("a");
    a.setAttribute("href", cleanHref);
    a.setAttribute("data-ramulus-href", cleanHref);
    a.textContent = label;
    const plain = standalone || label === cleanHref ? cleanHref : `[${label}](${cleanHref})`;
    return { plain, htmlReplacement: a };
  }
  const fileHref = chip.getAttribute("data-file-href")?.trim() || "";
  const filePath = chip.getAttribute("data-file-path")?.trim() || "";
  if (fileHref || filePath) {
    const label = lbl || chip.textContent?.trim() || fileHref || filePath;
    const code = doc.createElement("code");
    code.textContent = label;
    return { plain: label, htmlReplacement: code };
  }
  const fallback = lbl || chip.textContent?.trim() || "";
  return { plain: fallback, htmlReplacement: doc.createTextNode(fallback) };
}

const RENDERED_CHIP_SELECTOR =
  "a[data-ramulus-href], [data-mention-token], a[data-file-path], a[data-file-href], .inline-material";

// Selecting a single chip copies its link. A passage containing links keeps its readable Markdown.
// A DOM Range around only the label omits the enclosing chip from cloneContents().
function selectedChip(range: Range, box: Element, chips: NodeListOf<Element>): Element | undefined {
  if (chips.length === 1 && box.textContent?.trim() === chips[0]?.textContent?.trim()) return chips[0];
  if (chips.length) return;
  const node = range.commonAncestorContainer;
  const chip = (node instanceof Element ? node : node.parentElement)?.closest(RENDERED_CHIP_SELECTOR);
  if (!chip) return;
  const selected = range.toString().trim();
  if (
    selected &&
    (selected === chip.querySelector(".im-lbl")?.textContent?.trim() || selected === chip.textContent?.trim())
  ) {
    return chip;
  }
}

/**
 * Extracts clean plain text from a DOM Range, normalizing rendered Ramulus entity/mention/file chips
 * and stripping decorative chip chrome (`.im-ico`, `.im-badge`, status dots) so selections across
 * inline chips never yield mashed badge text or broken links.
 */
export function extractCleanTextFromRange(range: Range): string {
  if (typeof document === "undefined") return range.toString();
  const box = document.createElement("div");
  box.appendChild(range.cloneContents());
  const chips = box.querySelectorAll(RENDERED_CHIP_SELECTOR);
  const single = selectedChip(range, box, chips);
  if (single) return normalizeChipForCopy(single, true).plain;

  for (const chip of chips) {
    if (!chip.parentNode) continue;
    const { plain } = normalizeChipForCopy(chip);
    chip.parentNode.replaceChild(document.createTextNode(plain), chip);
  }
  for (const noise of Array.from(box.querySelectorAll(".im-ico, .im-badge, .im-status-dot, .im-git-dot"))) {
    noise.remove();
  }
  return serializeFragmentToPlainText(box) || range.toString();
}

/**
 * Delegated `onCopy` handler for rendered `.md` / `.prose-u` containers.
 * Only intervenes when the active selection contains rendered Ramulus entity/mention/file chips,
 * replacing `href="#"`, local `file://` SVGs, and glued `.im-badge` labels with clean cross-device
 * plain text and semantic HTML.
 */
export function handleRenderedMarkdownCopy(e: ClipboardEvent<HTMLElement>): void {
  if (e.defaultPrevented || typeof window === "undefined" || !e.clipboardData) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  const hostEl = e.currentTarget;
  if (!hostEl.contains(range.commonAncestorContainer)) return;

  const CHIP_SEL = RENDERED_CHIP_SELECTOR;
  const htmlBox = document.createElement("div");
  htmlBox.appendChild(range.cloneContents());
  const chipsInSelection = htmlBox.querySelectorAll(CHIP_SEL);

  const single = selectedChip(range, htmlBox, chipsInSelection);
  if (single) {
    const { plain, htmlReplacement } = normalizeChipForCopy(single, true);
    const wrap = document.createElement("div");
    wrap.appendChild(htmlReplacement);
    e.clipboardData.setData("text/plain", plain);
    e.clipboardData.setData("text/html", wrap.innerHTML);
    e.preventDefault();
    return;
  }
  if (chipsInSelection.length === 0 && !htmlBox.querySelector(".im-ico .rm-ficon")) return;

  const plainBox = htmlBox.cloneNode(true) as HTMLDivElement;

  const replaceChips = (root: Element, mode: "plain" | "html") => {
    const matches = Array.from(root.querySelectorAll(CHIP_SEL));
    for (const chip of matches) {
      if (!chip.parentNode) continue;
      const { plain, htmlReplacement } = normalizeChipForCopy(chip);
      chip.parentNode.replaceChild(mode === "plain" ? root.ownerDocument.createTextNode(plain) : htmlReplacement, chip);
    }
    // Strip any leftover decorative chip icons/badges if a partial chip boundary was cloned.
    for (const noise of Array.from(root.querySelectorAll(".im-ico, .im-badge, .im-status-dot, .im-git-dot"))) {
      noise.remove();
    }
  };

  replaceChips(plainBox, "plain");
  replaceChips(htmlBox, "html");

  const plain = serializeFragmentToPlainText(plainBox);
  if (!plain) return;
  e.clipboardData.setData("text/plain", plain);
  e.clipboardData.setData("text/html", htmlBox.innerHTML);
  e.preventDefault();
}
