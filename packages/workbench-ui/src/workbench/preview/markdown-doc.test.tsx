// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore } from "../../state/ui-store.ts";
import { openWorkspaceFile, openWorkspaceFileLink } from "../model/file-navigation.ts";
import {
  getFileSession,
  hydrateFileSession,
  resetFileSessionsForTest,
  setFileDraft,
  takePreloadLine,
} from "../model/file-sessions.ts";
import DocumentPreview from "./DocumentPreview.tsx";
import { parseMarkdownDocument, toggleMarkdownTask } from "./markdown-doc.ts";

afterEach(() => {
  cleanup();
  resetFileSessionsForTest();
});

describe("Markdown task source positions", () => {
  it.each(["\n", "\r\n", "\r"])("edits exactly the rendered marker with %j line endings", (eol) => {
    // The caret marks each editable character, including repeated labels next to identical code examples.
    const annotated = [
      "---",
      'title: "[ ]"',
      "- [ ] First",
      "---",
      "# 文本🖇️ [label](url)",
      "",
      "> - [^ ] First",
      ">   - [^X] Nested",
      ">     ~~~~md",
      ">     - [ ] First",
      ">     ~~~",
      ">     - [ ] Nested",
      ">     ~~~~",
      ">   - [^ ] Nested",
      "",
      "    - [ ] First",
      "",
      "1) [^x] Ordered",
      "   > - [^ ] Nested",
      "",
      "2) [^ ]   Ordered",
      "",
      "- > -\t[^ ]\tDeep",
      "- - [^ ] Second",
      "",
      "$$",
      "- [ ] math",
      "$$",
      "",
      "- [^ ] Second",
    ].join(eol);
    const src = annotated.replaceAll("^", "");
    const offsets = [...annotated.matchAll(/\^/g)].map((match, index) => match.index - index);
    const doc = parseMarkdownDocument(src);
    expect(doc.taskOffsets).toEqual(offsets);
    expect([...doc.html.matchAll(/data-task-index="(\d+)"/g)].map((m) => Number(m[1]))).toEqual(
      offsets.map((_, index) => index),
    );
    for (const [index, offset] of offsets.entries()) {
      const expected = src.slice(0, offset) + (src[offset] === " " ? "x" : " ") + src.slice(offset + 1);
      expect(toggleMarkdownTask(src, index)).toBe(expected);
    }
    expect(toggleMarkdownTask(src, offsets.length)).toBe(src);
    expect(toggleMarkdownTask(src, -1)).toBe(src);
  });

  it("preserves mixed line endings and skips HTML, reference definitions, inline code and indented code", () => {
    const start =
      "[x]: /target\r\n\r\n<div>\n- [ ] Same\n</div>\r\n\n" + "Inline `- [ ] Same` [x]\r\n\r\n\t- [ ] Same\n\r\n";
    const src = `${start}> - [ ] Same\r\n\r\n- [ ] Same\n`;
    const first = toggleMarkdownTask(src, 0);
    expect(first).toBe(`${start}> - [x] Same\r\n\r\n- [ ] Same\n`);
    expect(toggleMarkdownTask(first, 1)).toBe(`${start}> - [x] Same\r\n\r\n- [x] Same\n`);
    expect(toggleMarkdownTask(first, 0)).toBe(src);
  });

  it("keeps a raw HTML checkbox from claiming another task's index", () => {
    const source = '<input type="checkbox" data-task-index="0">\n\n- [ ] Real';
    expect(parseMarkdownDocument(source).html.match(/data-task-index=/g)).toHaveLength(1);
    expect(toggleMarkdownTask(source, 0)).toBe(source.replace("[ ] Real", "[x] Real"));
  });
});

const ws = "w-doc";
const path = "docs/readme.md";

function renderDocument(source: string, onToggleTask?: (index: number) => void) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client);
  const openTab = vi.fn();
  const i18n = createI18n("en");
  const api = { host: store, ui: createUiStore(null), openTab, t: i18n.t, overlays: {} } as unknown as ShellApi;
  const view = (text: string) => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <ShellContext.Provider value={api}>
          <DocumentPreview
            html={parseMarkdownDocument(text).html}
            rawSource={text}
            ws={ws}
            path={path}
            paneId="p2"
            onToggleTask={onToggleTask}
          />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const result = render(view(source));
  return {
    openTab,
    refresh: (text: string) => result.rerender(view(text)),
    dispose() {
      result.unmount();
      store.stop();
      client.dispose();
    },
  };
}

describe("Markdown document interactions", () => {
  it("rejects a stale split preview click and edits the intended checkbox after the preview catches up", () => {
    const src = "> - [ ] First\r\n\r\n- [ ] Second";
    hydrateFileSession(ws, { path, text: src, version: "v1", size: src.length, truncated: false });
    const toggle = vi.fn((index: number) => {
      const current = getFileSession(ws, path)!.draftText;
      setFileDraft(ws, path, toggleMarkdownTask(current, index), { syncEditor: true });
    });
    const doc = renderDocument(src, toggle);
    try {
      const first = screen.getAllByRole("checkbox")[0] as HTMLInputElement;
      const newer = `- [ ] Added\r\n\r\n${src}`;
      setFileDraft(ws, path, newer);
      fireEvent.click(first);
      expect(toggle).not.toHaveBeenCalled();
      expect(first.checked).toBe(false);
      expect(getFileSession(ws, path)?.draftText).toBe(newer);

      doc.refresh(newer);
      fireEvent.click(screen.getAllByRole("checkbox")[1]!);
      expect(toggle).toHaveBeenCalledWith(1);
      expect(getFileSession(ws, path)?.draftText).toBe(newer.replace("[ ] First", "[x] First"));
    } finally {
      doc.dispose();
    }
  });

  it("opens the exact decoded filename with a separate jump from a sanitized Markdown link", () => {
    const doc = renderDocument(
      "[Hash](notes.md%23old.md) [Query](notes%3Fv.md#L12C4-L15) [Percent](notes%2520x.md#old%20name)",
    );
    try {
      fireEvent.click(screen.getByRole("link", { name: "Hash" }));
      expect(doc.openTab).toHaveBeenLastCalledWith("file:w-doc:docs/notes.md#old.md", {
        dest: "workbench",
        beside: { paneId: "p2" },
      });
      expect(takePreloadLine(ws, "docs/notes.md")).toBeNull();
      expect(takePreloadLine(ws, "docs/notes.md#old.md")).toBeNull();

      fireEvent.click(screen.getByRole("link", { name: "Query" }));
      expect(doc.openTab.mock.lastCall?.[0]).toBe("file:w-doc:docs/notes?v.md");
      expect(takePreloadLine(ws, "docs/notes?v.md")).toMatchObject({ line: 12, col: 4, endLine: 15 });

      fireEvent.click(screen.getByRole("link", { name: "Percent" }));
      expect(doc.openTab.mock.lastCall?.[0]).toBe("file:w-doc:docs/notes%20x.md");
      expect(takePreloadLine(ws, "docs/notes%20x.md")).toMatchObject({ anchor: "old name" });
    } finally {
      doc.dispose();
    }
  });

  it("keeps Host and sibling-worktree filenames literal while accepting loose locations on direct opens", async () => {
    const workspaces = [
      { id: ws, path: "/home/dev/main", hostId: "h" },
      { id: "w-other", path: "/home/dev/other", hostId: "h" },
    ];
    const workspaceLocate = vi.fn(async () => ({
      matchedWorkspace: { id: "w-located" },
      relativePath: "name%20#L7.md",
    }));
    const openTab = vi.fn();
    const api = {
      host: { getState: () => ({ workspaces }), client: { workspaceLocate } },
      ui: createUiStore(null),
      openTab,
    } as unknown as ShellApi;
    openWorkspaceFileLink(api, {
      activeWorkspaceId: ws,
      href: "../other/notes%23L9%3A44?line=3&col=2",
    });
    expect(openTab.mock.lastCall?.[0]).toBe("file:w-other:notes#L9:44");
    expect(takePreloadLine("w-other", "notes#L9:44")).toMatchObject({ line: 3, col: 2 });

    openWorkspaceFileLink(api, { activeWorkspaceId: ws, href: "file:///tmp/name%2520%23L7.md#L8" });
    await Promise.resolve();
    expect(workspaceLocate).toHaveBeenCalledWith("/tmp/name%20#L7.md", { workspaceId: ws });
    expect(openTab.mock.lastCall?.[0]).toBe("file:w-located:name%20#L7.md");
    expect(takePreloadLine("w-located", "name%20#L7.md")).toMatchObject({ line: 8 });

    openWorkspaceFile(api, { workspaceId: ws, path: "./dir/a%20b.ts:9:4-15", split: "right" });
    expect(openTab).toHaveBeenLastCalledWith("file:w-doc:dir/a b.ts", { dest: "workbench", split: "right" });
    expect(takePreloadLine(ws, "dir/a b.ts")).toMatchObject({ line: 9, col: 4, endLine: 15 });
  });
});
