import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

it("keeps a filtered selection visible, previews exclusions, and separates a local pause from a Library pause", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  try {
    for (const name of ["query-alpha", "query-beta", "query-gamma"])
      await client.command("library.add", { resource: { kind: "skill", name, description: name, text: name } });
    const commands = vi.spyOn(client, "command");
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    const search = await screen.findByRole("searchbox", { name: "筛选 Library" }, { timeout: 20000 });
    const filter = (value: string) => fireEvent.change(search, { target: { value } });
    filter("query-");
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    const bar = () => within(screen.getByRole("region", { name: "多选" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "query-alpha" }));
    filter("query-beta");
    fireEvent.click(bar().getByRole("button", { name: "全选" }));
    expect(bar().getByText("筛选外 1 项")).toBeTruthy();
    fireEvent.click(bar().getByTitle("只看已选"));
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    // The Host advertises batch support asynchronously. Until then the menu uses single-entry commands.
    await bar().findByRole("button", { name: "移到分组" }, { timeout: 10000 });
    fireEvent.click(bar().getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "仅本机关闭" }));
    const confirm = within(await screen.findByRole("dialog", { name: "仅本机关闭" }));
    fireEvent.click(confirm.getByRole("checkbox", { name: /query-alpha/ }));
    expect(confirm.getByRole("status").textContent).toContain("将更改 1 项");
    fireEvent.click(confirm.getByRole("button", { name: "仅本机关闭" }));
    const find = (name: string) => store.getState().library.find((e) => e.resource.name === name);
    await waitFor(() => expect(find("query-beta")?.offHere).toBe(true), { timeout: 10000 });
    expect(find("query-beta")?.disabled).toBeFalsy();
    expect(find("query-alpha")?.offHere).toBeFalsy();
    expect(find("query-gamma")?.offHere).toBeFalsy();
    expect(commands.mock.calls.filter(([type]) => type === "library.editBatch")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "仅本机关闭" })).toBeNull());
    filter("query-");
    fireEvent.click(await screen.findByRole("button", { name: "多选" }));
    fireEvent.click(bar().getByRole("button", { name: "全选" }));
    fireEvent.click(bar().getByRole("button", { name: "批量分配" }));
    const panel = within(await screen.findByRole("dialog", { name: "批量分配" }));
    fireEvent.click(panel.getByRole("button", { name: "Codex" }));
    fireEvent.click(panel.getByRole("button", { name: "启用" }));
    expect(panel.getByText("将更改 2 项")).toBeTruthy();
    expect(commands.mock.calls.some(([type]) => type === "library.targetBatch")).toBe(false);
    fireEvent.click(panel.getByRole("button", { name: "应用更改" }));
    await waitFor(
      () => {
        const batch = commands.mock.calls.find(([type]) => type === "library.targetBatch");
        expect(batch?.[1]).toMatchObject({
          entryIds: expect.arrayContaining([find("query-alpha")?.id, find("query-gamma")?.id]),
        });
        expect(find("query-alpha")?.targets.some((t) => t.executor === "codex")).toBe(true);
        expect(find("query-gamma")?.targets.some((t) => t.executor === "codex")).toBe(true);
      },
      { timeout: 5000 },
    );
    expect(find("query-beta")?.targets).toEqual([]);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);

it("protects edited skills and rechecks the selected source at removal time", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const item = {
    name: "release-checklist",
    entryId: "lib-skill-1",
    revision: 2,
    repo: "sample",
    hasUpdate: false,
    removedUpstream: true,
    locallyModified: true,
    currentCommit: null,
    latestCommit: null,
  };
  const found = { checkedAt: 1, items: [item], discoveredNew: [] };
  const updates = vi
    .spyOn(client, "librarySkillsUpdates")
    .mockResolvedValueOnce(found)
    .mockResolvedValueOnce(found)
    .mockResolvedValue({ ...found, items: [{ ...item, removedUpstream: false }] });
  const unscoped = vi.spyOn(client, "librarySkillsRemoveGone");
  const commands = vi.spyOn(client, "command");
  try {
    render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"), { timeout: 15000 });
    chooseDestinationMenuItem(/^Library|^资料库/);
    await screen.findByRole("button", { name: "全部 Agent" }, { timeout: 15000 });
    const button = document.querySelector(".library-page .lib-more-btn");
    if (!button) throw Error("Missing Library actions");
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("menuitem", { name: "检查更新" }));
    const label = await screen.findByText("本地已修改");
    const strip = label.closest(".lib-update-row");
    if (!strip) throw Error("No upstream status");
    fireEvent.click(within(strip as HTMLElement).getByRole("button", { name: "从 Library 移除" }));
    const dialog = within(await screen.findByRole("dialog", { name: /清理已失效/ }));
    const checkbox = dialog.getByRole("checkbox", { name: /release-checklist/ }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    const remove = dialog.getByRole("button", { name: "从 Library 移除" });
    expect(remove.hasAttribute("disabled")).toBe(true);
    fireEvent.click(checkbox);
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /清理已失效/ })).toBeNull());
    expect(updates).toHaveBeenCalledTimes(3);
    expect(unscoped).not.toHaveBeenCalled();
    expect(commands.mock.calls.some(([type]) => type === "library.remove" || type === "library.removeBatch")).toBe(
      false,
    );
    expect(store.getState().library.some((entry) => entry.id === item.entryId)).toBe(true);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 45000);
