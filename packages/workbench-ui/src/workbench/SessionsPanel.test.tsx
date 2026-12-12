import { createHostStore } from "@ramulus/client";
import type { BrowserDiscoveredServer } from "@ramulus/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";

afterEach(() => cleanup());

async function openSessionsInspector(
  servers: BrowserDiscoveredServer[],
  options?: { writeClipboardText?: (text: string) => Promise<void> },
) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  client.discoverDevServers = vi.fn(async () => servers);
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  const platform = {
    ...webPlatform(),
    ...(options?.writeClipboardText
      ? { device: { ...webPlatform().device, writeClipboardText: options.writeClipboardText } }
      : {}),
  };
  render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  const toggleRight = await waitFor(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
    if (!btn) throw new Error("toggle-right button missing");
    return btn;
  });
  if (toggleRight.getAttribute("aria-pressed") !== "true") {
    fireEvent.click(toggleRight);
  }
  fireEvent.click(await screen.findByRole("button", { name: "运行" }));
  return { client, store, platform };
}

describe("SessionsPanel dev server hierarchy", () => {
  it("groups workspace servers ahead of a collapsed Other local disclosure and supports copy/open", async () => {
    const copyText = vi.fn(async () => {});
    await openSessionsInspector(
      [
        {
          url: "http://127.0.0.1:5173",
          port: 5173,
          host: "127.0.0.1",
          process: "node",
          title: "Ramulus Workbench",
          favicon: null,
          workspaceMatch: true,
          framework: "Vite",
          projectName: "apps/web",
          kind: "web",
        },
        {
          url: "http://127.0.0.1:8787",
          port: 8787,
          host: "127.0.0.1",
          process: "node",
          title: "apps/api · Hono",
          favicon: null,
          workspaceMatch: true,
          framework: "Hono",
          projectName: "apps/api",
          kind: "api",
        },
        {
          url: "http://127.0.0.1:6006",
          port: 6006,
          host: "127.0.0.1",
          process: "node",
          title: "Design System",
          favicon: null,
          workspaceMatch: false,
          framework: "Storybook",
          projectName: "design-system",
          kind: "web",
        },
      ],
      { writeClipboardText: copyText },
    );

    expect(await screen.findByText("当前工作区")).toBeTruthy();
    expect(screen.getByText("Ramulus Workbench")).toBeTruthy();
    expect(screen.getByText("Vite · apps/web")).toBeTruthy();
    expect(screen.getByText(":5173")).toBeTruthy();
    expect(screen.getByText("API")).toBeTruthy();

    // Other local group is collapsed by default when workspace servers exist
    const otherDetails = screen.getByText("本机其他").closest("details");
    expect(otherDetails).toBeTruthy();
    expect(otherDetails?.hasAttribute("open")).toBe(false);

    // Expanding reveals other local project server
    const summary = otherDetails?.querySelector("summary");
    expect(summary).toBeTruthy();
    if (summary) fireEvent.click(summary);
    expect(screen.getByText("Design System")).toBeTruthy();
    expect(screen.getByText(":6006")).toBeTruthy();

    // Copy URL action copies exact server URL
    const copyButtons = screen.getAllByRole("button", { name: "复制链接" });
    expect(copyButtons.length).toBeGreaterThan(0);
    fireEvent.click(copyButtons[0]!);
    expect(copyText).toHaveBeenCalledWith("http://127.0.0.1:5173");
  });

  it("shows workspace-empty note and expands Other local automatically when only external servers run", async () => {
    await openSessionsInspector([
      {
        url: "http://127.0.0.1:3000",
        port: 3000,
        host: "127.0.0.1",
        process: "node",
        title: "Docs Site",
        favicon: null,
        workspaceMatch: false,
        framework: "Next.js",
        projectName: "docs-site",
        kind: "web",
      },
    ]);

    expect(await screen.findByText("当前工作区暂无服务")).toBeTruthy();
    const otherDetails = screen.getByText("本机其他").closest("details");
    expect(otherDetails?.hasAttribute("open")).toBe(true);
    expect(screen.getByText("Docs Site")).toBeTruthy();
  });

  it("renders calm empty state when no local dev servers are detected", async () => {
    await openSessionsInspector([]);
    expect(await screen.findByText("未检测到本地开发服务")).toBeTruthy();
  });
});
