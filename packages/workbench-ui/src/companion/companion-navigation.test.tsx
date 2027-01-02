// @vitest-environment happy-dom
import { createHostStore, HostRequestError } from "@ramulus/client";
import { CompanionPublicMessage, NotificationRecord } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { prefetchCompanionTab } from "../destinations/companion-preload.ts";
import {
  CompanionTabRender,
  CompanionTopActions,
  preloadCompanionTabSurface,
} from "../destinations/companion-views.tsx";
import { pluginsDestination } from "../destinations/plugins.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import {
  type FormTier,
  MobileCompanionTalkKey,
  ShellContext,
  TabVisibilityContext,
  useSyncShellFormTier,
} from "../shell/context.ts";
import { Palette } from "../shell/Palette.tsx";
import { Stage } from "../shell/Stage.tsx";
import { TAB_DRAG_TYPE } from "../shell/TreeRow.tsx";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { type MenuItem, OverlayLayer, OverlayProvider, type Overlays, useOverlays } from "../ui/overlays.tsx";
import { LONG_PRESS_MS } from "../ui/single-touch.ts";
import { normalizeDeepLink } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { CompanionList } from "./CompanionList.tsx";
import { CompanionTalkView } from "./CompanionTalkView.tsx";
import { saveCompanionScrollAnchor } from "./companion-backdrop.ts";
import { clearCompanionAttachedRefs } from "./companion-composer-refs.ts";
import { toCompanionRef } from "./companion-ref.ts";
import {
  companionMatterDropKey,
  companionTalkKey,
  companionTurnKey,
  openCompanionNotification,
  openCompanionViewTab,
} from "./keys.ts";
import { MobileCompanionHeader } from "./MobileCompanionHeader.tsx";
import { referencedPluginWorkspace } from "./plugin-workspace.ts";
import {
  openCompanionMessages,
  prepareCompanionInbox,
  useCompanionDelegations,
  useCompanionMatters,
  useCompanionVoice,
} from "./use-companion.ts";

const owner = "companion-ramulus";
const other = "companion-owl";
const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  while (disposers.length) disposers.pop()?.();
  localStorage.clear();
});

async function setup(tier: FormTier = "wide", locale: "en" | "zh-CN" = "en") {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const host = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  disposers.push(() => {
    host.stop();
    client.dispose();
    ui.dispose();
  });
  host.start();
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const companion = host.getState().companions.find((c) => c.companionId === owner)!;
  const i18n = createI18n(locale);
  ui.getState().set(() => ({
    companionPreviewAccepted: true,
    selectedCompanionRef: toCompanionRef(companion),
    dest: "companion",
    companionView: "talk",
    right: false,
    mobileView: "detail",
  }));
  const menu = vi.fn<Overlays["menu"]>(() => () => {});
  const api = createShellApi({
    host,
    ui,
    dests: { companion: companionDestination } as ShellApi["dests"],
    t: (key, values) => translate(i18n, key, values),
    platform: webPlatform(),
    actions: createWorkbenchActions,
    overlays: { menu, hasOverlay: () => false, toast: vi.fn() } as unknown as Overlays,
  });
  function Wrapper({ children }: { children: ReactNode }) {
    useSyncShellFormTier(api, tier);
    return (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <ShellContext.Provider value={api}>{children}</ShellContext.Provider>
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
  }
  return {
    api,
    host,
    ui,
    menu,
    companion,
    client: client.companion!,
    mount: (child: ReactNode) => render(child, { wrapper: Wrapper }),
  };
}

it("restores plugin context from a single explicit workspace on the user's last message in this thread", () => {
  const message = CompanionPublicMessage.parse({
    messageId: "workspace",
    seq: 1,
    companionId: owner,
    hostId: "local",
    turnId: null,
    role: "user",
    intent: null,
    text: "Create a plugin",
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    refs: [{ kind: "file", workspaceId: "w-main", path: "" }],
    createdAt: Date.now(),
  });
  expect(referencedPluginWorkspace([message, { ...message, role: "companion", refs: [] }], owner, null)).toBe("w-main");
  expect(referencedPluginWorkspace([message], other, null)).toBeUndefined();
  const plain = { ...message, text: "Create a plugin in w-main.", refs: [] };
  expect(referencedPluginWorkspace([plain], owner, null)).toBe("w-main");
  expect(referencedPluginWorkspace([{ ...plain, text: "Compare w-main and w-home" }], owner, null)).toBeUndefined();
  expect(referencedPluginWorkspace([message], owner, "another-matter")).toBeUndefined();
  expect(referencedPluginWorkspace([message, { ...message, refs: [] }], owner, null)).toBeUndefined();
  expect(referencedPluginWorkspace([{ ...message, sourceKind: "trigger" }], owner, null)).toBeUndefined();
  const file = { kind: "file" as const, workspaceId: "w-home", path: "README.md" };
  expect(referencedPluginWorkspace([{ ...message, refs: [file] }], owner, null)).toBeUndefined();
  const ambiguous = { ...message, refs: [...message.refs, { ...file, path: "" }] };
  expect(referencedPluginWorkspace([ambiguous], owner, null)).toBeUndefined();
});

it.each(["wide", "mobile"] as const)(
  "shares the plugin workspace across the palette, Talk composer and draft on %s",
  async (tier) => {
    const { api, host, ui, companion, menu, mount } = await setup(tier);
    const dest = workbenchDest();
    Object.assign(api.dests, {
      workbench: dest,
      computer: dest,
      history: dest,
      plans: dest,
      spec: dest,
      library: dest,
      magpie: dest,
      plugins: pluginsDestination,
    });
    const dialog = vi.fn();
    const popover = vi.fn<Overlays["popover"]>(() => () => {});
    Object.assign(api.overlays, { dialog, popover });
    await host.loadCompanionConfig?.(owner);
    const snapshot = host.getState();
    Object.assign(snapshot.host!, {
      dataEpoch: companion.dataEpoch,
      compatibility: { protocol: 1, minClientProtocol: 1, features: ["plugins-v1", "plugin-script-loader-v1"] },
    });
    Object.assign(snapshot.companionDefaults!, { defaultWorkspacePolicy: "deny_all" });
    const list = vi.fn(async (workspaceId: string) => ({
      seq: 1,
      canManage: true,
      cursor: null,
      items: [
        {
          workspaceId,
          installationId: "sample",
          generation: 1,
          status: "active",
          origin: "private",
          actions: ["open"],
          title: "Release summary",
        },
      ],
    }));
    const activity = vi.fn(async (workspaceId: string) => ({
      seq: 1,
      draft: { workspaceId, draftId: "my-draft", title: "Release draft", status: "editing", revision: 1, files: [] },
    }));
    const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
      commandId,
      status: "accepted",
      result: { runId: "result" },
    }));
    const session = new AbortController().signal;
    Object.assign(host.client, {
      command,
      plugins: {
        session,
        editingSession: session,
        list,
        activity,
        async *events(_id: string, _seq: number, signal: AbortSignal) {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
    });
    ui.getState().set(() => ({
      ws: "w-home",
      groups: { [`companion@${owner}`]: createGroup([companionTalkKey(owner)]) },
    }));
    const view = mount(<Palette mode="command" />);
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText("Plugins · Select Workspace"));
    const choices = menu.mock.calls[0]![1].filter((item) => item.run);
    expect(choices).toHaveLength(2);
    expect(choices.some((item) => item.sub?.includes("Read-only"))).toBe(true);
    act(() => choices.find((item) => item.label === "主检出")!.run?.());
    fireEvent.click(await screen.findByText("Release summary"));
    expect(list).toHaveBeenCalledExactlyOnceWith("w-main", undefined, expect.any(AbortSignal));
    expect(command).toHaveBeenCalledWith(
      "plugin.invoke",
      expect.objectContaining({ workspaceId: "w-main" }),
      expect.any(String),
    );
    await waitFor(() => expect(dialog).toHaveBeenCalledOnce());
    expect(ui.getState().ws).toBe("w-home");
    disposers.push(() => clearCompanionAttachedRefs(owner));
    await host.saveCompanionDraft?.(owner, { text: "Keep this note", mode: "queue", matterId: null });
    view.rerender(<CompanionTalkView />);
    expect(await screen.findByText("Release draft")).toBeTruthy();
    expect(activity).toHaveBeenCalledWith("w-main", owner, expect.any(AbortSignal));
    const add = view.container.querySelector<HTMLButtonElement>(".companion-composer [data-composer-add]")!;
    fireEvent.click(add);
    const [anchor, renderMenu] = popover.mock.calls.at(-1)!;
    expect(anchor).toBe(add);
    const tools = mount(renderMenu(vi.fn()));
    const plugins = await screen.findByRole("menuitem", { name: "Plugins" });
    expect(plugins.textContent).toContain("主检出");
    fireEvent.click(plugins);
    const [picker, items] = menu.mock.calls.at(-1)!;
    expect(picker).toBe(add);
    expect(items.filter((item) => item.checked).map((item) => item.label)).toEqual(["主检出"]);
    tools.unmount();
    fireEvent.click(screen.getByRole("button", { name: "Continue editing" }));
    await waitFor(() => expect(view.container.querySelector(".composer-editor")?.textContent).toContain("my-draft"));
    expect(view.container.querySelector(".composer-editor")?.textContent).toContain("Keep this note");
    expect(view.container.querySelector(".companion-composer")?.textContent).toContain("主检出");
  },
);

it("returns from Market to the original Companion on mobile and forgets the origin on other visits", async () => {
  const { api, ui } = await setup("mobile");
  const browse = () => {
    ui.getState().set(() => ({ marketReturnCompanionId: other, filter: { "library:sec": "market" } }));
    api.go("library");
  };
  browse();
  expect(api.goBackMobile()).toBe(true);
  expect(ui.getState().dest).toBe("companion");
  expect(api.activeKey()).toBe("companion-capabilities:companion-owl");
  expect(ui.getState().marketReturnCompanionId).toBeNull();
  browse();
  ui.getState().set(() => ({ filter: { "library:sec": "skills" } }));
  expect(ui.getState().marketReturnCompanionId).toBeNull();
  expect(api.goBackMobile()).toBe(true);
  expect(ui.getState().mobileView).toBe("hub");
});

it("reuses a fresh delegation list between panels but rechecks on explicit refresh", async () => {
  const { client, mount, host } = await setup("mobile");
  const read = vi.spyOn(client, "delegations").mockResolvedValue([]);
  function Reader() {
    const { refresh } = useCompanionDelegations(owner);
    return (
      <button type="button" onClick={() => void refresh()}>
        Refresh
      </button>
    );
  }
  const result = mount(<Reader />);
  await waitFor(() => expect(host.getState().companionDelegations?.[owner]).toEqual([]));
  result.rerender(<Reader key="work" />);
  await act(async () => {});
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

function MatterReader({ id = owner }: { id?: string }) {
  const { matters, hasData, loading, error, refresh } = useCompanionMatters(id);
  return (
    <button type="button" onClick={() => void refresh()}>
      {hasData ? matters.map((m) => m.status).join(",") || "empty" : loading ? "loading" : "idle"}
      {error ? " failed" : ""}
    </button>
  );
}

it.each(["mobile", "medium-sheet"] as const)(
  "loads Work on first %s reveal and shares reads with Talk",
  async (tier) => {
    const { api, ui, client, mount } = await setup(tier);
    const read = vi.spyOn(client, "matters");
    const ctx = mount(
      <>
        <MatterReader />
        <MatterReader />
      </>,
    );
    expect(screen.getAllByText("idle")).toHaveLength(2);
    expect(read).not.toHaveBeenCalled();
    act(() => api.setRtab("work"));
    expect(ui.getState()).toMatchObject({ right: false, rightSheet: true });
    expect(screen.getAllByText("loading")).toHaveLength(2);
    expect(await screen.findAllByText(/blocked/)).toHaveLength(2);
    expect(read).toHaveBeenCalledExactlyOnceWith(owner);
    ctx.rerender(
      <TabVisibilityContext.Provider value={true}>
        <MatterReader id={other} />
      </TabVisibilityContext.Provider>,
    );
    expect(read).toHaveBeenCalledTimes(1);
    ctx.rerender(<MatterReader id={other} />);
    expect(await screen.findByText("empty")).toBeTruthy();
    expect(read).toHaveBeenLastCalledWith(other);
  },
);

it("offers a retry on a failed first read and keeps cached matters through a reconnect", async () => {
  const { api, host, client, mount } = await setup("medium-sheet");
  const read = vi.spyOn(client, "matters").mockRejectedValueOnce(new Error("Failed to fetch"));
  const ctx = mount(<MatterReader />);
  act(() => api.setRtab("work"));
  fireEvent.click(await screen.findByText("idle failed"));
  expect(await screen.findByText(/blocked/)).toBeTruthy();
  const offline = vi.spyOn(host, "getState").mockReturnValue({ ...host.getState(), connection: "reconnecting" });
  ctx.rerender(<MatterReader />);
  expect(screen.getByText(/blocked.*failed/)).toBeTruthy();
  offline.mockRestore();
  read.mockResolvedValueOnce([]);
  ctx.rerender(<MatterReader />);
  expect(await screen.findByText("empty")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(3);
});

function submenu(item: MenuItem) {
  return typeof item.submenu === "function" ? item.submenu() : (item.submenu ?? []);
}

it.each(["wide", "medium-dock", "mobile"] as const)("keeps one primary Memory destination on %s", async (tier) => {
  const { api, menu, mount, companion } = await setup(tier, "zh-CN");
  function Phone() {
    const voice = useCompanionVoice();
    return (
      <MobileCompanionHeader
        companion={companion}
        turns={[]}
        phase={null}
        hostState={{ connection: "live" }}
        pendingPermissions={0}
        quiet={false}
        voice={voice}
        messages={[]}
        onBack={vi.fn()}
        onSearch={vi.fn()}
      />
    );
  }
  const phone = tier === "mobile";
  const ctx = mount(phone ? <Phone /> : <CompanionTopActions tabKey={companionTalkKey(owner)} />);
  fireEvent.click(ctx.container.querySelector(phone ? ".companion-mobile-identity" : '[aria-haspopup="menu"]')!);
  const items = menu.mock.calls[0]![1];
  expect(items.slice(0, 3).map((item) => item.label)).toEqual(["事项", "提醒", "记忆"]);
  expect(items.filter((item) => item.label === "记忆")).toHaveLength(1);
  expect(items.every((item) => !item.preview)).toBe(true);
  const copies = submenu(items.find((item) => item.label === "复制信息")!);
  expect(copies.some((item) => item.preview === companion.workspacePath)).toBe(true);
  expect(copies.find((item) => item.label === "复制链接")?.preview).toBe(companion.name);
  act(() => items[2]!.run?.());
  expect(api.activeKey()).toBe(`companion-memory:${owner}`);
  if (!phone) {
    const summaries = submenu(items.find((item) => item.label === "工作区与详情")!);
    act(() => summaries.find((item) => item.label === "记忆摘要")!.run?.());
    expect(api.ui.getState().rtab.companion).toBe("memory");
    expect(api.activeKey()).toBe(`companion-memory:${owner}`);
  }
});

it("keeps desktop Talk controls in the selected tab and secondary destinations in More", async () => {
  const { ui, api, mount, menu } = await setup("wide", "zh-CN");
  mockTranscriptSize();
  const key = companionTalkKey(owner);
  ui.getState().set(() => ({ groups: { [`companion@${owner}`]: createGroup([key]) } }));
  const { container } = mount(
    <>
      <CompanionTopActions tabKey={key} />
      <Stage dest={companionDestination} />
    </>,
  );
  const tab = await screen.findByRole("tab", { name: "Ramulus", selected: true });
  await waitFor(() => expect(container.querySelector("[data-talk-in-tab] .companion-stream-scroll")).toBeTruthy());
  expect(container.querySelector(".companion-talk-capsule")).toBeNull();
  expect(tab.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.keyDown(tab, { key: "ArrowDown" });
  expect(menu.mock.calls[0]?.[1].some((item) => item.label === "搜索对话")).toBe(true);

  const actions = within(container.querySelector<HTMLElement>(".companion-top-acts")!);
  expect(actions.getAllByRole("button")).toHaveLength(1);
  fireEvent.click(actions.getByRole("button", { name: "更多操作" }));
  const items = menu.mock.calls.at(-1)![1];
  for (const label of ["形象工坊", "能力", "设置"]) {
    expect(items.filter((item) => item.label === label)).toHaveLength(1);
  }
  act(() => items.find((item) => item.label === "能力")!.run?.());
  expect(api.activeKey()).toBe(`companion-capabilities:${owner}`);
});

it("dismisses the navigation sheet for both rows and pins, preserving each group and draft", async () => {
  const { ui, api, mount } = await setup("medium-sheet");
  const groups = {
    [`companion@${owner}`]: createGroup([companionTalkKey(owner), `companion-memory:${owner}`]),
    [`companion@${other}`]: createGroup([companionTalkKey(other), `companion-settings:${other}`]),
  };
  const drafts = { [`companion-main:${owner}`]: "A", [`companion-main:${other}`]: "B" };
  ui.getState().set(() => ({ sheet: true, browsing: "companion", groups, drafts, left: true }));
  const focus = vi.spyOn(api, "focusComposer");
  const { container } = mount(
    <>
      <CompanionList />
      <input className="composer-editor" />
    </>,
  );
  const owl = container.querySelector<HTMLButtonElement>(".companion-row[aria-label^='Owl']")!;
  fireEvent.click(owl);
  expect(ui.getState()).toMatchObject({
    sheet: false,
    browsing: null,
    left: true,
    selectedCompanionRef: { companionId: other },
  });
  await waitFor(() => expect(document.activeElement).toBe(container.querySelector(".composer-editor")));
  act(() => ui.getState().set(() => ({ sheet: true })));
  fireEvent.click(container.querySelector(".companion-pin-tile")!);
  await waitFor(() => expect(focus).toHaveBeenCalledTimes(2));
  expect(ui.getState()).toMatchObject({ sheet: false, groups, drafts, selectedCompanionRef: { companionId: owner } });
  fireEvent.click(owl);
  expect(ui.getState().left).toBe(true);
  expect(focus).toHaveBeenCalledTimes(2);
});

function mockTranscriptSize() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 600));
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
}

it("prepares only the last selected thread and shares the read with both a quick tap and a warm open", async () => {
  const { host, client } = await setup("mobile");
  const selected = toCompanionRef(host.getState().companions.find((item) => item.companionId === other)!);
  const reads = vi.spyOn(client, "messages");
  const turns = vi.spyOn(client, "turns");
  const permissions = vi.spyOn(client, "permissions");
  const prepare = prepareCompanionInbox(host, selected, () => true);
  await Promise.all([prepare, openCompanionMessages(host, other, null)]);
  await openCompanionMessages(host, other, null);
  expect(reads.mock.calls.map(([id]) => id)).toEqual([other]);
  expect(host.getCompanionConversation!(other)?.status).toBe("ready");
  expect(host.getCompanionConversation!(owner)).toBeUndefined();
  expect(turns).not.toHaveBeenCalled();
  expect(permissions).not.toHaveBeenCalled();
});

it("reuses a completed Talk prefetch when the visible reader opens", async () => {
  const { host, client } = await setup();
  const reads = vi.spyOn(client, "messages");
  await prefetchCompanionTab(host, companionTalkKey(other), "commit", async () => {});
  await waitFor(() => expect(host.getCompanionConversation!(other)?.status).toBe("ready"));
  await openCompanionMessages(host, other, null);
  expect(reads).toHaveBeenCalledTimes(1);

  // Hovering an already loaded row must not renew the timestamp without a read.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6_000);
  await prefetchCompanionTab(host, companionTalkKey(other), "hover", async () => {});
  expect(reads).toHaveBeenCalledTimes(1);
  await openCompanionMessages(host, other, null);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("loads all messages when a matter window prevented a Talk prefetch", async () => {
  const { host, client } = await setup("mobile");
  await openCompanionMessages(host, other, "release-readiness");
  const reads = vi.spyOn(client, "messages");
  await prefetchCompanionTab(host, companionTalkKey(other), "commit", async () => {});
  expect(reads).not.toHaveBeenCalled();
  await openCompanionMessages(host, other, null);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(host.getCompanionConversation!(other)).toMatchObject({ status: "ready", matterId: null });
});

it("retries a failed hidden Talk read as soon as the reader opens", async () => {
  const { host, client } = await setup("mobile");
  const reads = vi.spyOn(client, "messages").mockRejectedValueOnce(new Error("Unavailable"));
  await prefetchCompanionTab(host, companionTalkKey(other), "commit", async () => {});
  await waitFor(() => expect(host.getCompanionConversation!(other)?.status).toBe("error"));
  await openCompanionMessages(host, other, null);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(host.getCompanionConversation!(other)?.status).toBe("ready");
});

it("leaves a saved reading position for the foreground Talk window to restore", async () => {
  const { host, client } = await setup("mobile");
  saveCompanionScrollAnchor(other, { atBottom: false, seq: 12, updatedAt: Date.now() });
  const prefetch = vi.spyOn(host, "prefetchCompanionMessages");
  const reads = vi.spyOn(client, "messages");
  await prefetchCompanionTab(host, companionTalkKey(other), "hover", async () => {});
  expect(prefetch).not.toHaveBeenCalled();
  await openCompanionMessages(host, other, null);
  expect(reads.mock.calls[0]?.[1]).toMatchObject({ limit: 50 });
});

it("prepares text rows without activating the hidden Talk and reuses them when opened", async () => {
  const { ui, host, client, companion, mount } = await setup("mobile");
  mockTranscriptSize();
  const key = companionTalkKey(owner);
  // The phone inbox starts the Talk import before preparing the message rows.
  await preloadCompanionTabSurface(key);
  ui.getState().set(() => ({
    mobileTab: "companion",
    mobileView: "hub",
    groups: { [`companion@${owner}`]: createGroup([key]) },
  }));
  const message = CompanionPublicMessage.parse({
    messageId: "prepared",
    seq: 1,
    companionId: owner,
    hostId: companion.hostId,
    turnId: null,
    role: "companion",
    intent: "answer",
    text: "Prepared **reply**",
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    createdAt: Date.now(),
  });
  const messages = vi.spyOn(client, "messages").mockResolvedValue({
    messages: [message],
    hasMore: false,
    hasNewer: false,
    oldestSeq: 1,
    newestSeq: 1,
  });
  const permissions = vi.spyOn(client, "permissions");
  const commands = vi.spyOn(host, "command");
  const tab = (hidden: boolean) => (
    <MobileCompanionTalkKey.Provider value={key}>
      <TabVisibilityContext.Provider value={hidden}>
        <CompanionTabRender tabKey={key} paneId="p1" hidden={hidden} />
      </TabVisibilityContext.Provider>
    </MobileCompanionTalkKey.Provider>
  );
  const view = mount(tab(true));
  await act(async () => {
    await prepareCompanionInbox(host, toCompanionRef(companion), () => true);
  });
  expect(messages.mock.calls[0]?.[1]?.prefetch).toBe(true);
  const row = () => view.container.querySelector('[data-companion-msg-id="prepared"]');
  await waitFor(() => expect(row()).toBeTruthy());
  const cached = row();
  expect(view.container.querySelector<HTMLElement>(".companion-talk-stage")?.style.display).toBe("none");
  expect(permissions).not.toHaveBeenCalled();
  expect(commands).not.toHaveBeenCalled();
  view.rerender(tab(false));
  await waitFor(() => expect(permissions).toHaveBeenCalledOnce());
  expect(row()).toBe(cached);
  expect(messages).toHaveBeenCalledOnce();
  const header = view.container.querySelector(".companion-mobile-header");
  expect(header).toBeTruthy();
  view.rerender(tab(true));
  expect(header?.closest('[aria-hidden="true"]')).toBeTruthy();
  view.rerender(tab(false));
  expect(view.container.querySelector(".companion-mobile-header")).toBe(header);
  expect(row()).toBe(cached);
});

it("discards an inbox prediction when the reader leaves while storage is pending", async () => {
  const { host, client, companion } = await setup("mobile");
  const reads = vi.spyOn(client, "messages");
  let visible = true;
  const preparing = prepareCompanionInbox(host, toCompanionRef(companion), () => visible);
  visible = false;
  await preparing;
  expect(reads).not.toHaveBeenCalled();
  expect(host.getCompanionConversation!(owner)).toBeUndefined();
});

it("limits speculative reads to local storage and leaves saved and filtered windows alone", async () => {
  const { host, client, companion } = await setup("mobile");
  const selected = toCompanionRef(companion);
  const load = vi.spyOn(host, "loadCompanionMessages");
  const reads = vi.spyOn(client, "messages");
  await prepareCompanionInbox(host, selected);
  saveCompanionScrollAnchor(owner, { atBottom: false, seq: 1, updatedAt: Date.now() });
  await prepareCompanionInbox(host, selected, () => true);
  expect(load.mock.calls).toEqual([
    [owner, { cacheOnly: true }],
    [owner, { cacheOnly: true }],
  ]);
  expect(reads).not.toHaveBeenCalled();
  expect(host.getCompanionConversation!(owner)).toBeUndefined();
  await openCompanionMessages(host, owner, "release-readiness");
  expect(reads.mock.calls[0]?.[1]).toMatchObject({ limit: 50, matterId: "release-readiness" });
  const filtered = host.getCompanionConversation!(owner);
  load.mockClear();
  await prepareCompanionInbox(host, selected, () => true);
  expect(load).not.toHaveBeenCalled();
  expect(host.getCompanionConversation!(owner)).toBe(filtered);
});

it.each([
  [".companion-pin-tile", owner],
  [".companion-row[aria-label^='Owl']", other],
])("starts one message read on a confirmed phone open of %s", async (selector, id) => {
  const { client, mount, host } = await setup("mobile");
  mockTranscriptSize();
  const load = vi.spyOn(host, "loadCompanionMessages");
  const messages = client.messages.bind(client);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads = vi.spyOn(client, "messages").mockImplementation(async (...args) => {
    await pending;
    return messages(...args);
  });
  const { container, rerender } = mount(<CompanionList inbox />);
  const row = container.querySelector(selector)!;
  fireEvent.pointerDown(row, { button: 0, isPrimary: true });
  fireEvent.pointerCancel(row);
  await act(async () => {});
  expect(load).toHaveBeenCalledWith(id, { cacheOnly: true });
  expect(reads).not.toHaveBeenCalled();
  expect(host.getCompanionConversation!(id)).toBeUndefined();
  fireEvent.click(row);
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  const companion = host.getState().companions.find((c) => c.companionId === id)!;
  rerender(<CompanionTalkView companionRef={toCompanionRef(companion)} />);
  expect(container.querySelector(".companion-stream-scroll .surface-pending")).toBeTruthy();
  release();
  await waitFor(() => expect(host.getCompanionConversation!(id)?.status).toBe("ready"));
  expect(container.querySelector(".companion-stream-scroll .surface-pending")).toBeNull();
  expect(reads).toHaveBeenCalledTimes(1);
});

it("opens a sidebar tab over a Companion file editor without inserting its plain-text fallback", async () => {
  const { ui, mount } = await setup();
  ui.getState().set(() => ({ groups: { [`companion@${owner}`]: createGroup(["file:w-main:README.md"]) } }));
  const { container } = mount(
    <Stage
      dest={{
        ...companionDestination,
        tabs: {
          ...companionDestination.tabs!,
          Render: ({ tabKey }) => <div className="cm-content">{tabKey}</div>,
        },
      }}
    />,
  );
  const editor = container.querySelector<HTMLElement>(".cm-content")!;
  const pane = editor.closest(".pane")!;
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
  const inserted = vi.fn();
  editor.addEventListener("drop", (event) => {
    if (!event.defaultPrevented) inserted(event.dataTransfer?.getData("text/plain"));
  });
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", "agent:a-wiki");
  dataTransfer.setData(TAB_DRAG_TYPE, "agent:a-wiki");
  fireEvent.drop(editor, { dataTransfer, clientX: 400, clientY: 300 });
  expect(inserted).not.toHaveBeenCalled();
  expect(screen.getByText("agent:a-wiki")).toBeTruthy();
});

it("targets the dropped matter in the current Companion without retargeting the conversation", async () => {
  const { api, ui } = await setup();
  ui.getState().set(() => ({
    selectedCompanionRef: null,
    companionTalkTargets: { [owner]: "release-readiness" },
  }));
  const resolve = companionDestination.tabs!.resolveDropKey!;
  const source = companionMatterDropKey(owner, "tablet-e2e-timeout");
  expect(ui.getState().matterPreview[owner]).toBeUndefined();
  expect(resolve(api, companionMatterDropKey(other, "bilingual-docs-sync"))).toBeNull();
  expect(resolve(api, source)).toBe(`companion-matters:${owner}`);
  expect(ui.getState().matterPreview).toEqual({ [owner]: "tablet-e2e-timeout" });
  expect(ui.getState().companionTalkTargets).toEqual({ [owner]: "release-readiness" });
  const worker = companionMatterDropKey(owner, "mat-release", "wrk-e2e-triage");
  expect(resolve(api, worker)).toBe(`companion-matters:${owner}`);
  expect(ui.getState().companionWorkerTarget).toEqual({
    companionId: owner,
    matterId: "mat-release",
    workerId: "wrk-e2e-triage",
  });
  expect(resolve(api, "agent:a-wiki")).toBe("agent:a-wiki");
});

it("switches the transcript and reply to the notification target without losing previews or other drafts", async () => {
  const { api, ui, companion, host, mount } = await setup("medium-sheet");
  mockTranscriptSize();
  const preview = { [owner]: "bilingual-docs-sync" };
  ui.getState().set(() => ({
    matterPreview: preview,
    companionTalkTargets: { [owner]: "release-readiness", [other]: "another" },
  }));
  const send = vi.spyOn(host, "sendCompanionOutbox");
  const ctx = mount(<CompanionTalkView />);
  const conversation = () => host.getState().companionConversations?.[owner];
  await waitFor(() => expect(conversation()?.matterId).toBe("mat-release"));
  act(() => openCompanionNotification(api, companion, {}));
  await waitFor(() => expect(conversation()?.messages.some((msg) => msg.matterId === null)).toBe(true));
  expect(ctx.container.querySelector(".companion-matter-banner")).toBeNull();
  expect(ui.getState()).toMatchObject({
    companionTalkTargets: { [owner]: null, [other]: "another" },
    matterPreview: preview,
  });
  const editor = ctx.container.querySelector(".composer-editor")!;
  fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Main reply" }));
  await waitFor(() => expect(editor.textContent).toBe("Main reply"));
  fireEvent.click(ctx.container.querySelector(".composer .send.morph")!);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![1].matterId).toBeUndefined();
  const url = `ramulus://matter/mat-tablet?companion=${owner}&host=local`;
  expect(normalizeDeepLink({ url })).toEqual({ url });
  const notification = normalizeDeepLink({ url, notificationId: "tablet-alert" });
  expect(notification).toMatchObject({ hostId: "local", companionId: owner });
  act(() => openCompanionNotification(api, companion, notification));
  await waitFor(() => expect(conversation()?.matterId).toBe("mat-tablet"));
  expect(ctx.container.querySelector(".companion-matter-banner")?.textContent).toContain("tablet-e2e-timeout");
  act(() => openCompanionViewTab(api, "matters", { companionId: owner, matterSlug: "release-readiness" }));
  expect(ui.getState().companionTalkTargets[owner]).toBe("mat-tablet");
});

it("matches a legacy message notification only within the owning Companion and Host", async () => {
  const { api, host, ui, companion } = await setup();
  await host.loadCompanionMessages!(owner);
  const conversation = host.getCompanionConversation!(owner)!;
  const message = conversation.messages.find((m) => m.matterId === "mat-tablet")!;
  const record = NotificationRecord.parse({
    id: "alert",
    kind: "companion.message",
    priority: "normal",
    title: companion.name,
    hostId: companion.hostId,
    companionId: owner,
    deepLink: `ramulus://companion/${companion.hostId}/${owner}`,
    groupKey: `companion.message:${owner}:${message.messageId}`,
    createdAt: message.createdAt,
    updatedAt: message.createdAt,
  });
  const state = host.getState();
  const snapshot = vi.spyOn(host, "getState").mockReturnValue({ ...state, notifications: [record] });
  openCompanionNotification(api, companion, { notificationId: record.id });
  expect(ui.getState().companionTalkTargets[owner]).toBe(message.matterId);
  snapshot.mockRestore();
  await host.loadCompanionMessages!(owner, { matterId: "mat-release" });
  expect(host.getCompanionConversation!(owner)!.messages).not.toContainEqual(message);
  const scope = { hostId: companion.hostId, dataEpoch: companion.dataEpoch, grantId: "grant-1" };
  const currentScope = vi.spyOn(host, "scopeForResource").mockReturnValue(scope);
  await host.cache!.putCompanionMessages!(scope, { ...conversation, companionId: owner });
  const filtered = host.getState();
  const alerts = vi.spyOn(host, "getState").mockReturnValue({ ...filtered, notifications: [record] });
  openCompanionNotification(api, companion, { matterId: "mat-release" });
  openCompanionNotification(api, companion, { notificationId: record.id });
  expect(ui.getState().companionTalkTargets[owner]).toBe(message.matterId);
  currentScope.mockReturnValue({ ...scope, grantId: "grant-2" });
  openCompanionNotification(api, companion, { notificationId: record.id });
  expect(ui.getState().companionTalkTargets[owner]).toBeNull();
  currentScope.mockReturnValue(scope);
  alerts.mockReturnValue({ ...filtered, notifications: [{ ...record, hostId: "another-host" }] });
  openCompanionNotification(api, companion, { notificationId: record.id });
  expect(ui.getState().companionTalkTargets[owner]).toBeNull();
  openCompanionNotification(api, companion, { matterSlug: "release-readiness" });
  expect(ui.getState().companionTalkTargets[owner]).toBe("release-readiness");
  openCompanionNotification(api, companion, { deepLink: `ramulus://matter/mat-tablet?companion=${other}` });
  expect(ui.getState().companionTalkTargets[owner]).toBeNull();
});

it("reads the 41st turn directly, refreshes its trace, and recovers from an unavailable log", async () => {
  const { client, host, mount } = await setup();
  const [sample] = await client.turns(owner);
  const history = Array.from({ length: 41 }, (_, i) => ({ ...sample!, turnId: `run-${41 - i}` }));
  const list = vi
    .spyOn(client, "turns")
    .mockImplementation(async (_, opts) => history.slice(0, opts && "limit" in opts ? opts.limit : 40));
  const trace = vi.spyOn(client, "turnTrace").mockResolvedValue({
    turnId: "run-1",
    total: 1,
    hasMore: false,
    entries: [{ type: "text.done", key: "a", text: "An older result", ts: 100 }],
  });
  const tabKey = companionTurnKey(owner, "run-1");
  const ctx = mount(<CompanionTabRender tabKey={tabKey} paneId="p1" hidden />);
  expect(trace).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
  ctx.rerender(<CompanionTabRender tabKey={tabKey} paneId="p1" />);
  const region = await screen.findByRole("region", { name: "Execution trace" });
  await waitFor(() => expect(region.textContent).toContain("An older result"));
  expect(host.getState().companionTurns?.[owner]).toHaveLength(40);
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  const refresh = screen.getByRole("button", { name: "Refresh" });
  trace.mockRejectedValueOnce(new HostRequestError(404, "not_found", "missing"));
  fireEvent.click(refresh);
  expect((await screen.findByRole("alert")).textContent).toContain("couldn’t be found");
  expect(region.textContent).toContain("An older result");
  trace.mockResolvedValueOnce({ turnId: "run-1", total: 0, hasMore: false, entries: [] });
  fireEvent.click(refresh);
  expect(await screen.findByText("No activity was recorded for this turn.")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(refresh);
  await waitFor(() => expect(region.textContent).toContain("An older result"));
  expect(trace.mock.calls.map(([id, turn, opts]) => [id, turn, opts?.offset])).toEqual(
    Array(4).fill([owner, "run-1", 0]),
  );
  expect(list).toHaveBeenCalledOnce();
});

async function messageActions(
  role: "user" | "companion" = "companion",
  {
    fileOnly,
    text = "Keyboard reply\n\nSecond paragraph with [a link](https://example.org).",
  }: {
    fileOnly?: boolean;
    text?: string;
  } = {},
) {
  const { api, client, mount, menu } = await setup("medium-sheet");
  mockTranscriptSize();
  const file = fileOnly && (await client.messages(owner)).messages.flatMap((m) => m.artifacts)[0];
  const message = CompanionPublicMessage.parse({
    messageId: "plain",
    seq: 1,
    companionId: owner,
    hostId: "local",
    turnId: "older",
    role,
    intent: "answer",
    text: fileOnly ? "" : text,
    artifacts: file ? [{ ...file, messageId: "plain", name: "notes.txt", mime: "text/plain" }] : [],
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    createdAt: Date.now(),
  });
  vi.spyOn(client, "messages").mockResolvedValue({
    messages: [message],
    hasMore: false,
    hasNewer: false,
    oldestSeq: 1,
    newestSeq: 1,
  });
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  function Conversation() {
    const overlays = useOverlays();
    menu.mockImplementation(overlays.menu);
    return (
      <>
        <CompanionTalkView />
        <OverlayLayer />
      </>
    );
  }
  const ctx = mount(<Conversation />);
  const toggle = await screen.findByRole("button", { name: "Message actions" });
  const row = toggle.closest("article")!;
  return { api, menu, message, copy, ctx, toggle, row };
}

it("keeps direct reply actions keyboard accessible and restores focus after the actions menu", async () => {
  const { api, copy, message, ctx, row, toggle } = await messageActions();
  const actions = within(row);
  const copyButton = actions.getByRole("button", { name: "Copy" });
  expect(copyButton.tabIndex).toBe(0);
  fireEvent.click(copyButton, { detail: 0 });
  expect(copy).toHaveBeenCalledWith(message.text);
  fireEvent.click(actions.getByRole("button", { name: "Quote reply" }), { detail: 0 });
  expect(ctx.container.querySelector(".companion-quote-bar")?.textContent).toContain("Keyboard reply");

  expect(toggle.tabIndex).toBe(0);
  expect(toggle.getAttribute("aria-haspopup")).toBe("menu");
  toggle.focus();
  fireEvent.click(toggle, { detail: 0 });
  const popup = await screen.findByRole("menu");
  fireEvent.keyDown(popup, { key: "Escape" });
  expect(document.activeElement).toBe(toggle);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(toggle, { detail: 0 });
  fireEvent.click(await screen.findByRole("menuitem", { name: "View activity log" }));
  expect(api.activeKey()).toBe(companionTurnKey(owner, "older"));
});

it.each(["companion", "user"] as const)(
  "opens one %s menu on hold, and selects the pressed paragraph",
  async (role) => {
    const { row, menu } = await messageActions(role);
    const paragraph = row.querySelector("a")!.closest(".md-block")!;
    const point = { pointerType: "touch", isPrimary: true, pointerId: 37, clientX: 31, clientY: 65 };
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(paragraph, point);
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_MS - 1);
      });
      expect(menu).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(menu).toHaveBeenCalledOnce();
      const native = new PointerEvent("contextmenu", { ...point, bubbles: true, cancelable: true });
      expect(fireEvent(paragraph, native)).toBe(false);
      fireEvent.pointerUp(paragraph, point);
      expect(fireEvent.click(paragraph, { detail: 1 })).toBe(false);
      expect(menu).toHaveBeenCalledOnce();
      const popup = within(screen.getByRole("menu"));
      expect(popup.getByRole("menuitem", { name: "Quote reply" })).toBeTruthy();
      expect(popup.getByRole("menuitem", { name: "Copy" })).toBeTruthy();
      fireEvent.click(popup.getByRole("menuitem", { name: "Select text" }));
      expect(window.getSelection()?.toString().trim()).toBe("Second paragraph with a link.");
    } finally {
      window.getSelection()?.removeAllRanges();
      vi.useRealTimers();
    }
  },
);

it("copies the visible reply without its quote header or unresolved web citations", async () => {
  const { row, copy } = await messageActions("companion", {
    text: "> [reply:previous|You] Earlier question\n\nAnswer.\uE200cite\uE202turn0search2\uE201",
  });
  const rightClick = new PointerEvent("contextmenu", {
    pointerType: "mouse",
    button: 2,
    bubbles: true,
    cancelable: true,
  });
  expect(fireEvent(row.querySelector(".companion-msg-bubble")!, rightClick)).toBe(false);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
  expect(copy).toHaveBeenCalledWith("Answer.");
});

it("quotes a file-only message from its attachment menu without opening a preview", async () => {
  const { row, menu, ctx } = await messageActions("user", { fileOnly: true });
  const attachment = within(row).getByRole("button", { name: /Preview.*notes\.txt/ });
  const point = { pointerType: "touch", isPrimary: true, pointerId: 7, clientX: 60, clientY: 80 };
  vi.useFakeTimers();
  try {
    fireEvent.pointerDown(attachment, point);
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    fireEvent.pointerUp(attachment, point);
    expect(fireEvent.click(attachment, { detail: 1 })).toBe(false);
    expect(menu).toHaveBeenCalledOnce();
    const popup = within(screen.getByRole("menu"));
    expect(popup.getByRole("menuitem", { name: /Preview/ })).toBeTruthy();
    fireEvent.click(popup.getByRole("menuitem", { name: "Quote reply" }));
    expect(ctx.container.querySelector(".companion-quote-bar")?.textContent).toContain("notes.txt");
  } finally {
    vi.useRealTimers();
  }
});

it("leaves short taps, scrolling, cancellation, links and existing text selections alone", async () => {
  const { row, menu } = await messageActions();
  const link = row.querySelector("a")!;
  const paragraph = link.closest(".md-block")!;
  const point = { pointerType: "touch", isPrimary: true, pointerId: 11, clientX: 25, clientY: 70 };
  vi.useFakeTimers();
  const waitForHold = () =>
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS + 50);
    });
  try {
    fireEvent.pointerDown(paragraph, point);
    fireEvent.pointerUp(paragraph, point);
    waitForHold();
    fireEvent.pointerDown(paragraph, point);
    fireEvent.pointerMove(paragraph, { ...point, clientY: 90 });
    waitForHold();
    fireEvent.pointerDown(paragraph, point);
    fireEvent.scroll(row);
    waitForHold();
    fireEvent.pointerDown(paragraph, point);
    fireEvent.pointerCancel(paragraph, point);
    waitForHold();
    fireEvent.pointerDown(link, point);
    waitForHold();
    fireEvent.pointerUp(link, point);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    window.getSelection()?.addRange(range);
    fireEvent.pointerDown(paragraph, point);
    waitForHold();
    expect(menu).not.toHaveBeenCalled();
    expect(window.getSelection()?.toString()).toContain("Second paragraph");
  } finally {
    window.getSelection()?.removeAllRanges();
    vi.useRealTimers();
  }
});
