import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { authorCapabilities, authorMethods, optionalSteps } from "@ramulus/core/plugin-author";

const views = [
  "Panel",
  "Stack",
  "List",
  "Meter",
  "Toggle",
  "Select",
  "Input",
  "Button",
  "ActionLink",
  "Annotation",
  "Text",
  "Badge",
  "Notice",
  "Diff",
  "Table",
  "WebView",
  "Progress",
  "svg",
];
const names = (items: readonly string[], type = "variable"): Completion[] => items.map((label) => ({ label, type }));
const pageLeaves = ["Text", "Badge", "Notice", "Meter", "svg"];
const pageViews = ["Panel", "Stack", "List", "Button", "Toggle", "Progress", ...pageLeaves];
const drawingProps = new Map([
  ["svg", ["width", "height", "aria-label"]],
  ["line", ["x1", "y1", "x2", "y2", "stroke", "strokeWidth"]],
  ["circle", ["cx", "cy", "r", "fill"]],
  ["rect", ["x", "y", "width", "height", "rx", "fill"]],
]);
const pageProps: Completion[] = [
  ...names(["title", "columns", "rows", "chartColumn", "actionId", "layout"], "property"),
  { label: "program", type: "property", detail: "page.tsx", apply: 'program="page.tsx"' },
  { label: "renderDetail", type: "property", detail: "(row, index) => Child", info: pageLeaves.join(" | ") },
];
const globals = [
  ...names(["ctx", "schema"]),
  ...names(["defineAction", "defineHost", "defineOperation", "definePage"], "function"),
  { label: "PageContext", type: "type" },
  ...names(views, "class"),
];
const scopes = new Map<string, Completion[]>();
for (const [scope, methods] of Object.entries(authorMethods)) {
  scopes.set(
    scope,
    Object.entries(methods).map(([label, signature]) => ({
      label,
      type: "method",
      ...(signature.startsWith("()") ? { detail: "()" } : {}),
      info: label + signature,
    })),
  );
}
scopes.get("ctx")?.push(...names(["workspace", "state", "signal"], "property"));
scopes.set("ctx.signal", [
  { label: "aborted", type: "property" },
  { label: "throwIfAborted", type: "method" },
]);

/** Offer only the built-in authoring vocabulary. No file reads, remote type requests,
 * automatic imports or evaluation of an incomplete module. The Host still validates it. */
export function authorCompletion(context: CompletionContext): CompletionResult | null {
  const { state, pos, explicit } = context;
  const line = state.doc.lineAt(pos);
  const prefix = state.sliceDoc(Math.max(line.from, pos - 256), pos);
  const node = syntaxTree(state).resolveInner(pos, -1);
  if (/Comment/.test(node.name) || /Comment/.test(node.parent?.name ?? "")) return null;
  const optional = /\boptionalUses\s*:\s*\[\s*["']([\w.]*)$/u.exec(prefix);
  if (optional)
    return { from: pos - (optional[1]?.length ?? 0), options: names(optionalSteps, "constant"), validFor: /^[\w.]*$/u };
  const view = /\bviewUses\s*:\s*\[[^\]]*["']([\w.]*)$/u.exec(prefix);
  if (view) {
    const caps = authorCapabilities.filter((cap) => !optionalSteps.some((step) => step === cap));
    return { from: pos - (view[1]?.length ?? 0), options: names(caps, "constant"), validFor: /^[\w.]*$/u };
  }
  const cap = /(?:\buses\s*:\s*\[|,)\s*["']([\w.]*)$/u.exec(prefix);
  if (cap && (explicit || /\buses\s*:\s*\[[^\]]*$/u.test(prefix))) {
    let container = node.parent;
    while (container && container.name !== "CallExpression") container = container.parent;
    const callee = container?.firstChild;
    const inAction = callee
      ? state.sliceDoc(callee.from, callee.to) === "defineAction"
      : /\bdefineAction\s*\(\s*\{/.test(prefix);
    const caps = inAction
      ? authorCapabilities.filter((name) => name !== "git.stage" && name !== "git.push")
      : authorCapabilities;
    return { from: pos - (cap[1]?.length ?? 0), options: names(caps, "constant"), validFor: /^[\w.]*$/u };
  }
  if (/String|Template/.test(node.name) || /String|Template/.test(node.parent?.name ?? "")) return null;
  const member = /(?:^|[^\w$.])((?:ctx|schema)(?:\.[\w$]+)*)\.([\w$]*)$/u.exec(prefix);
  if (member) {
    const options = scopes.get(member[1] ?? "");
    return options ? { from: pos - (member[2]?.length ?? 0), options, validFor: /^[\w$]*$/u } : null;
  }
  const word = context.matchBefore(/[\w$]*$/u);
  if (!word || prefix.endsWith(`.${word.text}`)) return null;
  const jsx = prefix.endsWith(`<${word.text}`);
  const identifier = (item: typeof node | null) => {
    const name = item?.getChild("JSXIdentifier") ?? item?.getChild("JSXBuiltin");
    return name && state.sliceDoc(name.from, name.to);
  };
  if (jsx) {
    let inSection = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (
        parent.name === "CallExpression" &&
        parent.firstChild &&
        state.sliceDoc(parent.firstChild.from, parent.firstChild.to) === "definePage"
      )
        return { from: word.from, options: names(pageViews, "class"), validFor: /^[\w$]*$/u };
      const tag = parent.name === "JSXElement" ? parent.getChild("JSXOpenTag") : null;
      if (tag && tag.to <= word.from) {
        const name = identifier(tag);
        if (name === "svg") {
          return { from: word.from, options: names(["line", "rect", "circle"], "class"), validFor: /^[\w$]*$/u };
        }
        if (name === "WebView") {
          return {
            from: word.from,
            options: names(inSection ? pageLeaves : ["Panel"], "class"),
            validFor: /^[\w$]*$/u,
          };
        }
        if (name === "Panel") inSection = true;
      }
      if (
        parent.name === "JSXAttribute" &&
        identifier(parent) === "renderDetail" &&
        identifier(parent.parent) === "WebView"
      ) {
        return { from: word.from, options: names(pageLeaves, "class"), validFor: /^[\w$]*$/u };
      }
    }
  } else {
    const attr = node.name === "JSXIdentifier" && node.parent?.name === "JSXAttribute" ? node.parent : null;
    const tag = attr?.parent ?? node;
    const name = (tag.name === "JSXSelfClosingTag" || tag.name === "JSXOpenTag") && identifier(tag);
    const props = name && drawingProps.get(name);
    const suggested = name === "WebView" ? pageProps : props ? names(props, "property") : null;
    if (suggested) {
      if (!explicit && !word.text) return null;
      const used = new Set(
        tag
          .getChildren("JSXAttribute")
          .filter((item) => item.from !== attr?.from)
          .map(identifier),
      );
      return {
        from: attr?.from ?? word.from,
        options: suggested.filter(
          (item) =>
            !used.has(item.label) &&
            !(item.label === "program" && used.has("layout")) &&
            !(item.label === "layout" && used.has("program")),
        ),
        validFor: /^[\w$-]*$/u,
      };
    }
  }
  if (
    !explicit &&
    !jsx &&
    (!word.text || word.text.length < 2 || !globals.some((item) => item.label.startsWith(word.text)))
  )
    return null;
  return { from: word.from, options: jsx ? names(views, "class") : globals, validFor: /^[\w$]*$/u };
}
