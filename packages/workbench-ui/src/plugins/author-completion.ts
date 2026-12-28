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
  "Text",
  "Badge",
  "Notice",
  "Diff",
  "Table",
  "Progress",
];
const names = (items: readonly string[], type = "variable"): Completion[] => items.map((label) => ({ label, type }));
const globals = [...names(["ctx", "schema"]), ...names(["defineAction"], "function"), ...names(views, "class")];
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
    return { from: pos - (cap[1]?.length ?? 0), options: names(authorCapabilities, "constant"), validFor: /^[\w.]*$/u };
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
  if (
    !explicit &&
    !jsx &&
    (!word.text || word.text.length < 2 || !globals.some((item) => item.label.startsWith(word.text)))
  )
    return null;
  return { from: word.from, options: jsx ? names(views, "class") : globals, validFor: /^[\w$]*$/u };
}
