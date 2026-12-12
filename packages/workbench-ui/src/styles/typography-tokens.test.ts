// Static typography system guard: enforces zero undefined font/type CSS variables,
// strict 4-tier canonical font-weights (no mid-weight CJK drift), semantic token usage
// across all stylesheets, proportional prose headings, and zero-FOUC boot script coverage.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateWorkbenchBootScript } from "../theme-chrome.ts";

const SRC_ROOT = resolve(import.meta.dirname, "..");

function collectCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

describe("Typography system static invariants", () => {
  const cssFiles = collectCssFiles(SRC_ROOT);

  it("has zero undefined font/typography CSS custom property references", () => {
    const defined = new Set<string>();
    const refs: { name: string; loc: string }[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const lines = stripCssComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
          if (m[1]) defined.add(m[1]);
        }
        for (const m of line.matchAll(/var\((--[a-zA-Z0-9_-]+)\)/g)) {
          const name = m[1];
          if (name && /font|mono|sans|serif|text|prose|leading|weight|reading-width|editor-line/.test(name)) {
            refs.push({ name, loc: `${rel}:${idx + 1}` });
          }
        }
      });
    }
    const missing = refs.filter((r) => !defined.has(r.name));
    expect(missing).toEqual([]);
  });

  it("restricts CSS font-weight values to canonical weights (preventing SF Pro / PingFang CJK weight drift)", () => {
    const allowed = new Set(["300", "400", "500", "600", "700", "800", "900"]);
    const bad: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const lines = stripCssComments(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, idx) => {
        const m = /font-weight\s*:\s*(\d+)\b/.exec(line);
        if (m?.[1] && !allowed.has(m[1])) {
          bad.push(`${rel}:${idx + 1} (${m[1]})`);
        }
      });
    }
    expect(bad).toEqual([]);
  });

  it("prevents new hardcoded px font-size declarations outside intentional miniature previews and root tokens", () => {
    const leaks: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const lines = stripCssComments(readFileSync(file, "utf8")).split("\n");
      let inMiniPreview = false;
      lines.forEach((line, idx) => {
        if (/\.ob-rpv-/.test(line)) inMiniPreview = true;
        if (inMiniPreview && line.trim() === "}") {
          inMiniPreview = false;
          return;
        }
        if (/^\s*--[a-z0-9-]+\s*:/i.test(line)) return;
        if (inMiniPreview || line.includes("--ob-pz") || line.includes("--text-scale") || line.includes("max(16px")) {
          return;
        }
        if (/font-size\s*:\s*\d+(?:\.\d+)?px\s*;/.test(line)) {
          leaks.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(leaks).toEqual([]);
  });

  it("keeps prose headings proportional, DiffView wired to --text-editor, and mobile.css free of --text-body override", () => {
    const threadCss = readFileSync(resolve(SRC_ROOT, "styles/thread.css"), "utf8");
    expect(threadCss).toContain(".prose-a h1 {\n  font-size: 1.45em;");
    expect(threadCss).toContain(".prose-a h2 {\n  font-size: 1.24em;");
    expect(threadCss).toContain(".prose-a h3 {\n  font-size: 1.1em;");

    const changesCss = readFileSync(resolve(SRC_ROOT, "workbench/changes.css"), "utf8");
    expect(changesCss).toContain("var(--text-editor)");

    const mobileCss = readFileSync(resolve(SRC_ROOT, "styles/mobile.css"), "utf8");
    expect(mobileCss).not.toMatch(/--text-body\s*:\s*calc\(15px/);
  });

  it("hydrates complete typography tokens in the zero-FOUC boot script", () => {
    const script = generateWorkbenchBootScript();
    for (const token of [
      "--font-sans",
      "--font-ui",
      "--font-prose",
      "--font-mono",
      "--prose-size",
      "--prose-leading",
      "--mono-size",
      "--editor-font-size",
      "--editor-line-height",
      "--reading-width",
      "data-code-ligatures",
      "data-font-smoothing",
    ]) {
      const normalized = token.startsWith("data-")
        ? token.replace(/^data-/, "").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        : token;
      expect(script, `boot script should hydrate ${token}`).toContain(normalized);
    }
  });
});
