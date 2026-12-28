// @vitest-environment happy-dom
import { createHostStore, type HostClient, type WorkspaceFileIndex } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { Composer } from "./Composer.tsx";
import { workbenchDest } from "./index.tsx";

afterEach(cleanup);

const i18n = createI18n("en");
const first = { files: [], scannedAt: 1, truncated: true, nextCursor: "more" };

async function renderComposer(
  tree: NonNullable<HostClient["workspaceTree"]>,
  configure?: (client: HostClient) => void,
) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  client.workspaceTree = tree;
  configure?.(client);
  const host = createHostStore(client);
  const ui = createUiStore(null);
  function Draft({ workspaceId, target }: { workspaceId: string; target: string }) {
    useEffect(() => {
      host.start();
      return () => {
        host.stop();
        client.dispose();
      };
    }, []);
    const api = createShellApi({
      host,
      ui,
      overlays: useOverlays(),
      platform: webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (key, values) => translate(i18n, key, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <Composer
          target={target}
          workspaceId={workspaceId}
          fixedExecutor="codex"
          running={false}
          blocked={null}
          prepareSend={() => {
            throw new Error("File completion must not submit the draft");
          }}
        />
      </ShellContext.Provider>
    );
  }
  const view = (workspaceId: string, target = "agent:a-1") => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Draft workspaceId={workspaceId} target={target} />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const { rerender, container } = render(view("w-renderer"));
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const input = screen.getByRole("textbox", { name: translate(i18n, "composer.input") });
  return {
    input,
    host,
    ui,
    setText: (detail: string) => fireEvent(input, new CustomEvent("ramulus:set-value", { detail })),
    switchWorkspace: (workspaceId: string, target?: string) => rerender(view(workspaceId, target)),
    fileNames: () =>
      Array.from(
        container.querySelectorAll(".tp-item .is-file"),
        (icon) => icon.parentElement?.querySelector(".tp-name")?.textContent,
      ),
    more: () => screen.findByRole("button", { name: "Show more" }),
  };
}

it("retires same-grant file generations while @ is closed without clearing the mounted draft", async () => {
  const { host, input, ui, fileNames, setText, switchWorkspace } = await renderComposer(async () => ({
    ...first,
    files: ["scope-old.ts"],
  }));
  let generation = "one";
  vi.spyOn(host, "scopeForResource").mockImplementation(() => ({
    hostId: "h",
    dataEpoch: "e",
    grantId: "g",
    generation,
  }));
  const connection = vi.spyOn(host, "connectionForWorkspace").mockReturnValue("live");
  setText("draft @scope");
  await waitFor(() => expect(fileNames()).toEqual(["scope-old.ts"]));
  const old = host.peekWorkspaceFiles!("w-renderer")!;
  fireEvent.click(input.closest(".composer")!.querySelector("[data-composer-mention]")!);
  expect(screen.queryByRole("listbox")).toBeNull();

  let finish!: (value: WorkspaceFileIndex) => void;
  const pending = new Promise<WorkspaceFileIndex>((resolve) => {
    finish = resolve;
  });
  const read = vi.spyOn(host, "workspaceFiles").mockReturnValue(pending);
  generation = "two";
  connection.mockReturnValue("reconnecting");
  switchWorkspace("w-renderer");
  expect(ui.getState().drafts["agent:a-1"]).toBe("draft @scope");
  setText("draft @scope-");
  expect(fileNames()).toEqual([]);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  connection.mockReturnValue("live");
  switchWorkspace("w-renderer");
  expect(read).toHaveBeenCalledOnce();
  expect(fileNames()).toEqual([]);
  generation = "three";
  read.mockResolvedValue({
    files: [{ path: "scope-new.ts", name: "scope-new.ts", kind: "file", size: 1 }],
    limited: false,
  });
  switchWorkspace("w-renderer");
  await waitFor(() => expect(fileNames()).toEqual(["scope-new.ts"]));
  await act(async () => finish(old));
  expect(fileNames()).toEqual(["scope-new.ts"]);
  expect(input.isConnected).toBe(true);
  expect(ui.getState().drafts["agent:a-1"]).toBe("draft @scope-");
});

it("continues an empty @ index on demand and inserts a single file token from a sparse later page", async () => {
  const reads: Array<string | undefined> = [];
  const { input, setText, more, fileNames, ui } = await renderComposer(async (_ws, _signal, cursor) => {
    reads.push(cursor);
    if (!cursor) return first;
    if (cursor === "more") return { ...first, nextCursor: "last" };
    return { files: ["tail.ts", "tail.ts", "unrelated.md"], truncated: false, scannedAt: 1 };
  });
  setText("@");
  await screen.findByText(translate(i18n, "right.searchLimited"));
  setText("@tail");
  const button = await more();
  expect(reads).toEqual([undefined]);
  expect(screen.queryByText("No matches")).toBeNull();
  fireEvent.click(button);
  await waitFor(() => expect(fileNames()).toEqual(["tail.ts"]));
  expect(reads).toEqual([undefined, "more", "last"]);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  fireEvent.click(screen.getByRole("listbox").querySelector(".tp-item .is-file")!);
  expect(input.querySelector('[data-token-kind="file"]')?.getAttribute("data-token-ref")).toBe("tail.ts");
  expect(ui.getState().drafts["agent:a-1"]?.trim()).toBe("@tail.ts");
  expect(ui.getState().draftTokens["agent:a-1"]).toEqual([expect.objectContaining({ kind: "file", ref: "tail.ts" })]);
});

it.each([
  ["ArrowDown", "Enter"],
  ["hover", "Tab"],
])("preserves %s selection through a page reorder and accepts it with %s", async (move, accept) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const names = ["t-a-i-l-1.ts", "t-a-i-l-2.ts"];
  const { input, setText, more, fileNames, ui } = await renderComposer(async (_ws, _signal, cursor) => {
    if (!cursor) return { ...first, files: names };
    await pending;
    return { files: ["tail.ts"], truncated: false, scannedAt: 1 };
  });
  setText("@tail");
  fireEvent.click(await more());
  expect(fileNames()).toEqual(names);
  if (move === "hover") fireEvent.mouseMove(screen.getAllByRole("option")[1]!);
  else fireEvent.keyDown(input, { key: move });
  const selected = screen.getByRole("option", { selected: true });
  expect(selected.querySelector(".tp-name")?.textContent).toBe("t-a-i-l-2.ts");

  await act(async () => release());
  await waitFor(() => expect(fileNames()).toEqual(["tail.ts", ...names]));
  expect(screen.getByRole("option", { selected: true })).toBe(selected);
  fireEvent.keyDown(input, { key: accept });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(input.querySelector(".composer-trigger-active")).toBeNull();
  expect(input.querySelector('[data-token-kind="file"]')?.getAttribute("data-token-ref")).toBe("t-a-i-l-2.ts");
  expect(ui.getState().drafts["agent:a-1"]?.trim()).toBe("@t-a-i-l-2.ts");
  expect(ui.getState().draftTokens["agent:a-1"]).toEqual([
    expect.objectContaining({ kind: "file", ref: "t-a-i-l-2.ts" }),
  ]);
});

it("keeps a chosen path reachable when a continuation fills the visible file limit", async () => {
  const better = Array.from({ length: 20 }, (_, i) => `tail-${i}.ts`);
  const { input, setText, more, fileNames, ui } = await renderComposer(async (_ws, _signal, cursor) =>
    cursor ? { files: better, truncated: false, scannedAt: 1 } : { ...first, files: ["a/t-a-i-l.ts", "b/t-a-i-l.ts"] },
  );
  setText("@tail");
  const button = await more();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.click(button);
  await waitFor(() => expect(fileNames()[0]).toBe("tail-0.ts"));
  expect(screen.getByRole("option", { selected: true }).querySelector(".tp-sub")?.textContent).toBe("b");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ui.getState().drafts["agent:a-1"]?.trim()).toBe("@b/t-a-i-l.ts");
});

it.each([7, 8])("keeps Agent %i selected when the first matching file reduces the Agent limit", async (number) => {
  const { input, setText, more, fileNames, ui } = await renderComposer(
    async (_ws, _signal, cursor) => (cursor ? { files: ["zqworker.ts"], truncated: false, scannedAt: 1 } : first),
    (client) => {
      const snapshot = client.snapshot.bind(client);
      client.snapshot = async (...args) => {
        const snap = await snapshot(...args);
        const agents = Array.from({ length: 8 }, (_, i) => ({
          ...snap.agents[0]!,
          id: `worker-${i + 1}`,
          title: `zqworker ${i + 1}`,
          workspaceId: "w-renderer",
          archived: false,
          updatedAt: 100 - i,
        }));
        return { ...snap, agents: [...snap.agents, ...agents] };
      };
    },
  );
  setText("@zqworker");
  const button = await more();
  expect(screen.getAllByRole("option")).toHaveLength(8);
  for (let i = 1; i < number; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
  const chosen = screen.getByRole("option", { selected: true });
  expect(chosen.querySelector(".tp-name")?.textContent).toBe(`zqworker ${number}`);
  fireEvent.click(button);
  await waitFor(() => expect(fileNames()).toEqual(["zqworker.ts"]));
  expect(screen.getAllByRole("option")).toHaveLength(7);
  expect(screen.getByRole("option", { selected: true })).toBe(chosen);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ui.getState().draftTokens["agent:a-1"]).toEqual([
    expect.objectContaining({ kind: "agent", ref: `worker-${number}` }),
  ]);
});

it.each([false, true])("keeps a displaced file through delayed Git results (changed %s)", async (changed) => {
  const files = Array.from({ length: 12 }, (_, i) => `zqfile-${10 + i}.ts`);
  const path = files[11]!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { input, setText, fileNames, ui } = await renderComposer(
    async () => ({ files, scannedAt: 1, truncated: false }),
    (client) => {
      client.workspaceChanges = async () => {
        await pending;
        return {
          branch: "main",
          files: (changed ? [...files.slice(0, 6), path] : files.slice(0, 1)).map((path) => ({
            path,
            area: "unstaged" as const,
            status: "M" as const,
            additions: 1,
            deletions: 0,
          })),
        };
      };
    },
  );
  setText("@zqfile");
  await waitFor(() => expect(fileNames()).toEqual(files));
  fireEvent.keyDown(input, { key: "ArrowUp" });
  const selected = () => screen.getByRole("option", { selected: true });
  expect(selected().querySelector(".tp-name")?.textContent).toBe(path);
  await act(async () => release());
  await waitFor(() => expect(fileNames()).toHaveLength(changed ? 11 : 9));
  expect(selected().querySelector(".tp-name")?.textContent).toBe(path);
  expect(selected().querySelector(".tp-badge")?.textContent).toBe(changed ? "M" : undefined);
  fireEvent.keyDown(input, { key: "Enter" });
  const token = input.querySelector('[data-token-kind="file"]');
  expect(token?.getAttribute("data-token-ref")).toBe(path);
  expect(token?.getAttribute("data-git-status")).toBe(changed ? "M" : null);
  expect(ui.getState().draftTokens["agent:a-1"]?.[0]?.ref).toBe(path);
});

it("resets selection across queries, workspaces, grant generations and draft targets", async () => {
  const { host, input, setText, switchWorkspace } = await renderComposer(async () => ({
    files: ["tail-1.ts", "tail-2.ts"],
    truncated: false,
    scannedAt: 1,
  }));
  let generation = "one";
  vi.spyOn(host, "scopeForResource").mockImplementation(() => ({
    hostId: "h",
    dataEpoch: "e",
    grantId: "g",
    generation,
  }));
  const selected = () => screen.getByRole("option", { selected: true }).querySelector(".tp-name")?.textContent;
  const selectSecond = async () => {
    await waitFor(() => expect(selected()).toBe("tail-1.ts"));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selected()).toBe("tail-2.ts");
  };
  setText("@tail");
  await selectSecond();
  setText("@tail-");
  await selectSecond();
  switchWorkspace("w-main");
  await selectSecond();
  generation = "two";
  switchWorkspace("w-main");
  await selectSecond();
  switchWorkspace("w-main", "agent:a-2");
  expect(screen.queryByRole("listbox")).toBeNull();
  setText("@tail-");
  await waitFor(() => expect(selected()).toBe("tail-1.ts"));
});

it("aborts the old workspace and ignores its late @ response even with the same cursor and query", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let oldSignal: AbortSignal | undefined;
  const { setText, switchWorkspace, more, fileNames } = await renderComposer(async (ws, signal, cursor) => {
    if (!cursor) return first;
    if (ws === "w-renderer") {
      oldSignal = signal;
      await pending;
      return { files: ["tail-old.ts"], truncated: false, scannedAt: 1 };
    }
    return { files: ["tail-new.ts"], truncated: false, scannedAt: 2 };
  });
  setText("@tail");
  fireEvent.click(await more());
  expect(oldSignal?.aborted).toBe(false);
  expect(screen.queryByText("No matches")).toBeNull();
  switchWorkspace("w-main");
  expect(oldSignal?.aborted).toBe(true);
  fireEvent.click(await more());
  await waitFor(() => expect(fileNames()).toEqual(["tail-new.ts"]));
  await act(async () => release());
  expect(fileNames()).toEqual(["tail-new.ts"]);
});

it("keeps fuzzy matches on errors, retries the same cursor and deduplicates paths across pages", async () => {
  const cursors: Array<string | undefined> = [];
  const { setText, more, fileNames } = await renderComposer(async (_ws, _signal, cursor) => {
    cursors.push(cursor);
    if (!cursor) return { ...first, files: ["t-a-i-l.ts"] };
    if (cursors.length === 2) throw new Error("read failed");
    return { files: ["t-a-i-l.ts", "tail.ts", "t_a_i_l.ts"], truncated: false, scannedAt: 1 };
  });
  setText("@TAIL");
  fireEvent.click(await more());
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByRole("listbox").textContent).toContain("Could not read Workspace files");
  expect(fileNames()).toEqual(["t-a-i-l.ts"]);
  fireEvent.click(retry);
  await waitFor(() => expect(fileNames()).toHaveLength(3));
  expect(fileNames()[0]).toBe("tail.ts");
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("tail.ts");
  expect(new Set(fileNames())).toEqual(new Set(["t-a-i-l.ts", "tail.ts", "t_a_i_l.ts"]));
  expect(cursors).toEqual([undefined, "more", "more"]);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("does not offer a continuation or claim no matches for an incomplete legacy index", async () => {
  const { setText } = await renderComposer(async () => ({ files: [], scannedAt: 1, truncated: true }));
  setText("@tail");
  await screen.findByText(translate(i18n, "right.searchLimited"));
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  expect(screen.queryByText("No matches")).toBeNull();
});

it("cancels a pending continuation when the mention button closes the popup", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads: Array<AbortSignal | undefined> = [];
  const { input, setText, more } = await renderComposer(async (_ws, signal, cursor) => {
    if (!cursor) return first;
    reads.push(signal);
    await pending;
    return { ...first, nextCursor: "later" };
  });
  setText("@tail");
  fireEvent.click(await more());
  expect(reads[0]?.aborted).toBe(false);
  fireEvent.click(input.closest(".composer")!.querySelector("[data-composer-mention]")!);
  expect(reads[0]?.aborted).toBe(true);
  await act(async () => release());
  expect(reads).toHaveLength(1);
  expect(screen.queryByRole("listbox")).toBeNull();
});
