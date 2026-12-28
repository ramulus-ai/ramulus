import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { authorCapabilities, authorMethods, sdkDeclarations } from "@ramulus/core/plugin-author";
import { describe, expect, it } from "vitest";
import { loadLanguageForPath } from "../workbench/preview/source-highlight.ts";
import { authorCompletion } from "./author-completion.ts";

async function suggest(doc: string, explicit = false) {
  const lang = await loadLanguageForPath("plugin.tsx");
  const state = EditorState.create({ doc, extensions: lang ? [lang] : [] });
  const result = authorCompletion(new CompletionContext(state, doc.length, explicit));
  return result ? { prefix: doc.slice(result.from), labels: result.options.map((x) => x.label) } : null;
}

describe("local plugin author suggestions", () => {
  it("offers the exact virtual method vocabulary and only replaces the suffix", async () => {
    for (const [scope, table] of Object.entries(authorMethods)) {
      const result = await suggest(`await ${scope}.`);
      for (const [name, signature] of Object.entries(table)) {
        expect(sdkDeclarations).toContain(name + signature);
        expect(result?.labels).toContain(name);
      }
    }
    expect((await suggest("await ctx.workspace.ch"))?.prefix).toBe("ch");
    expect((await suggest("const v = <Pan"))?.labels).toContain("Panel");
  });
  it("only suggests grant names in the uses list and never turns suggestions into grants", async () => {
    const result = await suggest('export const meta={uses:["state.read", "work');
    expect(result).toEqual({ prefix: "work", labels: [...authorCapabilities] });
    expect(result?.labels).not.toContain("network.request");
    expect(await suggest('defineAction({optionalUses:["mo')).toEqual({
      prefix: "mo",
      labels: ["task.run", "git.pr.draft", "model.request", "agent.delegate"],
    });
    const view = await suggest('export const meta={viewUses:["workspace.changes.read","sta');
    expect(view?.prefix).toBe("sta");
    expect(view?.labels).toContain("state.read");
    for (const step of ["task.run", "git.pr.draft", "model.request", "agent.delegate"])
      expect(view?.labels).not.toContain(step);
    expect(await suggest('const title="ctx.workspace.')).toBeNull();
    expect(await suggest("// ctx.state.")).toBeNull();
    expect(await suggest("other.ctx.workspace.", true)).toBeNull();
    expect(await suggest("ctx.nonexistent.", true)).toBeNull();
  });
});
