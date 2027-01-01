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
      labels: ["task.run", "git.pr.draft", "git.push", "git.stage", "model.request", "agent.delegate"],
    });
    expect((await suggest('defineAction({uses:["git'))?.labels).not.toContain("git.stage");
    expect((await suggest('defineAction({uses:["git'))?.labels).not.toContain("git.push");
    const action = await suggest('export const push = defineAction({\n  id: "push",\n  uses: ["git');
    expect(action?.labels).toContain("workspace.changes.read");
    expect(action?.labels).not.toContain("git.push");
    expect(action?.labels).not.toContain("git.stage");
    const view = await suggest('export const meta={viewUses:["workspace.changes.read","sta');
    expect(view?.prefix).toBe("sta");
    expect(view?.labels).toContain("state.read");
    for (const step of ["task.run", "git.pr.draft", "git.push", "git.stage", "model.request", "agent.delegate"])
      expect(view?.labels).not.toContain(step);
    expect(await suggest('const title="ctx.workspace.')).toBeNull();
    expect(await suggest("// ctx.state.")).toBeNull();
    expect(await suggest("other.ctx.workspace.", true)).toBeNull();
    expect(await suggest("ctx.nonexistent.", true)).toBeNull();
  });
  it("offers sections and then only read-only content in a TSX document", async () => {
    const start = 'const report = <Panel title="Report"><WebView title="Review">';
    expect((await suggest(`${start}<Pa`))?.labels).toEqual(["Panel"]);
    expect((await suggest(`${start}{items.map(x=><Panel title={x}><Te`))?.labels).toEqual([
      "Text",
      "Badge",
      "Notice",
      "Meter",
      "svg",
    ]);
    expect((await suggest('const v = <Panel title="Main"><Bu'))?.labels).toContain("Button");
  });
  it("limits drawing completions to geometry and the remaining typed attributes", async () => {
    const chart = 'const v = <Panel title="Main"><svg width={240} height={60} aria-label="Trend">';
    expect((await suggest(`${chart}{items.map(p => <`))?.labels).toEqual(["line", "rect", "circle"]);
    expect((await suggest(`${chart}<circle cx={1} c`))?.labels).toEqual(["cy", "r", "fill"]);
    expect((await suggest("const v = <svg a"))?.labels).toContain("aria-label");
    expect((await suggest("const v = <svg aria-l"))?.prefix).toBe("aria-l");
    expect((await suggest("const v = <WebView l"))?.labels).toContain("layout");
  });
  it("suggests the page entry on a table and limits its render callback to local controls", async () => {
    expect((await suggest("const v = <WebView rows={rows} pro"))?.labels).toContain("program");
    expect((await suggest('const v = <WebView layout="grid" pro'))?.labels).not.toContain("program");
    const tags = (await suggest('export default definePage(() => () => <Panel title="Sample"><Bu'))?.labels;
    expect(tags).toContain("Button");
    expect(tags).not.toContain("Input");
    expect(tags).not.toContain("WebView");
  });
  it("completes WebView props and only inert JSX inside its detail callback", async () => {
    const page = 'const page = <WebView title="Summary" rows={data}\n  ';
    const props = await suggest(`${page}rend`);
    expect(props?.prefix).toBe("rend");
    expect(props?.labels).toContain("renderDetail");
    expect(props?.labels).not.toContain("title");
    expect(props?.labels).not.toContain("rows");
    expect((await suggest(page, true))?.labels).toContain("chartColumn");
    expect((await suggest(`${page}renderDetail={(row, index) => <>\n    <`))?.labels).toEqual([
      "Text",
      "Badge",
      "Notice",
      "Meter",
      "svg",
    ]);
    expect((await suggest(`${page}renderDetail={row => <Me`))?.labels).not.toContain("Button");
    expect((await suggest("const p = <Panel rend", true))?.labels).not.toContain("renderDetail");
    expect((await suggest("const p = <Other renderDetail={row => <"))?.labels).toContain("Button");
  });
});
