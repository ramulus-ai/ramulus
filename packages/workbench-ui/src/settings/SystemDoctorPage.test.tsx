// @vitest-environment happy-dom
import { createHostStore, type HostClient, HostRequestError } from "@ramulus/client";
import { type NativeCliReport, type NativeInventory, NativeToolId, type SystemDoctorReport } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { I18nProvider, type T } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import * as platformIO from "../platform-io.ts";
import { defaultShortcutPrefs } from "../state/shortcuts.ts";
import { Workbench } from "../Workbench.tsx";
import { searchSettings } from "./registry.ts";
import { type InstallOutcome, useInstallBatch } from "./use-install-batch.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function mountWithClient(client: HostClient, platformOverrides?: Partial<WorkbenchPlatform>, reactStrictMode = false) {
  const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
  const platform: WorkbenchPlatform = { ...webPlatform(), ...platformOverrides };
  const rendered = render(<Workbench store={store} platform={platform} storageKey={null} />, { reactStrictMode });
  return {
    ...rendered,
    store,
    dispose() {
      rendered.unmount();
      store.stop();
    },
  };
}

async function openSystemSettings(page = "环境与诊断") {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
  await vi.dynamicImportSettled();
  const dlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
  const sysBtn = within(dlg).getAllByRole("button", { name: page === "环境与诊断" ? page : /原生 CLI 工具/ })[0];
  if (!sysBtn) throw new Error("Expected Environment & diagnostics nav button");
  fireEvent.click(sysBtn);
  await vi.dynamicImportSettled();
  await within(dlg).findByRole("heading", { name: page }, { timeout: 5_000 });
  return dlg;
}

describe("SystemDoctorPage & Settings › System", () => {
  it("indexes system doctor page and items in Settings search", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    const ctx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };

    for (const [query, id] of [
      ["github", "gh"],
      ["git-delta", "delta"],
      ["adb", "adb"],
      ["ios", "simctl"],
      ["axe", "axe"],
      ["xcode", "devicectl"],
      ["android", "android"],
      ["emulator", "emulator"],
    ] as const) {
      expect(
        searchSettings(query, ctx).some((hit) => hit.page === "nativeCli" && hit.target === `nativeCli.${id}`),
      ).toBe(true);
    }
    for (const [query, id] of [
      ["rg", "rg"],
      ["ripgrep", "rg"],
      ["jq", "jq"],
      ["json", "jq"],
    ] as const) {
      const hits = searchSettings(query, ctx);
      expect(hits.some((hit) => hit.page === "system" && hit.target === `system.${id}`)).toBe(true);
      expect(hits.some((hit) => hit.page === "nativeCli")).toBe(false);
    }
    expect(searchSettings("ffmpeg", ctx).some((h) => h.page === "system")).toBe(true);
    expect(searchSettings("环境医生", ctx).some((h) => h.target === "sys.checks.section")).toBe(true);
    expect(searchSettings("镜像", ctx).some((h) => h.target === "sys.mirror.label")).toBe(true);
    expect(searchSettings("dpapi", ctx).some((h) => h.target === "sys.env.section")).toBe(true);
    expect(searchSettings("诊断包", ctx).some((h) => h.target === "sys.diag.section")).toBe(true);
    expect(searchSettings("命令行", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
    expect(searchSettings("ramulus-computer", ctx).some((h) => h.target === "sys.cli.section")).toBe(true);
  });

  it("selects only available plans, shares prerequisites and reports partial results on the original receipt", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report: NativeCliReport = {
      instance: crypto.randomUUID(),
      batchInstall: true,
      tools: [
        { id: "android", status: "missing", skills: [] },
        { id: "adb", status: "missing", skills: [] },
        { id: "emulator", status: "missing", skills: [] },
        { id: "delta", status: "found", skills: [] },
        { id: "axe", status: "unknown", skills: [] },
      ],
      plans: [
        { id: "android", method: "google", packages: ["android"] },
        { id: "adb", method: "google", packages: ["android", "adb"] },
        { id: "emulator", method: "google", packages: ["android", "emulator"] },
        { id: "androidKit", method: "google", packages: ["android", "adb", "emulator"] },
        { id: "axe", method: "axe", packages: ["axe"] },
      ],
    };
    const perform = vi.fn<NonNullable<HostClient["nativeDevices"]>["perform"]>().mockRejectedValueOnce(Error("lost"));
    const result = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["result"]>()
      .mockImplementationOnce(async (key) => ({
        ...key,
        state: "running",
        installing: "batch",
        items: [
          { id: "android", state: "ok" },
          { id: "adb", state: "running" },
          { id: "emulator", state: "waiting" },
        ],
      }))
      .mockImplementation(async (key) => ({
        ...key,
        state: "manual",
        installing: "batch",
        items: [
          { id: "android", state: "ok" },
          { id: "adb", state: "ok" },
          { id: "emulator", state: "manual" },
        ],
      }));
    const getNativeCliTools = vi.fn(async () => report);
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools,
      nativeDevices: { perform, result, list: vi.fn(), logs: vi.fn(), screen: vi.fn() },
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "批量安装" }));
      expect(within(dlg).queryByText("ripgrep (rg)")).toBeNull();
      expect(within(dlg).queryByText("jq")).toBeNull();
      expect(within(dlg).queryByText("内置随附")).toBeNull();
      const picker = within(await screen.findByRole("dialog", { name: "批量安装" }));
      expect(picker.getAllByRole("checkbox")).toHaveLength(3);
      const cli = picker.getByRole("checkbox", { name: /^Android CLI/ });
      fireEvent.click(picker.getByRole("checkbox", { name: /Debug Bridge/ }));
      fireEvent.click(picker.getByRole("checkbox", { name: /Emulator/ }));
      expect(cli.getAttribute("aria-checked")).toBe("true");
      expect(cli.hasAttribute("disabled")).toBe(true);
      expect(perform).not.toHaveBeenCalled();
      fireEvent.click(picker.getByRole("button", { name: "安装所选（3）" }));
      await within(dlg).findByText("已找到 2 项", {}, { timeout: 3000 });
      expect(within(dlg).getByRole("img", { name: "2 项待配置" })).toBeTruthy();
      expect(within(dlg).getByText("2 项待配置")).toBeTruthy();
      expect(getNativeCliTools).toHaveBeenCalledTimes(1);
      await within(dlg).findByText(/已就绪 2\/3.*Android Emulator/, {}, { timeout: 4000 });
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
      expect(perform).toHaveBeenCalledTimes(1);
      expect(perform.mock.calls[0]?.[0].action).toEqual({
        kind: "install",
        id: "batch",
        packages: ["android", "adb", "emulator"],
      });
      expect(result.mock.calls[0]?.[0].commandId).toBe(perform.mock.calls[0]?.[0].commandId);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("installs only on explicit request, recovers the original receipt and clears the setup reminder", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report: NativeCliReport = {
      instance: "test",
      tools: [
        { id: "android", status: "missing", skills: [] },
        { id: "emulator", status: "missing", skills: [] },
      ],
      plans: [{ id: "androidKit", method: "google", packages: ["android", "emulator"] }],
    };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce(report)
      .mockResolvedValue({ ...report, plans: [], tools: report.tools.map((row) => ({ ...row, status: "found" })) });
    const perform = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["perform"]>()
      .mockRejectedValue(new Error("response lost"));
    const result = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["result"]>()
      .mockImplementation(async (key) => ({ ...key, state: "ok" }));
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools,
      nativeDevices: { list: vi.fn(), screen: vi.fn(), logs: vi.fn(), perform, result },
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      const button = await within(dlg).findByRole("button", { name: "一键补齐 Android 工具" });
      expect(perform).not.toHaveBeenCalled();
      const stableLabel = button.firstElementChild;
      expect(button.getAttribute("aria-busy")).toBe("false");
      fireEvent.click(button);
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(button.firstElementChild).toBe(stableLabel);
      expect(button.hasAttribute("disabled")).toBe(true);
      await within(dlg).findByText("已安装并验证命令。", {}, { timeout: 4000 });
      expect(perform).toHaveBeenCalledTimes(1);
      const input = perform.mock.calls[0]?.[0];
      expect(input?.action).toEqual({ kind: "install", id: "androidKit" });
      expect(result.mock.calls[0]?.[0]).toEqual({ instance: "test", commandId: input?.commandId });
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
      expect(within(dlg).queryByText("2 项待配置")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("resumes an install by its original receipt when Settings reopens without resubmission", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const key = { instance: crypto.randomUUID(), commandId: `c-${crypto.randomUUID()}` };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce({
        instance: key.instance,
        tools: [{ id: "emulator", status: "missing", skills: [] }],
        plans: [{ id: "emulator", method: "sdk", packages: ["emulator"] }],
        installation: { ...key, state: "running", component: "emulator", installing: "androidKit" },
      })
      .mockResolvedValue({ instance: key.instance, tools: [{ id: "emulator", status: "found", skills: [] }] });
    const perform = vi.fn(),
      result = vi.fn().mockResolvedValue({ ...key, state: "ok" });
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools,
      nativeDevices: { list: vi.fn(), logs: vi.fn(), screen: vi.fn(), perform, result },
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText(/正在安装… Android Emulator/);
      expect(within(dlg).getByRole("button", { name: "安装 · Android Emulator" }).hasAttribute("disabled")).toBe(true);
      await within(dlg).findByText("已安装并验证命令。", {}, { timeout: 4000 });
      expect(result.mock.calls[0]?.[0]).toEqual(key);
      expect(perform).not.toHaveBeenCalled();
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("shares tool discovery with the badge, distinguishes SDK and unsupported, and refreshes after setup", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const first: NativeCliReport = {
      tools: [
        { id: "gh", status: "missing", skills: ["ramulus-worktree"] },
        { id: "adb", status: "sdk", skills: ["ramulus-native-cli"] },
        { id: "android", status: "found", skills: [] },
        { id: "simctl", status: "unsupported", skills: [] },
        { id: "devicectl", status: "unsupported", skills: [] },
      ],
    };
    const getNativeCliTools = vi
      .fn<NonNullable<HostClient["getNativeCliTools"]>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValue({
        tools: first.tools.map((tool) => (tool.status === "unsupported" ? tool : { ...tool, status: "found" })),
      });
    const openExternal = vi.fn();
    const writeClipboardText = vi.fn(async () => {});
    const app = mountWithClient({ ...fixture, getNativeCliTools }, { openExternal, device: { writeClipboardText } });
    try {
      expect(getNativeCliTools).not.toHaveBeenCalled();
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText("2 项待配置");
      expect(within(dlg).getByRole("img", { name: "2 项待配置" })).toBeTruthy();
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      expect(within(dlg).getByText(/加入 Host 的 PATH/)).toBeTruthy();
      const pending = within(dlg).getByRole("button", { name: "2 项待配置" });
      fireEvent.click(pending);
      expect(pending.getAttribute("aria-pressed")).toBe("true");
      expect(dlg.querySelectorAll(".native-cli-row")).toHaveLength(2);
      expect(within(dlg).queryByText("仅限 macOS")).toBeNull();
      expect(within(dlg).getByText(/加入 Host 的 PATH/)).toBeTruthy();
      fireEvent.click(pending);
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      fireEvent.click(pending);
      expect(getNativeCliTools).toHaveBeenCalledTimes(1);
      const github = within(dlg).getByRole("group", { name: "GitHub CLI" });
      fireEvent.click(within(github).getByRole("button", { name: "官方下载" }));
      expect(openExternal).toHaveBeenCalledWith("https://cli.github.com/");
      const copy = within(dlg).getByRole("button", { name: "复制命令 · gh auth status" });
      const clipboard = vi.spyOn(platformIO, "copyClientText").mockResolvedValueOnce(false);
      try {
        fireEvent.click(copy);
        await screen.findByText("复制失败");
        expect(document.getSelection()?.toString()).toBe("gh auth status");
        expect(writeClipboardText).not.toHaveBeenCalled();
        fireEvent.click(copy);
        await waitFor(() => expect(copy.dataset.tip).toBe("已复制"));
        expect(writeClipboardText).toHaveBeenCalledWith("gh auth status");
      } finally {
        clipboard.mockRestore();
        document.getSelection()?.removeAllRanges();
      }
      fireEvent.click(within(dlg).getByRole("button", { name: "刷新检测" }));
      await within(dlg).findByText("已找到 3 项");
      expect(within(dlg).getAllByText("仅限 macOS")).toHaveLength(2);
      expect(within(dlg).queryByText("2 项待配置")).toBeNull();
      expect(getNativeCliTools).toHaveBeenCalledTimes(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows discovery placeholders only before the first inventory and keeps devices visible on refresh", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    let finish!: (report: NativeInventory) => void;
    const list = vi.fn(
      () =>
        new Promise<NativeInventory>((resolve) => {
          finish = resolve;
        }),
    );
    const devices = { list, screen: vi.fn(), logs: vi.fn(), perform: vi.fn(), result: vi.fn() };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      const pending = await screen.findByText("正在查找设备…");
      expect(pending.closest('[role="status"]')?.querySelectorAll(".device-entry")).toHaveLength(3);
      expect(app.container.querySelector(".device-message")).toBeNull();
      finish({
        instance: "test",
        devices: [{ id: "android:1:demo", kind: "android", name: "Demo", detail: "demo", state: "ready" }],
        issues: [],
      });
      const phone = await screen.findByRole("button", { name: /^Demo/ });
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(phone.isConnected).toBe(true);
      expect(screen.queryByText("正在查找设备…")).toBeNull();
      finish({ instance: "test", devices: [], issues: [] });
      await screen.findByRole("button", { name: /^连接 Android 真机/ });
      expect(devices.screen).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("guides Android discovery, ignores emulators and leaves an authorized phone closed until selected", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const emulator = {
      id: "android:2:emulator-5554",
      kind: "android",
      name: "Emulator",
      detail: "emulator-5554",
      state: "offline",
    } as const;
    const phone = {
      id: "android:3:demo",
      kind: "android",
      name: "demo",
      detail: "demo",
      state: "unauthorized",
    } as const;
    const inventory = { instance: "test", issues: [] };
    const list = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["list"]>()
      .mockResolvedValueOnce({ ...inventory, devices: [] })
      .mockResolvedValueOnce({ ...inventory, devices: [emulator] })
      .mockResolvedValueOnce({ ...inventory, devices: [emulator, phone] })
      .mockResolvedValue({ ...inventory, devices: [{ ...phone, name: "Pixel", state: "ready" }] });
    const devices = { list, screen: vi.fn(async () => new Blob()), logs: vi.fn(), perform: vi.fn(), result: vi.fn() };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: /^连接 Android 真机/ }));
      const guide = within(await screen.findByRole("dialog", { name: "连接 Android 真机" }));
      expect(guide.getByText(/USB 调试/)).toBeTruthy();
      fireEvent.click(guide.getByRole("button", { name: "无线调试" }));
      expect(guide.getByText(/Android Studio 或 ADB/)).toBeTruthy();
      expect(list).toHaveBeenCalledTimes(1);
      fireEvent.click(guide.getByRole("button", { name: "查找设备" }));
      await guide.findByText(/未发现新设备/);
      fireEvent.click(guide.getByRole("button", { name: "USB 数据线" }));
      expect(guide.queryByText(/未发现新设备/)).toBeNull();
      fireEvent.click(guide.getByRole("button", { name: "查找设备" }));
      const row = await screen.findByRole("button", { name: /^Android 真机.*待授权/ });
      await waitFor(() => expect(document.activeElement === row).toBe(true));
      expect(screen.getByRole("button", { name: /^Emulator.*Android 模拟器/ })).toBeTruthy();
      fireEvent.click(row);
      await screen.findByText(/解锁设备，确认允许/);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      const connected = await screen.findByRole("button", { name: /^Pixel.*已连接.*Android 真机/ });
      await waitFor(() => expect(document.activeElement === connected).toBe(true));
      expect(list).toHaveBeenCalledTimes(4);
      expect(devices.screen).not.toHaveBeenCalled();
      expect(devices.logs).not.toHaveBeenCalled();
      expect(devices.perform).not.toHaveBeenCalled();
      fireEvent.click(connected);
      await waitFor(() => expect(devices.screen).toHaveBeenCalledWith(phone.id, expect.anything(), undefined));
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("guides Apple discovery, ignores other platforms and waits for an explicit screenshot", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const ipad = {
      id: "apple:test",
      kind: "apple",
      name: "Tablet",
      detail: "iPadOS 26.5",
      state: "ready",
      apple: { family: "iPad", model: "iPad Air", capture: true },
    } as const;
    const inventory = {
      instance: "demo",
      issues: [],
      management: true,
      apple: { discovery: "available" as const },
    };
    const unpaired = { ...ipad, state: "unauthorized" as const };
    const paired = { ...unpaired, apple: { ...ipad.apple, developerMode: false } };
    const android = { id: "android:3:demo", kind: "android", name: "Demo", detail: "demo", state: "ready" } as const;
    const list = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["list"]>()
      .mockResolvedValueOnce({ ...inventory, devices: [unpaired] })
      .mockResolvedValueOnce({ ...inventory, devices: [android, unpaired] })
      .mockResolvedValueOnce({ ...inventory, devices: [android, paired] })
      .mockResolvedValue({ ...inventory, devices: [android, ipad] });
    const devices = {
      list,
      screen: vi.fn().mockRejectedValue(new Error("locked")),
      apps: vi.fn().mockResolvedValue({ apps: ["demo.test"] }),
      logs: vi.fn(),
      perform: vi.fn(),
      result: vi.fn(),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: /^连接真机/ }));
      const guide = within(await screen.findByRole("dialog", { name: "连接真机" }));
      fireEvent.click(guide.getByRole("button", { name: "iPhone / iPad" }));
      expect(guide.getByText(/Xcode 中完成配对/)).toBeTruthy();
      fireEvent.click(guide.getByRole("button", { name: "查找设备" }));
      await guide.findByText(/未发现新的 iPhone/);
      fireEvent.click(guide.getByRole("button", { name: "查找设备" }));
      const blocked = await screen.findByRole("button", { name: /^Tablet.*开发者模式未开启/ });
      await waitFor(() => expect(document.activeElement === blocked).toBe(true));
      fireEvent.click(blocked);
      await screen.findByText(/隐私与安全性/);
      expect(screen.queryByRole("button", { name: "截取屏幕" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      const row = await screen.findByRole("button", { name: /^Tablet.*已连接.*iPadOS.*真机/ });
      await waitFor(() => expect(document.activeElement === row).toBe(true));
      fireEvent.click(row);
      await screen.findByText("iPad Air");
      expect(devices.screen).not.toHaveBeenCalled();
      expect(devices.apps).not.toHaveBeenCalled();
      expect(devices.logs).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "截取屏幕" }));
      await screen.findByText(/截图失败/);
      expect(devices.screen).toHaveBeenCalledTimes(1);
      expect(devices.screen).toHaveBeenCalledWith(ipad.id, expect.anything());
      fireEvent.click(screen.getByRole("button", { name: "开发应用" }));
      await screen.findByText("demo.test");
      fireEvent.click(screen.getByRole("button", { name: "更多操作 · demo.test" }));
      await screen.findByRole("menuitem", { name: "卸载应用" });
      expect(screen.queryByRole("menuitem", { name: "强制停止" })).toBeNull();
      expect(devices.perform).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("switches devices from the preview without reloading the list or starting a saved device", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const list = vi.fn<NonNullable<HostClient["nativeDevices"]>["list"]>().mockResolvedValue({
      instance: "test",
      devices: [
        { id: "sim:A", kind: "simulator", name: "Test Phone", detail: "iOS", state: "ready" },
        { id: "avd:B", kind: "avd", name: "Test Tablet", detail: "android-36", state: "stopped" },
      ],
      issues: [],
    });
    const devices = { list, screen: vi.fn(async () => new Blob()), logs: vi.fn(), perform: vi.fn(), result: vi.fn() };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      const phone = await screen.findByRole("button", { name: /^Test Phone/ });
      expect(devices.screen).not.toHaveBeenCalled();
      fireEvent.click(phone);
      const image = await screen.findByAltText("Test Phone");
      expect(screen.queryByRole("button", { name: "沉浸全屏" })).toBeNull();
      Object.defineProperties(image, { naturalWidth: { value: 390 }, naturalHeight: { value: 844 } });
      fireEvent.load(image);
      expect(screen.queryByText("选择一台设备")).toBeNull();
      const toolbar = within(screen.getByRole("region", { name: "Test Phone" }));
      expect(toolbar.getByRole("button", { name: "沉浸全屏" })).toBeTruthy();
      expect(toolbar.getByRole("button", { name: "近期日志" })).toBeTruthy();
      fireEvent.click(toolbar.getByRole("button", { name: /设备列表 · Test Phone · 已连接/ }));
      expect((await screen.findByRole("menuitemradio", { name: /Test Phone/ })).getAttribute("aria-checked")).toBe(
        "true",
      );
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Test Tablet/ }));
      await screen.findByRole("button", { name: "启动" });
      expect(screen.queryByAltText("Test Phone")).toBeNull();
      const switcher = screen.getByRole("button", { name: /设备列表 · Test Tablet · 已关机/ });
      expect(document.activeElement).toBe(switcher);
      fireEvent.click(switcher);
      fireEvent.click(await screen.findByRole("menuitem", { name: "设备列表" }));
      await screen.findByText("选择一台设备");
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Test Tablet/ }));
      expect(list).toHaveBeenCalledTimes(1);
      expect(devices.perform).not.toHaveBeenCalled();
      expect(devices.logs).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("loads user apps on demand, filters locally and confirms removal on the selected device", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const id = "android:4:demo";
    const apps = vi
      .fn()
      .mockResolvedValueOnce({
        apps: ["dev.first", "dev.second"],
        details: [{ id: "dev.second", label: "Demo Book", version: "24" }],
      })
      .mockResolvedValue({ apps: ["dev.first"] });
    const perform = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["perform"]>()
      .mockImplementation(async (key) => ({ ...key, state: "ok" }));
    const devices = {
      list: vi.fn().mockResolvedValue({
        instance: "test",
        management: true,
        issues: [],
        devices: [{ id, kind: "android", name: "Demo", detail: "Demo", state: "ready", avd: "Demo" }],
      }),
      apps,
      installApk: vi.fn(),
      screen: vi.fn(),
      logs: vi.fn(),
      perform,
      result: vi.fn(),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: "更多操作 · Demo" }));
      expect(apps).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("menuitem", { name: "已安装应用" }));
      await screen.findByText("dev.second");
      expect(screen.getByText("Demo Book")).toBeTruthy();
      expect(screen.getByText("构建 24")).toBeTruthy();
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索应用或包名" }), { target: { value: "book" } });
      expect(screen.queryByText("dev.first")).toBeNull();
      expect(devices.screen).not.toHaveBeenCalled();
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索应用或包名" }), { target: { value: "SECOND" } });
      expect(screen.queryByText("dev.first")).toBeNull();
      expect(apps).toHaveBeenCalledTimes(1);
      for (const answer of ["取消", "卸载应用"]) {
        fireEvent.click(await screen.findByRole("button", { name: "更多操作 · dev.second" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "卸载应用" }));
        const confirm = await screen.findByRole("dialog", { name: "卸载应用" });
        expect(confirm.textContent).toContain("dev.second");
        expect(perform).not.toHaveBeenCalled();
        fireEvent.click(within(confirm).getByRole("button", { name: answer }));
      }
      await waitFor(() => expect(apps).toHaveBeenCalledTimes(2));
      expect(perform.mock.calls[0]?.[0].action).toEqual({
        kind: "app",
        id,
        appId: "dev.second",
        operation: "uninstall",
      });
      expect(screen.queryByText("dev.second")).toBeNull();
      expect(devices.screen).not.toHaveBeenCalled();
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索应用或包名" }), { target: { value: "" } });
      devices.screen.mockResolvedValue(new Blob());
      fireEvent.click(await screen.findByRole("button", { name: "打开应用 · dev.first" }));
      await screen.findByAltText("Demo");
      expect(perform.mock.calls[1]?.[0].action).toEqual({ kind: "app", id, appId: "dev.first", operation: "launch" });
      expect(apps).toHaveBeenCalledTimes(2);
      expect(devices.screen).toHaveBeenCalledWith(id, expect.anything(), undefined);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("recovers the original install-and-open receipt and never retries the upload or launches twice", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const id = "android:4:demo";
    const devices = {
      list: vi.fn().mockResolvedValue({
        instance: "test",
        management: true,
        apkLaunch: true,
        issues: [],
        devices: [{ id, kind: "android", name: "Demo", detail: "Demo", state: "ready", avd: "Demo" }],
      }),
      apps: vi.fn().mockResolvedValue({ apps: [] }),
      installApk: vi.fn().mockRejectedValue(new Error("interrupted")),
      screen: vi.fn().mockResolvedValue(new Blob()),
      logs: vi.fn(),
      perform: vi.fn(),
      result: vi.fn().mockImplementation(async (key) => ({ ...key, state: "ok", opened: true })),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: "更多操作 · Demo" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "已安装应用" }));
      await screen.findByRole("button", { name: "安装 APK" });
      const picker = document.querySelector<HTMLInputElement>('.device-apps input[type="file"]');
      if (!picker) throw new Error("missing file picker");
      const file = new File(["data"], "Sample.apk");
      for (const answer of ["取消", "安装 APK"]) {
        fireEvent.change(picker, { target: { files: [file] } });
        const dialog = await screen.findByRole("dialog", { name: "安装 APK" });
        const toggle = within(dialog).getByRole("switch", { name: "安装后打开" });
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        fireEvent.click(toggle);
        expect(devices.installApk).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: answer }));
        await waitFor(() => expect(document.querySelector(".dlg.confirm")).toBeNull());
      }
      await screen.findByAltText("Demo", {}, { timeout: 3000 });
      expect(devices.installApk).toHaveBeenCalledTimes(1);
      const [key, body] = devices.installApk.mock.calls[0] ?? [];
      expect(key).toMatchObject({ instance: "test", id, open: true });
      expect(body).toBe(file);
      expect(devices.result).toHaveBeenCalledWith({ instance: "test", commandId: key.commandId }, expect.anything());
      expect(devices.perform).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
  it("checks a slow cold boot without offering another boot or erase, then resumes the matched AVD", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const saved = { id: "avd:Demo", kind: "avd", name: "Demo", detail: "android-36", state: "stopped" };
    const running = {
      id: "android:2:emulator-5554",
      kind: "android",
      name: "Demo",
      detail: "emulator-5554",
      state: "ready",
      avd: "Demo",
    };
    let booted = false;
    const devices = {
      list: vi.fn().mockImplementation(async () => ({
        instance: "test",
        management: true,
        issues: [],
        devices: [booted ? running : saved],
      })),
      screen: vi.fn(async () => new Blob()),
      logs: vi.fn(),
      perform: vi.fn().mockImplementation(async (key) => ({ ...key, state: "unknown" })),
      result: vi.fn(),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: "更多操作 · Demo" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "冷启动" }));
      const checking = await screen.findByText("正在确认设备状态…");
      const pane = within(checking.closest<HTMLElement>(".device-stage")!);
      expect(pane.queryByRole("button", { name: "启动" })).toBeNull();
      fireEvent.click(pane.getByRole("button", { name: "更多操作" }));
      await screen.findByRole("menuitem", { name: "刷新" });
      expect(screen.queryByRole("menuitem", { name: "清空数据并启动" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "冷启动" })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(pane.getByRole("button", { name: /设备列表 · Demo/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "设备列表" }));
      const row = (await screen.findByRole("button", { name: "更多操作 · Demo" })).closest<HTMLElement>(
        ".device-entry",
      );
      if (!row) throw new Error("missing device");
      expect(within(row).queryByRole("button", { name: /启动/ })).toBeNull();
      fireEvent.click(within(row).getByRole("button", { name: "更多操作 · Demo" }));
      await screen.findByRole("menuitem", { name: "在独立标签页打开" });
      expect(screen.queryByRole("menuitem", { name: "原生 CLI 工具" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "冷启动" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "清空数据并启动" })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(within(row).getByText("Demo"));
      await screen.findByText("正在确认设备状态…");
      booted = true;
      // Let the inventory poll discover the new transport without manual refresh.
      await waitFor(() => expect(devices.screen).toHaveBeenCalled(), { timeout: 5500 });
      await screen.findByAltText("Demo");
      expect(devices.perform).toHaveBeenCalledTimes(1);
      expect(devices.perform.mock.calls[0]?.[0].action).toEqual({ kind: "coldBoot", id: saved.id });
      expect(devices.screen).toHaveBeenCalledWith(running.id, expect.anything(), undefined);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  }, 12000);
  it("manages only the selected emulator from the list and opens logs without a screen read", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    let finishBoot!: () => void;
    const boot = new Promise<void>((resolve) => {
      finishBoot = resolve;
    });
    const perform = vi.fn<NonNullable<HostClient["nativeDevices"]>["perform"]>().mockImplementation(async (key) => {
      if (key.action.kind === "start") await boot;
      return { ...key, state: "ok" };
    });
    const list = vi.fn<NonNullable<HostClient["nativeDevices"]>["list"]>().mockImplementation(async () => ({
      instance: "test",
      issues: [],
      devices: [
        { id: "usb:1", kind: "android", name: "USB phone", detail: "USB", state: "ready" },
        {
          id: "sim:B",
          kind: "simulator",
          name: "Test Tablet",
          detail: "iOS",
          state: perform.mock.lastCall?.[0].action.kind === "stop" ? "stopped" : "ready",
        },
      ],
    }));
    const devices = {
      list,
      screen: vi.fn(async () => new Blob()),
      logs: vi.fn(async () => ({ text: "Test log" })),
      perform,
      result: vi.fn(),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      fireEvent.click(await screen.findByRole("button", { name: "更多操作 · USB phone" }));
      expect(screen.queryByRole("menuitem", { name: "关机" })).toBeNull();
      fireEvent.click(await screen.findByRole("menuitem", { name: "近期日志" }));
      await screen.findByText("Test log");
      expect(devices.logs).toHaveBeenCalledWith("usb:1", expect.anything());
      fireEvent.click(screen.getByRole("button", { name: /设备列表 · USB phone/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "设备列表" }));
      const choices = within((await screen.findByText("Test Tablet")).closest<HTMLElement>(".devices-nav")!);
      for (const answer of ["取消", "关机"]) {
        fireEvent.click(choices.getByRole("button", { name: "更多操作 · Test Tablet" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "关机" }));
        const confirm = await screen.findByRole("dialog", { name: "关机" });
        expect(within(confirm).getByText("Test Tablet")).toBeTruthy();
        expect(perform).not.toHaveBeenCalled();
        await act(async () => {
          fireEvent.click(within(confirm).getByRole("button", { name: answer }));
        });
      }
      const start = await choices.findByRole("button", { name: "启动 · Test Tablet" });
      expect(perform.mock.calls[0]?.[0].action).toEqual({ kind: "stop", id: "sim:B" });
      expect(devices.screen).not.toHaveBeenCalled();
      fireEvent.click(start);
      const starting = await screen.findByText("正在启动…");
      expect(starting.getAttribute("role")).toBe("status");
      expect(starting.closest(".device-boot-screen")?.getAttribute("data-tablet")).toBe("true");
      expect(document.querySelector(".device-input-note")?.getAttribute("aria-hidden")).toBe("true");
      expect(screen.getByRole("button", { name: /设备列表 · Test Tablet · 正在启动/ }).hasAttribute("disabled")).toBe(
        true,
      );
      expect(devices.screen).not.toHaveBeenCalled();
      finishBoot();
      await screen.findByAltText("Test Tablet");
      expect(screen.queryByText("正在启动…")).toBeNull();
      expect(document.querySelector(".device-boot-screen [role=status]")?.textContent).toBe("加载中…");
      expect(perform).toHaveBeenCalledTimes(2);
      expect(perform.mock.calls[1]?.[0].action).toEqual({ kind: "start", id: "sim:B" });
      expect(devices.screen).toHaveBeenCalledWith("sim:B", expect.anything(), undefined);
      expect(devices.logs).toHaveBeenCalledTimes(1);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("rechecks an unidentified emulator before changing profiles and manages a boot without viewing the screen", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const saved = { id: "avd:Demo", kind: "avd", name: "Demo", detail: "android-36", state: "stopped" } as const;
    const external = { ...saved, id: "avd:Tablet", name: "Tablet", avdProfileIssue: "external" as const };
    const adb = {
      id: "android:2:emulator-5554",
      kind: "android",
      name: "emulator-5554",
      detail: "emulator-5554",
    } as const;
    const live = { ...adb, name: saved.name, avd: saved.name, state: "ready" as const };
    const offline = { ...adb, state: "offline" as const };
    let state: "unknown" | "stopped" | "ready" = "unknown";
    let release!: () => void;
    const pauseDiscovery = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    let delay = pauseDiscovery();
    const list = vi.fn<NonNullable<HostClient["nativeDevices"]>["list"]>(async () => {
      await delay;
      return {
        instance: "test",
        management: true,
        avdManager: { images: ["system-images;android-36;default;arm64-v8a"] },
        androidSnapshots: true,
        androidFiles: true,
        issues: [],
        devices: [external, ...(state === "unknown" ? [offline, saved] : [state === "ready" ? live : saved])],
      };
    });
    const perform = vi.fn<NonNullable<HostClient["nativeDevices"]>["perform"]>(async (input) => {
      state = input.action.kind === "stop" ? "stopped" : "ready";
      return { ...input, state: "ok" };
    });
    const devices = {
      list,
      perform,
      result: vi.fn(),
      screen: vi.fn(),
      logs: vi.fn(),
      apps: vi.fn(),
      snapshots: vi.fn().mockResolvedValue({ snapshots: [{ name: "Fresh" }] }),
      files: vi.fn().mockResolvedValue({ files: [{ name: "Demo.txt", size: 10 }] }),
      download: vi.fn(),
      upload: vi.fn(),
      cancelUpload: vi.fn(),
    };
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({ instance: "test", tools: [] }),
      nativeDevices: devices,
    });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      fireEvent.click(await within(dlg).findByRole("button", { name: "移动设备" }));
      await vi.dynamicImportSettled();
      const title = await screen.findByText("选择一台设备");
      const view = within(title.closest<HTMLElement>(".device-workbench")!);
      const nav = within(title.closest<HTMLElement>(".devices-nav")!);
      expect(nav.getByRole("status").textContent).toBe("正在查找设备…");
      expect(nav.getByRole("button", { name: "刷新" }).hasAttribute("disabled")).toBe(true);
      expect(nav.queryByRole("button", { name: /更多操作/ })).toBeNull();
      release();
      await nav.findByText("emulator-5554");
      expect(nav.getByText("选择一台设备")).toBe(title);
      expect(nav.queryByText("正在查找设备…")).toBeNull();
      const more = async (name: string) => {
        fireEvent.click(await view.findByRole("button", { name: `更多操作 · ${name}` }));
        await screen.findByRole("menuitem", { name: "在独立标签页打开" });
        expect(screen.queryByRole("menuitem", { name: "原生 CLI 工具" })).toBeNull();
      };
      expect(nav.queryByRole("button", { name: "原生 CLI 工具" })).toBeNull();
      expect(nav.queryByRole("button", { name: "管理" })).toBeNull();
      expect(nav.queryByRole("button", { name: "新建模拟器" })).toBeNull();
      const copy = vi.spyOn(platformIO, "copyClientText").mockResolvedValueOnce(true);
      try {
        await more("emulator-5554");
        fireEvent.click(screen.getByRole("menuitem", { name: "复制序列号" }));
        expect(copy).toHaveBeenCalledWith("emulator-5554", expect.anything());
      } finally {
        copy.mockRestore();
      }
      await more("Demo");
      expect(screen.getByText(/重新检测 emulator-5554/)).toBeTruthy();
      expect(screen.queryByText("复制设备配置")).toBeNull();
      expect(screen.queryByText("清空数据并启动")).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(list).toHaveBeenCalledTimes(1);
      state = "stopped";
      delay = pauseDiscovery();
      fireEvent.click(nav.getByRole("button", { name: "重新检测 · emulator-5554" }));
      await nav.findByRole("button", { name: "刷新", busy: true });
      expect(nav.getByText("emulator-5554")).toBeTruthy();
      expect(nav.queryByText("正在查找设备…")).toBeNull();
      release();
      await nav.findByRole("button", { name: "新建模拟器" });
      expect(list).toHaveBeenCalledTimes(2);
      expect(perform).not.toHaveBeenCalled();
      await more("Tablet");
      expect(screen.getByText(/自定义目录/)).toBeTruthy();
      expect(screen.queryByText("重命名设备")).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      await more("Demo");
      expect(screen.getByText("复制设备配置")).toBeTruthy();
      expect(screen.getByText("重命名设备")).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "仅启动，不打开画面" }));
      await nav.findByRole("button", { name: "关机 · Demo" });
      expect(perform.mock.calls[0]?.[0].action).toEqual({ kind: "start", id: saved.id });
      for (const [panel, entry] of [
        ["快照", "Fresh"],
        ["设备文件", "Demo.txt"],
      ] as const) {
        await more("Demo");
        expect(screen.getByText("重新启动")).toBeTruthy();
        fireEvent.click(screen.getByRole("menuitem", { name: panel }));
        await view.findByText(entry);
        fireEvent.click(view.getByRole("button", { name: /设备列表 · Demo/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "设备列表" }));
      }
      expect(devices.files).toHaveBeenCalledTimes(1);
      expect(devices.snapshots).toHaveBeenCalledTimes(1);
      fireEvent.click(await view.findByRole("button", { name: "关机 · Demo" }));
      const confirm = await screen.findByRole("dialog", { name: "关机" });
      expect(perform).toHaveBeenCalledTimes(1);
      fireEvent.click(within(confirm).getByRole("button", { name: "关机" }));
      await view.findByRole("button", { name: "启动 · Demo" });
      expect(perform.mock.calls[1]?.[0].action).toEqual({ kind: "stop", id: live.id });
      expect(devices.screen).not.toHaveBeenCalled();
      expect(devices.logs).not.toHaveBeenCalled();
      expect(devices.apps).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("requires a fresh inventory after an unknown outcome and never replays the install", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const perform = vi
      .fn<NonNullable<HostClient["nativeDevices"]>["perform"]>()
      .mockImplementation(async ({ instance, commandId }) => ({
        instance,
        commandId,
        state: "unknown",
      }));
    const app = mountWithClient({
      ...fixture,
      getNativeCliTools: async () => ({
        instance: "host",
        tools: [{ id: "gh", status: "missing", skills: [] }],
        plans: [{ id: "gh", method: "brew", packages: ["gh"] }],
      }),
      nativeDevices: { list: vi.fn(), screen: vi.fn(), logs: vi.fn(), perform, result: vi.fn() },
    });
    try {
      const dlg = within(await openSystemSettings("原生 CLI 工具"));
      const button = await dlg.findByRole("button", { name: "安装 · GitHub CLI" });
      fireEvent.click(button);
      await dlg.findByText(/结果未知/);
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(await dlg.findByRole("button", { name: "刷新检测" }));
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      expect(perform).toHaveBeenCalledTimes(1);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("keeps official links usable on older and restricted Hosts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const getNativeCliTools = vi
      .fn()
      .mockRejectedValueOnce(new HostRequestError(403, "operator_required", "restricted"))
      .mockRejectedValueOnce(new HostRequestError(404, "not_found", "missing"));
    const app = mountWithClient({ ...fixture, getNativeCliTools });
    try {
      const dlg = await openSystemSettings("原生 CLI 工具");
      await within(dlg).findByText(/当前会话无权查看或修改/);
      fireEvent.click(within(dlg).getByRole("button", { name: "刷新检测" }));
      await within(dlg).findByText(/此 Host 暂不支持检测/);
      expect(within(dlg).getAllByRole("button", { name: "官方指南" })).toHaveLength(NativeToolId.options.length);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("runs supported runtimes in parallel, continues after a verified failure and omits healthy or overridden entries", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report = await fixture.getSystemDoctor();
    for (const rt of report.runtimes) {
      rt.status = rt.id === "git" ? "ready" : "missing";
      rt.source = rt.id === "uv" ? "override" : "missing";
      rt.installable = rt.id !== "ffmpeg";
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const install = vi.fn<HostClient["installManagedRuntime"]>(async ({ runtimeId }) => {
      await gate;
      const runtime = report.runtimes.find((row) => row.id === runtimeId)!;
      if (runtimeId === "bun") return { ok: false, message: "fixture failure", runtime };
      runtime.status = "ready";
      return { ok: true, message: "done", runtime };
    });
    const app = mountWithClient({ ...fixture, getSystemDoctor: async () => report, installManagedRuntime: install });
    try {
      const dlg = await openSystemSettings();
      fireEvent.click(await within(dlg).findByRole("button", { name: "批量安装" }));
      const picker = within(await screen.findByRole("dialog", { name: "批量安装" }));
      expect(picker.getAllByRole("checkbox")).toHaveLength(3);
      fireEvent.click(picker.getByRole("button", { name: "全选" }));
      fireEvent.click(picker.getByRole("button", { name: "安装所选（3）" }));
      await within(dlg).findByText("已处理 0/3 · 正在安装 3 项");
      expect(install).toHaveBeenCalledTimes(3);
      expect(dlg.querySelectorAll("[data-runtime] .spin").length).toBeGreaterThanOrEqual(3);
      release();
      await within(dlg).findByText("已就绪 2/3");
      expect(install.mock.calls.map(([request]) => request.runtimeId)).toEqual(["bun", "rg", "jq"]);
      expect(install.mock.calls.every(([request]) => request.ifNeeded)).toBe(true);
      expect(within(dlg).getByText(/fixture failure/)).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("probes the bundled tools once on mount and runs a fresh check on request", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const getSystemDoctor = vi.fn(fixture.getSystemDoctor.bind(fixture));
    const app = mountWithClient({ ...fixture, getSystemDoctor }, undefined, true);
    try {
      const dlg = await openSystemSettings();
      await within(dlg).findByText("v1.8.2");
      expect(getSystemDoctor).toHaveBeenCalledTimes(1);
      fireEvent.click(within(dlg).getByRole("button", { name: "刷新检测" }));
      await waitFor(() => expect(getSystemDoctor).toHaveBeenCalledTimes(2));
      expect(getSystemDoctor).toHaveBeenLastCalledWith(expect.objectContaining({ fresh: true }));
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("loads doctor report, switches mirror preset, installs missing runtime, and displays Windows DPAPI level", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const installSpy = vi.fn(fixture.installManagedRuntime.bind(fixture));
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(signal) {
        const base = await fixture.getSystemDoctor(signal);
        return {
          ...base,
          platform: "win32",
          arch: "x64",
          vaultSecurityLevel: "os_dpapi",
        };
      },
      installManagedRuntime: installSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();

      // Wait for the runtimes and environment facts to render
      await within(dlg).findByText("Windows DPAPI 保护");
      expect(within(dlg).getByText("Electron 内置 Node")).toBeTruthy();
      expect(within(dlg).getByText("120.0 GB")).toBeTruthy();

      for (const id of ["rg", "jq"]) {
        const row = dlg.querySelector<HTMLElement>(`[data-setting="system.${id}"]`)!;
        expect(within(row).getByText("内置随附")).toBeTruthy();
        expect(within(row).queryByText("按需")).toBeNull();
        expect(within(row).getByText(id === "jq" ? "v1.8.2" : "v14.1.1")).toBeTruthy();
        expect(within(row).queryByRole("button", { name: "安装" })).toBeNull();
      }
      for (const id of ["bun", "uv", "rg", "jq", "git", "ffmpeg"]) {
        expect(dlg.querySelector(`[data-runtime="${id}"]`)).not.toBeNull();
      }

      // Switch mirror to China Mirror
      fireEvent.click(within(dlg).getByRole("button", { name: "中国镜像" }));
      expect(localStorage.getItem("ramulus.runtimeMirror")).toBe("cn");

      // Click 1-click Install on missing ffmpeg row
      const ffmpegRow = dlg.querySelector<HTMLElement>('[data-runtime="ffmpeg"]');
      if (!ffmpegRow) throw new Error("Expected ffmpeg runtime row");
      fireEvent.click(within(ffmpegRow).getByRole("button", { name: "一键安装" }));

      await waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith({ runtimeId: "ffmpeg", mirror: "cn" });
        expect(within(ffmpegRow).getByText("就绪")).toBeTruthy();
        expect(within(ffmpegRow).getByText("托管安装")).toBeTruthy();
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows a calm read-only notice on HTTP 403", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      getSystemDoctor: () => Promise.reject(new HostRequestError(403, "operator_required", "Operator required")),
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      await within(dlg).findByText(/当前会话无权查看或修改该 Host 的系统环境/);
      expect(dlg.querySelector(".sys-readonly")).not.toBeNull();
      expect(dlg.querySelector(".sys-error-banner")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows Retry on transient error and recovers on click", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    let attempts = 0;
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(signal): Promise<SystemDoctorReport> {
        attempts++;
        if (attempts === 1) throw new TypeError("Failed to fetch");
        return fixture.getSystemDoctor(signal);
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      const retryBtn = await within(dlg).findByRole("button", { name: "重试" });
      fireEvent.click(retryBtn);
      await within(dlg).findByText("Bun");
      expect(attempts).toBeGreaterThanOrEqual(2);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("exports diagnostics bundle on Desktop with confirmation toast and path summary", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const exportDiagnostics = vi.fn(async () => ({
      savedPath: "/tmp/ramulus-diagnostics-2026.zip",
      filesIncluded: 12,
    }));
    const revealPath = vi.fn();

    const app = mountWithClient(fixture, {
      kind: "desktop",
      revealPath,
      desktop: {
        getPreferences: vi.fn(async () => ({
          closeToTray: true,
          launchAtLogin: false,
          quickEntryShortcut: "Alt+Space",
          updateChannel: "stable" as const,
        })),
        setPreferences: vi.fn(async () => ({
          prefs: {
            closeToTray: true,
            launchAtLogin: false,
            quickEntryShortcut: "Alt+Space",
            updateChannel: "stable" as const,
          },
        })),
        captureScreen: vi.fn(async () => null),
        openQuickEntry: vi.fn(async () => {}),
        exportDiagnostics,
        updater: {
          status: vi.fn(async () => ({
            state: "idle" as const,
            currentVersion: "0.9.0",
            channel: "stable" as const,
          })),
          check: vi.fn(async () => ({
            state: "not_available" as const,
            currentVersion: "0.9.0",
            channel: "stable" as const,
          })),
          install: vi.fn(async () => true),
          onStatus: vi.fn(() => () => {}),
        },
      },
    });
    try {
      const dlg = await openSystemSettings();
      const exportBtn = await within(dlg).findByRole("button", { name: "导出诊断包 (.zip)" });
      fireEvent.click(exportBtn);

      await waitFor(() => expect(exportDiagnostics).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          screen.getAllByText(/已保存至 \/tmp\/ramulus-diagnostics-2026\.zip（共 12 个文件）/).length,
        ).toBeGreaterThan(0),
      );
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("renders CLI & Built-in Capabilities card with built-in-ready guidance and installs/removes CLI cleanly", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const app = mountWithClient(fixture);
    try {
      const dlg = await openSystemSettings();
      const cliSection = await waitFor(() => {
        const el = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
        if (!el) throw new Error("CLI section not mounted yet");
        return el;
      });
      const cliRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus"]');
      const compRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus-computer"]');
      const builtinsRow = cliSection.querySelector<HTMLElement>('[data-cli="builtins"]');
      if (!cliRow || !compRow || !builtinsRow) throw new Error("Expected CLI, Computer, and Builtins rows");

      // Reassuring built-in-ready banner + neutral "Not in PATH" status (no scary warning)
      expect(within(cliSection).getByText("应用内已内置就绪，无需手动安装")).toBeTruthy();
      expect(within(cliRow).getByText("应用内已内置")).toBeTruthy();
      expect(within(cliRow).getByText("未加入 PATH")).toBeTruthy();
      expect(within(compRow).getByText("应用内已内置")).toBeTruthy();
      expect(within(compRow).getByText("未加入 PATH")).toBeTruthy();
      expect(within(builtinsRow).getByText("应用内自动加载")).toBeTruthy();
      // PATH hint stays hidden before install
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).toBeNull();

      // Single unified Install to PATH button installs both ramulus and ramulus-computer
      fireEvent.click(within(cliSection).getByRole("button", { name: "安装到 PATH" }));
      await waitFor(() => {
        expect(within(cliSection).getByText("全局终端命令已就绪")).toBeTruthy();
        expect(within(cliRow).getByText("已加入 PATH")).toBeTruthy();
        expect(within(compRow).getByText("已加入 PATH")).toBeTruthy();
        expect(within(cliSection).getByRole("button", { name: "卸载" })).toBeTruthy();
      });

      fireEvent.click(within(cliSection).getByRole("button", { name: "卸载" }));
      await waitFor(() => {
        expect(within(cliRow).getByText("未加入 PATH")).toBeTruthy();
        expect(within(compRow).getByText("未加入 PATH")).toBeTruthy();
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("uses the selected Host's Nightly commands for diagnostics and clipboard actions", async () => {
    const writeClipboardText = vi.fn(async () => {});
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        if (!base.cli) throw new Error("Expected CLI status in the doctor report");
        return {
          ...base,
          cli: {
            ...base.cli,
            ramulus: { ...base.cli.ramulus, status: "installed", command: "ramulus-nightly" },
            computer: {
              ...base.cli.computer,
              command: "ramulus-computer-nightly",
              status: "installed",
              targetPath: "/tmp/ramulus-nightly/bin/ramulus-computer-nightly",
              resolvedPath: "/tmp/ramulus-nightly/bin/ramulus-computer-nightly",
              managedByRamulus: true,
              onPath: true,
            },
          },
        };
      },
    };

    const app = mountWithClient(client, { device: { writeClipboardText } });
    try {
      const dlg = await openSystemSettings();
      const nightlyComputer = await waitFor(() => {
        const row = dlg.querySelector<HTMLElement>('[data-cli="ramulus-computer-nightly"]');
        if (!row) throw new Error("Nightly Computer command was not displayed");
        return row;
      });
      expect(nightlyComputer.textContent).toContain("ramulus-computer-nightly");
      expect(dlg.querySelector(".sys-cli-banner-copy")?.textContent).toContain("ramulus-computer-nightly");
      expect(dlg.textContent).toContain("ramulus-nightly host status --json");
      fireEvent.click(within(dlg).getByRole("button", { name: "复制 ramulus-nightly doctor" }));
      expect(writeClipboardText).toHaveBeenCalledWith("ramulus-nightly doctor");
      expect(dlg.querySelector('[data-cli="ramulus-computer"]')).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows Step 2 PATH command only after install when installDir is off PATH, and surfaces recovery hint when ramulus-computer is not bundled", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        if (!base.cli) return base;
        return {
          ...base,
          cli: {
            ...base.cli,
            installDirOnPath: false,
            pathHint: 'export PATH="$HOME/.local/bin:$PATH"',
            ramulus: {
              ...base.cli.ramulus,
              status: "installed",
              managedByRamulus: true,
              onPath: false,
            },
            computer: {
              ...base.cli.computer,
              status: "unavailable",
              sourcePath: null,
              onPath: false,
              detail: "Native ramulus-computer driver binary is not bundled in this build",
            },
          },
        };
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      const cliSection = await waitFor(() => {
        const el = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
        if (!el) throw new Error("CLI section not mounted yet");
        return el;
      });
      const cliRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus"]');
      const compRow = cliSection.querySelector<HTMLElement>('[data-cli="ramulus-computer"]');
      if (!cliRow || !compRow) throw new Error("Expected CLI rows");

      expect(within(cliSection).getByText("第 1 步已完成 — 还差将目录加入 shell PATH")).toBeTruthy();
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).not.toBeNull();
      expect(within(cliSection).getByText('export PATH="$HOME/.local/bin:$PATH"')).toBeTruthy();
      expect(within(cliRow).getByText("已写入（待配 PATH）")).toBeTruthy();
      expect(within(compRow).getByText("未内置")).toBeTruthy();
      expect(within(compRow).getByText(/pnpm computer:build/)).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("localizes Host resilience & storage checks, sends fresh=true on Refresh, and passes force=true when repairing runtime errors", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const doctorCalls: Array<{ fresh?: boolean }> = [];
    const installSpy = vi.fn(fixture.installManagedRuntime.bind(fixture));
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const isSignal = opts && typeof (opts as AbortSignal).aborted === "boolean";
        doctorCalls.push({ fresh: !isSignal && Boolean((opts as { fresh?: boolean } | undefined)?.fresh) });
        const base = await fixture.getSystemDoctor(opts);
        return {
          ...base,
          runtimes: base.runtimes.map((rt) =>
            rt.id === "bun" ? { ...rt, status: "error" as const, error: "Self-referencing runtime shim" } : rt,
          ),
          checks: [
            {
              id: "runtime.bun",
              category: "runtime",
              status: "error",
              code: "runtime.error",
              detail: "Self-referencing runtime shim",
              action: "install_runtime",
              runtimeId: "bun",
            },
            {
              id: "host.storage_resilience",
              category: "storage",
              status: "warn",
              code: "host.storage.degraded",
              detail: "corrupt_host_connections(x1): Invalid option",
              action: "refresh",
              runtimeId: null,
            },
            {
              id: "security.vault",
              category: "security",
              status: "ok",
              code: "security.vault.protected",
              detail: "os_keychain",
              action: null,
              runtimeId: null,
            },
            {
              id: "storage.disk_free",
              category: "storage",
              status: "ok",
              code: "storage.disk_ok",
              detail: "120 GB free",
              action: null,
              runtimeId: null,
            },
          ],
        };
      },
      installManagedRuntime: installSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();

      // Localized check titles (never raw dotted "Host.Storage.Degraded")
      await within(dlg).findByText("Host 存储状态降级");
      expect(within(dlg).queryByText("Host.Storage.Degraded")).toBeNull();

      // Repair button on runtime.error passes force: true
      const repairBtn = within(dlg).getByRole("button", { name: "修复 Bun" });
      fireEvent.click(repairBtn);
      await waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith({ runtimeId: "bun", mirror: "official", force: true });
      });

      // Explicit Refresh bypasses Host cache with fresh: true
      const refreshBtn = within(dlg).getAllByRole("button", { name: "刷新检测" })[0];
      if (!refreshBtn) throw new Error("Expected Refresh button");
      fireEvent.click(refreshBtn);
      await waitFor(() => {
        expect(doctorCalls.some((c) => c.fresh === true)).toBe(true);
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("hides Repair on healthy bundled/system runtimes, uses quiet Reinstall only on managed runtimes, and guides PATH precedence without a looping Repair CLI button when shadowed", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      async getSystemDoctor(opts) {
        const base = await fixture.getSystemDoctor(opts);
        return {
          ...base,
          runtimes: base.runtimes.map((rt) =>
            rt.id === "bun"
              ? { ...rt, status: "ready" as const, source: "system" as const, installable: true }
              : rt.id === "uv"
                ? { ...rt, status: "ready" as const, source: "bundled" as const, installable: true }
                : rt.id === "rg"
                  ? { ...rt, status: "ready" as const, source: "managed" as const, installable: true }
                  : rt,
          ),
          cli: base.cli
            ? {
                ...base.cli,
                installDirOnPath: true,
                pathHint: 'export PATH="$HOME/.local/bin:$PATH"',
                ramulus: {
                  ...base.cli.ramulus,
                  status: "shadowed",
                  managedByRamulus: true,
                  resolvedPath: "/usr/local/bin/ramulus",
                  detail: "Shadowed by /usr/local/bin/ramulus earlier on PATH",
                },
              }
            : undefined,
          checks: [
            ...base.checks.filter((c) => c.id !== "cli.ramulus"),
            {
              id: "cli.ramulus",
              category: "cli",
              status: "warn",
              code: "cli_shadowed",
              detail: "Shadowed by /usr/local/bin/ramulus earlier on PATH",
              action: null,
              runtimeId: null,
            },
          ],
        };
      },
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSystemSettings();
      await within(dlg).findByText("PATH 中存在更高优先级的同名命令");

      // Healthy system (bun) and bundled (uv) runtimes show NO Repair / Reinstall button at all
      const bunRow = dlg.querySelector<HTMLElement>('[data-runtime="bun"]');
      const uvRow = dlg.querySelector<HTMLElement>('[data-runtime="uv"]');
      const rgRow = dlg.querySelector<HTMLElement>('[data-runtime="rg"]');
      if (!bunRow || !uvRow || !rgRow) throw new Error("Expected bun, uv, and rg rows");

      expect(within(bunRow).queryByRole("button")).toBeNull();
      expect(within(uvRow).queryByRole("button")).toBeNull();

      // Healthy managed runtime (rg) shows quiet "重新安装" instead of scary "修复"
      expect(within(rgRow).getByRole("button", { name: "重新安装" })).toBeTruthy();
      expect(within(rgRow).queryByRole("button", { name: "修复" })).toBeNull();

      // Shadowed CLI shows actionable PATH precedence hint, NEVER a looping "修复 CLI" button
      const cliSection = dlg.querySelector<HTMLElement>('[data-setting="sys.cli.section"]');
      if (!cliSection) throw new Error("Expected CLI section");
      expect(within(cliSection).getByText("PATH 被遮蔽")).toBeTruthy();
      expect(within(cliSection).queryByRole("button", { name: "修复 CLI" })).toBeNull();
      expect(cliSection.querySelector('[data-cli-path-hint="true"]')).not.toBeNull();
      expect(within(cliSection).getByText('export PATH="$HOME/.local/bin:$PATH"')).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });
});

describe("parallel installation", () => {
  const items = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  function mountBatch() {
    const i18n = createI18n("zh-CN");
    return renderHook((scope: object | null) => useInstallBatch(scope), {
      initialProps: { host: "a" },
      wrapper: ({ children }) => <I18nProvider i18n={i18n}>{children}</I18nProvider>,
    });
  }
  it("limits concurrency, refills after a failure and drains admitted work on an unknown outcome", async () => {
    const { result } = mountBatch();
    const release = new Map<string, (outcome: InstallOutcome) => void>();
    const start = vi.fn(({ id }: { id: string }) => new Promise<InstallOutcome>((resolve) => release.set(id, resolve)));
    let done!: ReturnType<typeof result.current.run>;
    act(() => {
      done = result.current.run(items, start);
    });
    expect([...release.keys()]).toEqual(["a", "b", "c"]);
    await act(async () => {
      release.get("b")!("failed");
    });
    expect([...release.keys()]).toEqual(["a", "b", "c", "d"]);
    await act(async () => {
      release.get("d")!("stop");
    });
    expect(result.current.busy).toBe(true);
    await act(async () => {
      release.get("a")!("ready");
      release.get("c")!("ready");
      expect(await done).toEqual({ done: 2, total: 5 });
    });
    expect(start).toHaveBeenCalledTimes(4);
    expect(result.current.busy).toBe(false);
  });
  it("discards the old queue when the operator switches Host", async () => {
    const { result, rerender } = mountBatch();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = vi.fn(async () => {
      await gate;
      return "ready" as const;
    });
    let done!: ReturnType<typeof result.current.run>;
    act(() => {
      done = result.current.run(items, start);
    });
    rerender({ host: "b" });
    await act(async () => {
      release();
      expect(await done).toBeUndefined();
    });
    expect(start).toHaveBeenCalledTimes(3);
    expect(result.current.busy).toBe(false);
    expect(result.current.progress).toBeUndefined();
  });
});
