// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n, type Locale, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { hydrateFileSession, resetFileSessionsForTest, setFileDraft } from "../workbench/model/file-sessions.ts";
import { AboutPage } from "./AboutPage.tsx";

afterEach(() => {
  cleanup();
  resetFileSessionsForTest();
  vi.restoreAllMocks();
});

function AboutHarness({ locale, platform }: { locale: Locale; platform: WorkbenchPlatform }) {
  const i18n = createI18n(locale);
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(rawClient, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      rawClient.dispose();
    };
  }, [rawClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <AboutPage />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={store}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>
  );
}

describe("AboutPage official cross-links", () => {
  it("keeps a deferred release actionable and opens the notes for the waiting build", () => {
    const openExternal = vi.fn();
    const apply = vi.fn();
    const status = {
      state: "ready" as const,
      deferred: true,
      release: { version: "1.5.2-beta.3", summary: "Restore reconnect", important: true },
    };
    const webUpdates = { getState: () => status, subscribe: () => () => {}, check: vi.fn(), defer: vi.fn(), apply };
    render(<AboutHarness locale="en" platform={{ ...webPlatform(), openExternal, webUpdates }} />);
    expect(screen.getByText("Restore reconnect")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/ramulus-ai/ramulus/releases/tag/v1.5.2-beta.3");
    act(() => {
      hydrateFileSession("ws", { path: "draft", text: "", version: "1", size: 0, truncated: false });
      setFileDraft("ws", "draft", "unsaved");
    });
    expect(screen.getByText("Save your file edits before updating.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(apply).not.toHaveBeenCalled();
    act(() => setFileDraft("ws", "draft", ""));
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(apply).toHaveBeenCalledOnce();
  });

  it("opens canonical ramulus.dev, docs, cloud, ramulus.app, GitHub, and legal links in English", () => {
    const openExternal = vi.fn();
    render(<AboutHarness locale="en" platform={{ ...webPlatform(), kind: "desktop", openExternal }} />);

    fireEvent.click(screen.getByRole("button", { name: /Official website.*ramulus\.dev/i }));
    fireEvent.click(screen.getByRole("button", { name: /Documentation.*ramulus\.dev\/docs/i }));
    fireEvent.click(screen.getByRole("button", { name: /Ramulus Cloud.*ramulus\.dev\/cloud/i }));
    fireEvent.click(screen.getByRole("button", { name: /Web workbench.*ramulus\.app/i }));
    fireEvent.click(screen.getByRole("button", { name: /GitHub.*github\.com/i }));
    fireEvent.click(screen.getByRole("button", { name: "Security" }));
    fireEvent.click(screen.getByRole("button", { name: "Privacy" }));
    fireEvent.click(screen.getByRole("button", { name: "Terms" }));

    expect(openExternal).toHaveBeenNthCalledWith(1, "https://ramulus.dev");
    expect(openExternal).toHaveBeenNthCalledWith(2, "https://ramulus.dev/docs/");
    expect(openExternal).toHaveBeenNthCalledWith(3, "https://ramulus.dev/cloud/");
    expect(openExternal).toHaveBeenNthCalledWith(4, "https://ramulus.app");
    expect(openExternal).toHaveBeenNthCalledWith(5, "https://github.com/ramulus-ai/ramulus");
    expect(openExternal).toHaveBeenNthCalledWith(6, "https://ramulus.dev/security/");
    expect(openExternal).toHaveBeenNthCalledWith(7, "https://ramulus.dev/privacy/");
    expect(openExternal).toHaveBeenNthCalledWith(8, "https://ramulus.dev/terms/");
  });

  it("localizes ramulus.dev links for Simplified Chinese", () => {
    const openExternal = vi.fn();
    render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "desktop", openExternal }} />);

    fireEvent.click(screen.getByRole("button", { name: /官方网站.*ramulus\.dev/i }));
    fireEvent.click(screen.getByRole("button", { name: /文档.*ramulus\.dev\/docs/i }));
    fireEvent.click(screen.getByRole("button", { name: /Ramulus 云服务.*ramulus\.dev\/cloud/i }));
    fireEvent.click(screen.getByRole("button", { name: "安全说明" }));

    expect(openExternal).toHaveBeenNthCalledWith(1, "https://ramulus.dev/zh-CN/");
    expect(openExternal).toHaveBeenNthCalledWith(2, "https://ramulus.dev/zh-CN/docs/");
    expect(openExternal).toHaveBeenNthCalledWith(3, "https://ramulus.dev/zh-CN/cloud/");
    expect(openExternal).toHaveBeenNthCalledWith(4, "https://ramulus.dev/zh-CN/security/");
  });
});
