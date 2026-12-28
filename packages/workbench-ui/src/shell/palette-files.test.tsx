import {
  createHostStore,
  type HostClient,
  HostRequestError,
  type HostSourceSummary,
  type WorkspaceFileIndex,
} from "@ramulus/client";
import { scopeIdentifier } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { createShellApi } from "./api.ts";
import { ShellContext } from "./context.ts";
import { Palette } from "./Palette.tsx";
import type { DestDef } from "./types.ts";

afterEach(cleanup);

const i18n = createI18n("en");
const warning = translate(i18n, "right.searchLimited");

function renderFiles(workspaceTree: NonNullable<HostClient["workspaceTree"]>, mode: "file" | "command" = "file") {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  client.workspaceTree = workspaceTree;
  const store = createHostStore(client);
  const ui = createUiStore(null);
  ui.getState().set(() => ({ dest: "workbench", ws: "w-renderer", palette: mode }));
  const openTab = vi.fn();
  // Command mode enumerates every destination, even for a history-only match.
  const destination = (id: DestDef["id"]): DestDef => ({
    id,
    label: `rail.${id}`,
    icon: "panels",
    Crumb: () => null,
    Single: () => null,
  });
  const dests = {
    workbench: workbenchDest(),
    computer: destination("computer"),
    companion: destination("companion"),
    history: destination("history"),
    plans: destination("plans"),
    spec: destination("spec"),
    library: destination("library"),
  };

  function Files() {
    useEffect(() => {
      store.start();
      return () => {
        store.stop();
        client.dispose();
      };
    }, []);
    const api = createShellApi({
      ui,
      host: store,
      overlays: useOverlays(),
      platform: webPlatform(),
      dests,
      t: (key, values) => translate(i18n, key, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={{ ...api, openTab }}>
        <Palette mode={mode} />
      </ShellContext.Provider>
    );
  }

  const view = () => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Files />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const { rerender } = render(view());
  const input = screen.getByRole("combobox");
  const revoke = () => {
    vi.spyOn(store, "connectionForWorkspace").mockReturnValue("unauthorized");
    rerender(view());
  };
  return {
    store,
    refresh: () => rerender(view()),
    input,
    openTab,
    revoke,
    search: (value: string) => fireEvent.change(input, { target: { value } }),
  };
}

it("withdraws history snippets and ignores late hits after a grant or remote source changes with the same query", async () => {
  const { store, refresh, input, search, openTab } = renderFiles(
    async () => ({ files: [], truncated: false, scannedAt: 1 }),
    "command",
  );
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  const history = store.client.history!;
  const response = await history.search("SQLITE_BUSY");
  const hit = response.hits[0]!;
  const result = (title: string, reference = "first") => ({
    ...response,
    hits: [
      {
        ...hit,
        session: {
          ...hit.session,
          key: `ramulus:${scopeIdentifier(reference, "fixture")}`,
          agentId: scopeIdentifier(reference, "fixture"),
          hostId: "remote",
          title,
          preview: "Private excerpt",
        },
        snippets: [],
      },
    ],
  });
  let finish!: (value: typeof response) => void;
  const pending = new Promise<typeof response>((resolve) => {
    finish = resolve;
  });
  const read = vi
    .spyOn(history, "search")
    .mockResolvedValueOnce(result("First grant"))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(result("Narrower grant"))
    .mockResolvedValueOnce(result("New primary grant"))
    .mockResolvedValueOnce({
      ...response,
      hits: [...result("Current grant", "replacement").hits, ...result("Retired source").hits],
    })
    .mockResolvedValueOnce(result("Revoked offline copy"));
  const state = store.getState();
  const source: HostSourceSummary = {
    key: "remote",
    reference: "first",
    enabled: true,
    local: false,
    connection: "live",
    name: null,
    host: null,
    path: null,
    mode: "auto",
    paths: [],
    observations: [],
    observedAt: null,
    capabilities: null,
    authorization: null,
    error: null,
  };
  const snapshot = vi.spyOn(store, "getState").mockReturnValue({ ...state, hostSources: [source] });
  let generation = "one";
  const grant = vi
    .spyOn(store, "scopeForResource")
    .mockImplementation((id) =>
      id?.startsWith("first~")
        ? { hostId: "remote", dataEpoch: "e", grantId: "remote-grant", generation }
        : { hostId: "h", dataEpoch: "e", grantId: "a" },
    );
  vi.useFakeTimers();
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
  try {
    search("unique-palette-history-query");
    await tick();
    expect(screen.getByText("First grant")).toBeTruthy();
    expect(screen.getByText("Private excerpt")).toBeTruthy();
    for (let i = 0; i < 20; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    await tick();
    expect(read).toHaveBeenCalledOnce();
    // The primary scope, remote reference and public grant summary all stay the same.
    generation = "two";
    refresh();
    expect(screen.queryByText("Private excerpt")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openTab).not.toHaveBeenCalled();
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    generation = "three";
    refresh();
    expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await tick();
    await act(async () => finish(result("Stale grant")));
    expect(screen.queryByText("Stale grant")).toBeNull();
    expect(screen.getByText("Narrower grant")).toBeTruthy();
    grant.mockReturnValue({ hostId: "h", dataEpoch: "e", grantId: "b" });
    refresh();
    expect(screen.queryByText("Narrower grant")).toBeNull();
    await tick();
    expect(screen.getByText("New primary grant")).toBeTruthy();
    snapshot.mockReturnValue({ ...state, hostSources: [{ ...source, reference: "replacement" }] });
    refresh();
    expect(screen.queryByText("New primary grant")).toBeNull();
    await tick();
    expect(screen.queryByText("Retired source")).toBeNull();
    expect(screen.getByText("Current grant")).toBeTruthy();
    snapshot.mockReturnValue({ ...state, hostSources: [{ ...source, connection: "unauthorized" }] });
    refresh();
    expect(screen.queryByText("Current grant")).toBeNull();
    await tick();
    expect(screen.queryByText("Revoked offline copy")).toBeNull();
    snapshot.mockReturnValue({ ...state, connection: "unauthorized" });
    refresh();
    expect(screen.queryByText("Private excerpt")).toBeNull();
    await tick();
    expect(read).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
    snapshot.mockRestore();
    grant.mockRestore();
    read.mockRestore();
  }
});

it("filters 5000 paths once through twenty keyboard moves and opens the selected file", async () => {
  const files = Array.from({ length: 5000 }, (_, i) => `src/result-${i}.ts`);
  const { store, input, search, openTab } = renderFiles(async () => ({ files, truncated: false, scannedAt: 1 }));
  await screen.findByRole("option", { name: /result-0\.ts/ });
  const entries = store.peekWorkspaceFiles!("w-renderer")!.files;
  let reads = 0;
  let scores = 0;
  for (const entry of entries) {
    const path = entry.path;
    Object.defineProperty(entry, "path", {
      get() {
        reads++;
        return path;
      },
    });
  }
  // In file mode the path predicate does the matching before the 60-row slice.
  const filter = entries.filter.bind(entries);
  vi.spyOn(entries, "filter").mockImplementation((match) =>
    filter((entry, index, all) => {
      scores++;
      return match(entry, index, all);
    }),
  );
  search("SRC/result-");
  expect(scores).toBe(5000);
  expect(reads).toBeGreaterThanOrEqual(5000);
  reads = 0;
  scores = 0;
  for (let i = 0; i < 20; i++) fireEvent.keyDown(input, { key: i < 15 ? "ArrowDown" : "ArrowUp" });
  expect({ reads, scores }).toEqual({ reads: 0, scores: 0 });
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("result-10.ts");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).toHaveBeenCalledWith(
    "file:w-renderer:src/result-10.ts",
    expect.objectContaining({ dest: "workbench" }),
  );
});

it("keeps a keyboard selection made while a file continuation is pending", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { search, input, openTab } = renderFiles(async (_ws, _signal, cursor) => {
    if (!cursor) return { files: ["one.ts", "two.ts"], scannedAt: 1, truncated: true, nextCursor: "next" };
    await gate;
    return { files: ["three.ts"], scannedAt: 1, truncated: false };
  });
  search(".ts");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await act(async () => release());
  expect(screen.getByText("three.ts")).toBeTruthy();
  expect(screen.getByRole("option", { selected: true }).textContent).toBe("two.ts");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).toHaveBeenCalledWith("file:w-renderer:two.ts", expect.anything());
});

it("warns about an incomplete legacy index with or without hits and offers no unusable continuation", async () => {
  const { search } = renderFiles(async () => ({ files: ["first.ts"], truncated: true, scannedAt: 1 }));
  search("first");
  await screen.findByRole("option", { name: /first.ts/ });
  expect(screen.getByText(warning)).toBeTruthy();
  search("missing");
  expect(screen.queryByRole("option")).toBeNull();
  expect(screen.getByText(warning)).toBeTruthy();
  expect(screen.queryByText(/Nothing matches/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});

it("resumes only on demand, skips sparse pages and opens the matching path with Enter", async () => {
  const cursors: Array<string | undefined> = [];
  const { input, search, openTab } = renderFiles(async (_ws, _signal, cursor) => {
    cursors.push(cursor);
    if (cursor === "end") return { files: ["src/Tail.ts"], scannedAt: 1, truncated: false };
    return { files: [], scannedAt: 1, truncated: true, nextCursor: cursor ? "end" : "more" };
  });
  search("  src/tail  ");
  await screen.findByText(warning);
  expect(screen.queryByText(/Nothing matches/)).toBeNull();
  expect(cursors).toEqual([undefined]);
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByRole("option", { name: /Tail.ts/ });
  expect(cursors).toEqual([undefined, "more", "end"]);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).toHaveBeenCalledWith("file:w-renderer:src/Tail.ts", expect.objectContaining({ dest: "workbench" }));
});

it("rechecks an expired cursor and only reports no matches after a complete replacement index", async () => {
  let reads = 0;
  const { search } = renderFiles(async (_ws, _signal, cursor) => {
    if (cursor) throw new HostRequestError(409, "tree_cursor_expired", "Expired");
    return ++reads === 1
      ? { files: ["old.ts"], scannedAt: 1, truncated: true, nextCursor: "stale" }
      : { files: ["new.ts"], scannedAt: 2, truncated: false };
  });
  search("old");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  await screen.findByText(/Nothing matches/);
  expect(reads).toBe(2);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.queryByRole("option")).toBeNull();
  search("new");
  expect(screen.getByRole("option", { name: /new.ts/ })).toBeTruthy();
});

it("finishes the same search after an expired cursor without combining generations", async () => {
  const requests: Array<string | undefined> = [];
  const { search, openTab, input } = renderFiles(async (_ws, _signal, cursor) => {
    requests.push(cursor);
    if (cursor === "expired") throw new HostRequestError(409, "tree_cursor_expired", "Expired");
    if (cursor === "fresh") return { files: ["tail-new.ts"], scannedAt: 2, truncated: false };
    return requests.length === 1
      ? { files: ["tail-old.ts"], scannedAt: 1, truncated: true, nextCursor: "expired" }
      : { files: ["other.ts"], scannedAt: 2, truncated: true, nextCursor: "fresh" };
  });
  search("tail");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  await screen.findByRole("option", { name: /tail-new.ts/ });
  expect(screen.queryByText("tail-old.ts")).toBeNull();
  expect(requests).toEqual([undefined, "expired", undefined, "fresh"]);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).toHaveBeenCalledOnce();
});

it("drops a same-grant cursor retry and its pending jump when the authorization generation changes", async () => {
  const { store, refresh, search, input, openTab } = renderFiles(async (_ws, _signal, cursor) => {
    if (cursor) throw new HostRequestError(409, "tree_cursor_expired", "Expired");
    return { files: ["old.ts"], scannedAt: 1, truncated: true, nextCursor: "same" };
  });
  let generation = "one";
  vi.spyOn(store, "scopeForResource").mockImplementation(() => ({
    hostId: "h",
    dataEpoch: "e",
    grantId: "g",
    generation,
  }));
  search(".ts");
  const more = await screen.findByRole("button", { name: "Show more" });
  let finishOld!: (value: WorkspaceFileIndex) => void;
  let finishNew!: typeof finishOld;
  const old = new Promise<WorkspaceFileIndex>((resolve) => {
    finishOld = resolve;
  });
  const fresh = new Promise<WorkspaceFileIndex>((resolve) => {
    finishNew = resolve;
  });
  const read = vi.spyOn(store, "workspaceFiles").mockReturnValueOnce(old).mockReturnValueOnce(fresh);
  fireEvent.click(more);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  generation = "two";
  refresh();
  expect(screen.queryByRole("option")).toBeNull();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).not.toHaveBeenCalled();
  const entry = (path: string) => ({ path, name: path, kind: "file" as const, size: 1 });
  await act(async () =>
    finishNew({ files: [entry("first.ts"), entry("second.ts")], limited: true, nextCursor: "same" }),
  );
  await act(async () => finishOld({ files: [entry("retired.ts")], limited: true, nextCursor: "same" }));
  expect(screen.queryByText("retired.ts")).toBeNull();
  expect(screen.getByRole("option", { selected: true }).textContent).toBe("first.ts");
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(openTab).toHaveBeenCalledWith("file:w-renderer:first.ts", expect.anything());
});

it("bounds recovery if the replacement cursor also expires", async () => {
  const requests: Array<string | undefined> = [];
  const { search } = renderFiles(async (_ws, _signal, cursor) => {
    requests.push(cursor);
    if (cursor) throw new HostRequestError(409, "tree_cursor_expired", "Expired");
    return { files: [], scannedAt: 1, truncated: true, nextCursor: `expired-${requests.length}` };
  });
  search("tail");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  await screen.findByRole("button", { name: "Retry" });
  expect(requests).toEqual([undefined, "expired-1", undefined, "expired-3"]);
});

it.each(["query", "authorization"])("discards a pending continuation on %s change during refresh", async (change) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: Array<string | undefined> = [];
  const { search, revoke } = renderFiles(async (_ws, _signal, cursor) => {
    requests.push(cursor);
    if (cursor) throw new HostRequestError(409, "tree_cursor_expired", "Expired");
    if (requests.length === 1) return { files: [], scannedAt: 1, truncated: true, nextCursor: "expired" };
    await gate;
    return { files: ["fresh.ts"], scannedAt: 2, truncated: true, nextCursor: "fresh" };
  });
  search("tail");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  await waitFor(() => expect(requests).toHaveLength(3));
  if (change === "authorization") revoke();
  else search("fresh");
  await act(async () => release());
  if (change === "authorization") {
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  } else {
    await screen.findByRole("option", { name: /fresh.ts/ });
  }
  expect(requests).toEqual([undefined, "expired", undefined]);
});

it("keeps a later hit reachable past the 60-row window and resets the page when the query changes", async () => {
  const files = Array.from({ length: 5000 }, (_, i) => `f${i}.ts`);
  const { search } = renderFiles(async (_ws, _signal, cursor) =>
    cursor
      ? { files: ["last.ts"], scannedAt: 1, truncated: false }
      : { files, scannedAt: 1, truncated: true, nextCursor: "more" },
  );
  search(".ts");
  const more = await screen.findByRole("button", { name: "Show more" });
  expect(screen.getAllByRole("option")).toHaveLength(60);
  fireEvent.click(more);
  await screen.findByRole("option", { name: /last.ts/, selected: true });
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  expect(screen.queryByText("last.ts")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("last.ts")).toBeTruthy();
  search("f");
  expect(screen.getByRole("option", { name: "f0.ts", selected: true })).toBeTruthy();
  expect(screen.queryByText("last.ts")).toBeNull();
});

it("cancels a pending continuation on query change and retries only the current query", async () => {
  let pending: AbortSignal | undefined;
  let attempts = 0;
  const { search } = renderFiles(async (_ws, signal, cursor) => {
    if (!cursor) return { files: ["first.ts"], scannedAt: 1, truncated: true, nextCursor: "more" };
    if (++attempts === 1) {
      pending = signal;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    }
    if (attempts === 2) throw new Error("Page unavailable");
    return { files: ["last.ts"], scannedAt: 1, truncated: false };
  });
  search("missing");
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  expect(screen.getByRole("button", { name: "Show more" }).hasAttribute("disabled")).toBe(true);
  search("last");
  await waitFor(() => expect(pending?.aborted).toBe(true));
  expect(screen.queryByRole("option")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByRole("option", { name: /last.ts/ });
  expect(attempts).toBe(3);
});
