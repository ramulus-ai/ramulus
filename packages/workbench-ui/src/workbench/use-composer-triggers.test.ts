// @vitest-environment happy-dom
import type { FileEntry } from "@ramulus/core";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { completionIndex, type UseComposerTriggersInput, useComposerTriggers } from "./use-composer-triggers.ts";

describe("composer file candidates", () => {
  it("normalizes a scoped file snapshot once for eight editors and follows replacement and removal", () => {
    const file: FileEntry = { name: "Main.ts", path: "Src/Main.ts", kind: "file", size: 5 };
    const list = [file];
    const map = vi.spyOn(list, "map");
    const indexes = Array.from({ length: 8 }, () => completionIndex(list));
    expect(map).toHaveBeenCalledTimes(1);
    for (const value of indexes) expect(value).toBe(indexes[0]);
    expect(indexes[0]).toEqual([{ f: file, nameLower: "main.ts", pathLower: "src/main.ts" }]);
    expect(completionIndex([{ ...file }])).not.toBe(indexes[0]);
    expect(completionIndex([{ ...file, path: "Other/Main.ts" }])[0]?.pathLower).toBe("other/main.ts");
    expect(completionIndex([])).toEqual([]);
  });
});

it("ranks 20k files once during navigation and resolves only current, matching files after displacement", () => {
  const files = Array.from({ length: 20_000 }, (_, i): FileEntry => {
    const name = `pick-${10000 + i}.ts`;
    return { path: name, name, kind: "file", size: 1 };
  });
  const path = files.at(-1)!.path;
  const openFilePaths = new Set<string>();
  const input: UseComposerTriggersInput = {
    trigger: { kind: "@", from: 1, to: 6, query: "pick", atStart: true },
    t: (key) => key,
    workspaceId: "w",
    files,
    openFilePaths,
    gitChangedFiles: [],
    allAgents: [],
    allExecutors: [],
    allWorkspaces: [],
    currentWsObj: undefined,
    slashCommands: [],
    exec: undefined,
    running: false,
    hasConversation: true,
    linkedControl: { perm: "ask", permLabel: "Ask" },
  };
  const { result, rerender, unmount } = renderHook(useComposerTriggers, { initialProps: input });
  try {
    expect(result.current.flat).toHaveLength(12);
    const checkOpen = vi.spyOn(openFilePaths, "has");
    for (const row of result.current.flat) rerender({ ...input, selectedKey: row.key });
    expect(checkOpen).not.toHaveBeenCalled();
    checkOpen.mockRestore();

    const selectedKey = `f:${path}`;
    const chosen = () => result.current.flat.find((item) => item.key === selectedKey);
    const selected = { ...input, selectedKey };
    const changed: UseComposerTriggersInput = {
      ...selected,
      gitChangedFiles: [{ path, area: "unstaged", status: "D", additions: 0, deletions: 1 }],
    };
    rerender(changed);
    expect(chosen()).toMatchObject({ group: "attention", badge: "D", gitStatus: "D" });
    rerender({ ...changed, openFilePaths: new Set(files.map((file) => file.path)) });
    expect(result.current.flat).toHaveLength(6);
    expect(chosen()).toMatchObject({ group: "attention", badge: "composer.trigger.badge.open", gitStatus: "D" });
    rerender(selected);
    expect(result.current.flat).toHaveLength(12);
    expect(chosen()?.group).toBe("files");
    expect(chosen()?.badge).toBeUndefined();
    expect(chosen()?.gitStatus).toBeUndefined();

    rerender({ ...selected, trigger: { ...input.trigger!, query: "pick-10" } });
    expect(chosen()).toBeUndefined();
    rerender({ ...selected, files: files.slice(0, 20) });
    expect(chosen()).toBeUndefined();
    rerender({ ...selected, files: null, additionalFiles: [files.at(-1)!] });
    expect(result.current.flat).toEqual([]);
  } finally {
    unmount();
  }
});
