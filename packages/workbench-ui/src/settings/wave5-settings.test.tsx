// @vitest-environment happy-dom
import { createHostStore, type HostClient, HostRequestError, type HostState } from "@ramulus/client";
import {
  type CloudSttTestRequest,
  getCloudSttPreset,
  KOKORO_EN_TTS_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  LOCAL_STT_MODELS,
  QWEN_TTS_MODEL_ID,
  type VoiceConfigUpdate,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { I18nProvider, type T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { defaultShortcutPrefs } from "../state/shortcuts.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";
import { searchSettings } from "./registry.ts";
import { VoiceVocabulary } from "./VoiceVocabulary.tsx";

// Load the same lazy surfaces before timed interaction assertions, even on a cold disk.
beforeAll(async () => {
  await Promise.all([
    preloadSettings(),
    import("./VoiceSettingsPage.tsx"),
    import("./UsagePage.tsx"),
    import("./DataPage.tsx"),
    import("./AboutPage.tsx"),
  ]);
}, 30_000);

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function mountWithClient(client: HostClient) {
  const store = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
  const rendered = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
  return {
    ...rendered,
    store,
    dispose() {
      rendered.unmount();
      store.stop();
    },
  };
}

function mountWithHostClients(clients: Record<string, HostClient>) {
  const base = createHostStore(Object.values(clients)[0]!, { reconnectDelayMs: 50, treeCacheKey: null });
  const sources = Object.keys(clients).map(
    (key) =>
      ({
        key,
        reference: key,
        host: null,
        name: `Host ${key.slice(-1).toUpperCase()}`,
        local: false,
        enabled: true,
        path: null,
        observations: [],
        observedAt: Date.now(),
        capabilities: ["operate"],
        authorization: { device: "Tablet", expiresAt: Date.now() + 60_000, scope: "full", workspaces: 1 },
        paths: [],
        mode: "auto",
        connection: "live",
        error: null,
      }) as unknown as NonNullable<HostState["hostSources"]>[number],
  );
  let state = { ...base.getState(), hostSources: sources };
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  Object.assign(base, {
    getState: () => state,
    subscribe,
    subscribeTree: subscribe,
    directory: { clientForHost: (key: string) => clients[key] },
  });
  state = { ...state, hostSources: sources };
  const rendered = render(<Workbench store={base} platform={webPlatform()} storageKey={null} />);
  return {
    ...rendered,
    store: base,
    dispose() {
      listeners.clear();
      rendered.unmount();
      base.stop();
    },
  };
}

async function createCloudFixtureClient(options: { mode?: "local" | "cloud"; savedKey?: string } = {}) {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const baseStatus = await fixture.getVoiceStatus!();
  const preset = "openai" as const;
  const presetDef = getCloudSttPreset(preset);
  let config: typeof baseStatus.config = {
    ...baseStatus.config,
    sttProvider: options.mode === "cloud" ? ("cloud_api" as const) : ("auto" as const),
    cloudStt: { preset, fallbackToLocal: true, presets: {} },
  };
  let key = options.savedKey ?? "";
  const getVoiceStatus = vi.fn(async () => ({
    ...baseStatus,
    config,
    cloudStt: {
      supported: true as const,
      configured: Boolean(key),
      ready: Boolean(key && presetDef.defaultBaseUrl && presetDef.defaultModel),
      apiKeyHint: key ? "sk-…9999" : null,
      appIdConfigured: false,
      configuredPresets: key ? [preset] : [],
      effectivePreset: preset,
      effectiveBaseUrl: config.cloudStt.presets?.[preset]?.baseUrl ?? presetDef.defaultBaseUrl,
      effectiveModel: config.cloudStt.presets?.[preset]?.model ?? presetDef.defaultModel,
    },
  }));
  const updateVoiceConfig = vi.fn(async (patch: VoiceConfigUpdate) => {
    config = {
      ...config,
      ...(patch.sttProvider ? { sttProvider: patch.sttProvider } : {}),
      ...(patch.cloudStt
        ? {
            cloudStt: {
              ...config.cloudStt,
              preset: patch.cloudStt.preset ?? config.cloudStt.preset,
              fallbackToLocal: patch.cloudStt.fallbackToLocal ?? config.cloudStt.fallbackToLocal,
              presets: { ...config.cloudStt.presets, ...patch.cloudStt.presets },
            },
          }
        : {}),
    };
    if (patch.cloudSttApiKey !== undefined) key = patch.cloudSttApiKey ?? "";
    return config;
  });
  const testCloudStt = vi.fn(async (input?: CloudSttTestRequest) => ({
    ok: true,
    latencyMs: 42,
    preset: input?.preset ?? preset,
    model: input?.model ?? presetDef.defaultModel,
    code: "200",
    message: "Connected",
    detail: "Synthetic connection diagnostic",
  }));
  return {
    fixture,
    client: { ...fixture, getVoiceStatus, updateVoiceConfig, testCloudStt } as HostClient,
    getVoiceStatus,
    updateVoiceConfig,
    testCloudStt,
  };
}

function installFakePcmAudioContext() {
  let processor: {
    onaudioprocess: ((event: { inputBuffer: { getChannelData: (channel: number) => Float32Array } }) => void) | null;
    connect: () => void;
    disconnect: () => void;
  } | null = null;

  class FakeAudioContext {
    sampleRate = 16_000;
    state: AudioContextState = "running";
    destination = {};
    constructor() {
      processor = {
        onaudioprocess: null,
        connect: () => {},
        disconnect: () => {},
      };
    }
    createMediaStreamSource() {
      return processor;
    }
    createScriptProcessor() {
      return processor;
    }
    createGain() {
      return { gain: { value: 0 }, connect: () => {}, disconnect: () => {} };
    }
    addEventListener() {}
    removeEventListener() {}
    resume() {
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }

  Object.defineProperty(window, "AudioContext", { value: FakeAudioContext, configurable: true });
  return {
    pushAudio() {
      const input = new Float32Array(4096).fill(0.2);
      processor?.onaudioprocess?.({ inputBuffer: { getChannelData: () => input } });
    },
  };
}

async function openSettingsPage(navLabel: string, headingLabel = navLabel) {
  fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
  const dlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 4000 });
  const btn = within(dlg).getAllByRole("button", { name: navLabel })[0];
  if (!btn) throw new Error(`Expected settings nav button ${navLabel}`);
  fireEvent.click(btn);
  await vi.dynamicImportSettled();
  await within(dlg).findByRole("heading", { name: headingLabel });
  return dlg;
}

async function editVocabulary() {
  const dlg = await openSettingsPage("语音与朗读");
  const edit = await within(dlg).findByText("编辑词表");
  const group = edit.closest<HTMLElement>('[data-setting="voice.terms"]')!;
  fireEvent.click(group.querySelector("summary")!);
  fireEvent.click(edit);
  return within(group);
}

describe("Wave 5 Settings Pages (Voice, Usage, Data Portability & About)", () => {
  it("reveals the selected usage tab when the tablet header narrows without changing pages", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const width = window.innerWidth;
    const observers = new Map<ResizeObserver, ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          this.callback = callback;
        }
        private callback: ResizeObserverCallback;
        override observe(target: Element) {
          if (target.matches(".set-tabs")) observers.set(this, this.callback);
          super.observe(target);
        }
        override disconnect() {
          observers.delete(this);
          super.disconnect();
        }
      },
    );
    const resize = (value: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value });
      window.dispatchEvent(new Event("resize"));
    };
    const app = mountWithClient(fixture);
    try {
      const dlg = await openSettingsPage("用量与预算");
      await act(async () => resize(820));
      const tabs = await waitFor(() => {
        const nav = dlg.querySelector<HTMLElement>(".set-tabs");
        if (!nav) throw new Error("Expected the tablet tab strip");
        return nav;
      });
      const current = within(tabs).getByRole("button", { name: "用量与预算", current: "page" });
      const reveal = vi.spyOn(current, "scrollIntoView");
      vi.spyOn(tabs, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 0, 400, 36));
      const bounds = vi.spyOn(current, "getBoundingClientRect").mockReturnValue(new DOMRect(520, 0, 130, 30));
      const notify = () => {
        for (const [observer, callback] of observers) callback([], observer);
      };
      notify();
      expect(reveal).toHaveBeenCalledTimes(1);
      bounds.mockReturnValue(new DOMRect(300, 0, 130, 30));
      notify();
      expect(reveal).toHaveBeenCalledTimes(1);
      await act(async () => resize(390));
      await waitFor(() => expect(observers.size).toBe(0));
    } finally {
      app.dispose();
      fixture.dispose();
      vi.unstubAllGlobals();
      resize(width);
    }
  });

  it("defers the operator inventory on paired Hosts until the tools page opens", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const getNativeCliTools = vi.fn().mockRejectedValue(new HostRequestError(403, "operator_required", "restricted"));
    const app = mountWithHostClients({ a: { ...fixture, getNativeCliTools } });
    try {
      const dlg = await openSettingsPage("账号与模型");
      expect(getNativeCliTools).not.toHaveBeenCalled();
      fireEvent.click(within(dlg).getAllByRole("button", { name: /原生 CLI 工具/ })[0]!);
      await vi.dynamicImportSettled();
      await within(dlg).findByText(/当前会话无权查看或修改/);
      expect(getNativeCliTools).toHaveBeenCalledTimes(1);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("indexes Voice, Usage, Data Portability and About in Settings search", () => {
    const i18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(i18n, key, values);
    const ctx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };

    expect(searchSettings("x-asr", ctx).some((h) => h.page === "voice")).toBe(true);
    expect(searchSettings("朗读", ctx).some((h) => h.target === "voice.ttsSection")).toBe(true);
    expect(searchSettings("个性化", ctx)).toHaveLength(0);
    expect(searchSettings("预算", ctx).some((h) => h.page === "usage")).toBe(true);
    expect(searchSettings("chatgpt", ctx).some((h) => h.target === "data.importTitle")).toBe(true);
    expect(searchSettings("加密备份", ctx).some((h) => h.target === "data.backupExportTitle")).toBe(true);
    expect(searchSettings("更新日志", ctx).some((h) => h.page === "about" && h.target === "about.changelogTitle")).toBe(
      true,
    );
    for (const platform of ["desktop", "web", "mobile"] as const) {
      const hits = searchSettings("软件更新", { ...ctx, platform, isTouch: platform === "web" });
      expect(hits.some((h) => h.page === "about" && h.target === "set.desktop.updates")).toBe(true);
    }
  });

  it("keeps a failed vocabulary draft editable and returns to the updated table on retry", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const update = vi.fn(fixture.updateVoiceConfig!.bind(fixture)).mockRejectedValueOnce(new Error("Save failed"));
    const app = mountWithClient({ ...fixture, updateVoiceConfig: update });
    try {
      const vocab = await editVocabulary();
      const draft = "拉姆";
      fireEvent.change(vocab.getByRole("textbox", { name: "读音 1" }), { target: { value: draft } });
      const save = vocab.getByRole("button", { name: "保存" });
      fireEvent.click(save);
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
      expect((vocab.getByRole("textbox", { name: "读音 1" }) as HTMLInputElement).value).toBe(draft);
      expect(vocab.queryByRole("table")).toBeNull();
      fireEvent.click(save);
      const table = await vocab.findByRole("table");
      expect(within(table).getByRole("cell", { name: "Ramulus" })).toBeTruthy();
      expect(table.textContent).toContain("拉姆");
      expect(vocab.queryByRole("textbox")).toBeNull();
      expect(vocab.queryByText("已保存")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("preserves edits made while an earlier vocabulary save is in flight", async () => {
    let finishSave!: (success: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finishSave = resolve;
    });
    const save = vi.fn(() => pending);
    const i18n = createI18n("zh-CN");
    const view = (term: string) => (
      <I18nProvider i18n={i18n}>
        <VoiceVocabulary terms={[{ term }]} disabled={false} extended browserOnly={false} save={save} />
      </I18nProvider>
    );
    const { container, rerender } = render(view("Original"));
    fireEvent.click(container.querySelector("summary")!);
    fireEvent.click(screen.getByRole("button", { name: "编辑词表" }));
    const input = screen.getByRole("textbox", { name: "词条 1" });
    fireEvent.change(input, { target: { value: "Submitted" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(save).toHaveBeenCalledWith([{ term: "Submitted" }]);
    fireEvent.change(input, { target: { value: "New draft" } });
    rerender(view("Submitted"));
    await act(async () => finishSave(true));
    expect((screen.getByRole("textbox", { name: "词条 1" }) as HTMLInputElement).value).toBe("New draft");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps the vocabulary input available after saving an empty list", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const status = await fixture.getVoiceStatus!();
    const update = vi.fn(fixture.updateVoiceConfig!.bind(fixture));
    const app = mountWithClient({
      ...fixture,
      getVoiceStatus: async () => ({ ...status, config: { ...status.config, terms: [{ term: "Only" }] } }),
      updateVoiceConfig: update,
    });
    try {
      const vocab = await editVocabulary();
      fireEvent.click(vocab.getByRole("button", { name: "移除词条 1" }));
      fireEvent.click(vocab.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(update).toHaveBeenCalledWith({ terms: [] }));
      expect(vocab.getByRole("button", { name: "添加词条" })).toBeTruthy();
      fireEvent.click(vocab.getByRole("button", { name: "添加词条" }));
      const input = vocab.getByRole("textbox", { name: "词条 1" }) as HTMLInputElement;
      expect(input.value).toBe("");
      expect(input.disabled).toBe(false);
      expect(vocab.queryByRole("table")).toBeNull();
      fireEvent.change(input, { target: { value: "New term" } });
      expect(vocab.getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(false);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("downloads selected recognition and read-aloud models together without selecting installed packs", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const stt = vi.fn(fixture.downloadVoiceModel!.bind(fixture));
    const tts = vi.fn(fixture.downloadTtsModel!.bind(fixture));
    const app = mountWithClient({ ...fixture, downloadVoiceModel: stt, downloadTtsModel: tts });
    try {
      const dlg = await openSettingsPage("语音与朗读");
      fireEvent.click(await within(dlg).findByRole("button", { name: "批量下载" }));
      const picker = within(await screen.findByRole("dialog", { name: "批量下载" }));
      expect(picker.queryByText(/SenseVoice/)).toBeNull();
      act(() => {
        picker.getByRole("checkbox", { name: /X-ASR/ }).click();
        picker.getByRole("checkbox", { name: /Kokoro v1.0/ }).click();
      });
      fireEvent.click(picker.getByRole("button", { name: "下载所选（2）" }));
      await waitFor(() => expect(stt).toHaveBeenCalledTimes(1));
      expect(tts).toHaveBeenCalledTimes(1);
      expect(stt.mock.calls[0]?.[0]).toBe("x-asr-160ms");
      expect(tts.mock.calls[0]?.[0]).toBe(KOKORO_EN_TTS_MODEL_ID);
      expect(tts.mock.calls[0]?.[3]).toEqual({ background: true });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("renders TTS engine cards & all offline STT models in VoiceSettingsPage and handles mirror, download, set-active & delete", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (
      !fixture.updateVoiceConfig ||
      !fixture.downloadVoiceModel ||
      !fixture.deleteVoiceModel ||
      !fixture.downloadTtsModel
    ) {
      throw new Error("Expected voice methods on fixture client");
    }
    const updateSpy = vi.fn(fixture.updateVoiceConfig.bind(fixture));
    const downloadSpy = vi.fn(fixture.downloadVoiceModel.bind(fixture));
    const deleteSpy = vi.fn(fixture.deleteVoiceModel.bind(fixture));
    const downloadTtsSpy = vi.fn(fixture.downloadTtsModel.bind(fixture));
    const client: HostClient = {
      ...fixture,
      updateVoiceConfig: updateSpy,
      downloadVoiceModel: downloadSpy,
      deleteVoiceModel: deleteSpy,
      downloadTtsModel: downloadTtsSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");

      // Sherpa runtime badge and all LOCAL_STT_MODELS render
      await within(dlg).findByText(/离线语音引擎就绪/);
      for (const spec of LOCAL_STT_MODELS) {
        expect(dlg.querySelector(`[data-voice-model="${spec.id}"]`)).not.toBeNull();
      }

      const group = dlg.querySelector<HTMLElement>('[data-setting="voice.terms"]')!;
      // Collapsed vocabulary summary intentionally has no redundant gray helper line.
      expect(group.querySelector(".voice-vocab-summary-sub")).toBeNull();
      fireEvent.click(group.querySelector("summary")!);
      expect(group.querySelector(".voice-vocab-hint")).toBeNull();
      expect(within(group).getByText("TypeScript")).toBeTruthy();
      expect(within(group).getByRole("columnheader", { name: "词条" })).toBeTruthy();
      expect(within(group).getByRole("columnheader", { name: "听写别名" })).toBeTruthy();
      expect(within(group).getByRole("columnheader", { name: "读音" })).toBeTruthy();
      expect(group.querySelectorAll(".voice-term-table tbody tr").length).toBeGreaterThan(1);
      const terms = group.querySelector<HTMLElement>(".voice-term-table-wrap")!;
      terms.scrollTop = 17;
      fireEvent.scroll(terms);
      expect(terms.querySelector("tbody")!.style.clipPath).toBe("inset(17px 0 0)");
      fireEvent.click(within(group).getByRole("button", { name: "编辑词表" }));
      const firstTerm = within(group).getByRole("textbox", { name: "词条 1" });
      const secondTerm = within(group).getByRole("textbox", { name: "词条 2" });
      const saveButton = within(group).getByRole("button", { name: "保存" });
      expect((saveButton as HTMLButtonElement).disabled).toBe(true);
      const firstPronunciation = within(group).getByRole("textbox", { name: "读音 1" });
      fireEvent.change(firstPronunciation, { target: { value: "x".repeat(65) } });
      await waitFor(() => {
        expect(firstPronunciation.getAttribute("aria-invalid")).toBe("true");
        expect(within(group).getByText("读法最多可包含 64 个字符。")).toBeTruthy();
        expect((saveButton as HTMLButtonElement).disabled).toBe(true);
      });
      fireEvent.change(firstPronunciation, { target: { value: "Voice term" } });
      fireEvent.change(firstTerm, { target: { value: "VoiceTermA" } });
      fireEvent.change(secondTerm, { target: { value: "voiceterma" } });
      await waitFor(() => {
        expect(firstTerm.getAttribute("aria-invalid")).toBe("false");
        expect(secondTerm.getAttribute("aria-invalid")).toBe("true");
        expect(within(group).getByText("词条不能重复。")).toBeTruthy();
      });
      fireEvent.change(firstTerm, { target: { value: "VoiceTermTest" } });
      fireEvent.change(secondTerm, { target: { value: "Workbench2" } });
      fireEvent.change(within(group).getByRole("textbox", { name: "听写别名 1" }), {
        target: { value: "偷坑, deep sick" },
      });
      fireEvent.change(within(group).getByRole("textbox", { name: "读音 1" }), { target: { value: "Voice term" } });
      fireEvent.click(within(group).getByRole("button", { name: "保存" }));
      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            terms: expect.arrayContaining([
              { term: "VoiceTermTest", aliases: ["偷坑", "deep sick"], pronunciation: "Voice term" },
            ]),
          }),
        ),
      );
      expect((await within(group).findByRole("table")).textContent).toContain("OMP");
      expect(within(group).queryByRole("textbox")).toBeNull();
      const localProvider = within(dlg).getByRole("button", { name: /本地离线神经 TTS/ });
      expect(localProvider.getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => {
        const cards = [...dlg.querySelectorAll<HTMLElement>("[data-voice-tts-model]")];
        expect(cards[0]?.dataset.voiceTtsModel).toBe(KOKORO_TTS_MODEL_ID);
        expect(cards[1]?.dataset.voiceTtsModel).toBe(KOKORO_EN_TTS_MODEL_ID);
        expect(cards.filter((card) => within(card).queryByText("推荐"))).toEqual([cards[0], cards[1]]);
      });

      const chineseTtsCard = dlg.querySelector<HTMLElement>(`[data-voice-tts-model="${KOKORO_TTS_MODEL_ID}"]`);
      if (!chineseTtsCard) throw new Error("Expected Kokoro Chinese TTS card");
      fireEvent.click(within(chineseTtsCard).getByRole("button", { name: "下载" }));
      await waitFor(() =>
        expect(downloadTtsSpy).toHaveBeenCalledWith(KOKORO_TTS_MODEL_ID, "official", undefined, { background: true }),
      );
      const speaker = await within(dlg).findByRole("button", { name: /本地发音人.*zf_001/ });
      fireEvent.click(speaker);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /zm_010/ }));
      await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ ttsLocalSpeakerId: 59 }));

      // Switch STT provider to local_model and mirror to cn_mirror
      fireEvent.click(within(dlg).getByRole("button", { name: /^本地离线模型/ }));
      await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ sttProvider: "local_model" }));

      const cnMirrorBtn = within(dlg).getByRole("button", { name: "国内加速镜像" });
      fireEvent.click(cnMirrorBtn);
      await waitFor(() => {
        expect(updateSpy).toHaveBeenCalledWith({ mirror: "cn_mirror" });
        expect(cnMirrorBtn.getAttribute("aria-pressed")).toBe("true");
      });

      expect(
        [...dlg.querySelectorAll<HTMLElement>("[data-voice-model]")].map((card) => card.dataset.voiceModel),
      ).toEqual(["qwen3-asr-0.6b", "sensevoice-small-int8", "x-asr-160ms"]);
      const qwenSttCard = dlg.querySelector<HTMLElement>('[data-voice-model="qwen3-asr-0.6b"]')!;
      expect(within(qwenSttCard).getByText("推荐")).toBeTruthy();
      // Download x-asr-160ms using China mirror (background remote-safe mode), then set active
      const xAsrCard = dlg.querySelector<HTMLElement>('[data-voice-model="x-asr-160ms"]');
      if (!xAsrCard) throw new Error("Expected x-asr-160ms card");
      fireEvent.click(within(xAsrCard).getByRole("button", { name: "下载" }));
      await waitFor(() =>
        expect(downloadSpy).toHaveBeenCalledWith("x-asr-160ms", "cn_mirror", undefined, { background: true }),
      );

      const setActiveBtn = await within(xAsrCard).findByRole("button", { name: "设为默认" });
      updateSpy.mockRejectedValueOnce(new HostRequestError(409, "stt_model_not_installed", "Model removed on Host"));
      fireEvent.click(setActiveBtn);
      await screen.findByText("请先在「语音与朗读」中下载要使用的模型。");
      expect(screen.queryByText("已将 X-ASR · 160 ms 设为当前模型")).toBeNull();
      expect(within(xAsrCard).queryByText("当前使用")).toBeNull();
      fireEvent.click(setActiveBtn);
      await within(xAsrCard).findByText("当前使用");
      await screen.findByText("已将 X-ASR · 160 ms 设为当前模型");

      // Delete x-asr-160ms via confirm modal
      fireEvent.click(within(xAsrCard).getByRole("button", { name: "删除" }));
      const confirm = await screen.findByRole("dialog", { name: "删除「X-ASR · 160 ms」？" });
      fireEvent.click(within(confirm).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("x-asr-160ms"));
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("allows multiple offline STT model downloads to run at the same time", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.downloadVoiceModel) throw new Error("Expected voice download method on fixture client");

    let releaseDownloads!: () => void;
    const downloadsReleased = new Promise<void>((resolve) => {
      releaseDownloads = resolve;
    });
    const downloadSpy = vi.fn(async (...args: Parameters<NonNullable<HostClient["downloadVoiceModel"]>>) => {
      await downloadsReleased;
      return fixture.downloadVoiceModel!(...args);
    });
    const client: HostClient = { ...fixture, downloadVoiceModel: downloadSpy };
    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText(/离线语音引擎就绪/);

      const xAsrCard = dlg.querySelector<HTMLElement>('[data-voice-model="x-asr-160ms"]');
      const qwenCard = dlg.querySelector<HTMLElement>('[data-voice-model="qwen3-asr-0.6b"]');
      if (!xAsrCard || !qwenCard) throw new Error("Expected X-ASR and Qwen3-ASR model cards");

      fireEvent.click(within(xAsrCard).getByRole("button", { name: "下载" }));
      await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(1));

      const qwenDownload = within(qwenCard).getByRole("button", { name: "下载" }) as HTMLButtonElement;
      expect(qwenDownload.disabled).toBe(false);
      fireEvent.click(qwenDownload);
      await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(2));

      const xAsrDownloading = within(xAsrCard).getByRole("button", { name: "下载中…" }) as HTMLButtonElement;
      const qwenDownloading = within(qwenCard).getByRole("button", { name: "下载中…" }) as HTMLButtonElement;
      expect(xAsrDownloading.disabled).toBe(true);
      expect(qwenDownloading.disabled).toBe(true);
      fireEvent.click(xAsrDownloading);
      expect(downloadSpy.mock.calls.map(([id]) => id)).toEqual(["x-asr-160ms", "qwen3-asr-0.6b"]);
      releaseDownloads();
      await within(xAsrCard).findByRole("button", { name: "设为默认" });
      await within(qwenCard).findByRole("button", { name: "设为默认" });
    } finally {
      releaseDownloads();
      app.dispose();
      fixture.dispose();
    }
  });

  it("keeps a Kokoro download running across a failed request and retry for the other language", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const { getVoiceStatus, downloadTtsModel } = fixture;
    if (!getVoiceStatus || !downloadTtsModel) throw new Error("Expected fixture TTS support");
    let englishRunning = false;
    const status = async () => {
      const next = await getVoiceStatus();
      const english = next.ttsModels.find((model) => model.id === KOKORO_EN_TTS_MODEL_ID);
      if (english && englishRunning) {
        english.downloading = true;
        english.progressPercent = 42;
      }
      return next;
    };
    const download = vi
      .fn<NonNullable<HostClient["downloadTtsModel"]>>(downloadTtsModel)
      .mockImplementationOnce(async () => {
        englishRunning = true;
        const english = (await status()).ttsModels.find((model) => model.id === KOKORO_EN_TTS_MODEL_ID);
        if (!english) throw new Error("Expected English Kokoro");
        return english;
      })
      .mockRejectedValueOnce(new Error("Chinese pack unavailable"));
    const app = mountWithClient({ ...fixture, getVoiceStatus: status, downloadTtsModel: download });
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText(/离线语音引擎就绪/);
      const chinese = dlg.querySelector<HTMLElement>(`[data-voice-tts-model="${KOKORO_TTS_MODEL_ID}"]`);
      const english = dlg.querySelector<HTMLElement>(`[data-voice-tts-model="${KOKORO_EN_TTS_MODEL_ID}"]`);
      if (!chinese || !english) throw new Error("Expected both Kokoro packs");
      fireEvent.click(within(english).getByRole("button", { name: "下载" }));
      await waitFor(() => expect(within(english).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42"));
      fireEvent.click(within(chinese).getByRole("button", { name: "下载" }));
      await within(chinese).findByText("Chinese pack unavailable");
      expect(english.querySelector(".voice-model-err")).toBeNull();
      expect(within(english).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
      fireEvent.click(within(chinese).getByRole("button", { name: "下载" }));
      await within(chinese).findByRole("button", { name: "删除" });
      expect(chinese.querySelector(".voice-model-err")).toBeNull();
      expect(within(english).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
      expect(download.mock.calls.map(([id]) => id)).toEqual([
        KOKORO_EN_TTS_MODEL_ID,
        KOKORO_TTS_MODEL_ID,
        KOKORO_TTS_MODEL_ID,
      ]);
      await downloadTtsModel(KOKORO_EN_TTS_MODEL_ID);
      englishRunning = false;
      await within(english).findByRole("button", { name: "删除" }, { timeout: 3000 });
      expect(within(dlg).getAllByText(/Kokoro · 按语言自动选择/).length).toBeGreaterThan(0);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("keeps an empty vocabulary clean until the user adds a row", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const status = await fixture.getVoiceStatus?.();
    if (!status) throw new Error("Expected fixture voice status");
    const client: HostClient = {
      ...fixture,
      getVoiceStatus: async () => ({ ...status, config: { ...status.config, terms: [] } }),
    };
    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      const group = dlg.querySelector<HTMLElement>('[data-setting="voice.terms"]')!;
      fireEvent.click(group.querySelector("summary")!);
      expect(within(group).queryByText("请输入词条。")).toBeNull();
      expect(within(group).getByRole("button", { name: "添加词条" })).toBeTruthy();
      expect((within(group).getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(group).getByRole("button", { name: "添加词条" }));
      const term = within(group).getByRole("textbox", { name: "词条 1" });
      expect(document.activeElement).toBe(term);
      fireEvent.change(term, { target: { value: "issue" } });
      fireEvent.change(within(group).getByRole("textbox", { name: "听写别名 1" }), { target: { value: "衣袖" } });
      fireEvent.click(within(group).getByRole("button", { name: "保存" }));
      expect(await within(group).findByRole("cell", { name: "衣袖" })).toBeTruthy();
      fireEvent.click(within(group).getByRole("button", { name: "编辑词表" }));
      expect((within(group).getByRole("textbox", { name: "词条 1" }) as HTMLInputElement).value).toBe("issue");
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("keeps basic editing available without offering aliases on pre-v4 Hosts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const status = await fixture.getVoiceStatus!();
    const app = mountWithClient({ ...fixture, getVoiceStatus: async () => ({ ...status, extendedVocabulary: false }) });
    try {
      const dlg = await openSettingsPage("语音与朗读");
      const group = dlg.querySelector<HTMLElement>('[data-setting="voice.terms"]')!;
      fireEvent.click(group.querySelector("summary")!);
      fireEvent.click(within(group).getByRole("button", { name: "编辑词表" }));
      expect((within(group).getByRole("textbox", { name: "听写别名 1" }) as HTMLInputElement).disabled).toBe(true);
      expect((within(group).getByRole("textbox", { name: "词条 1" }) as HTMLInputElement).maxLength).toBe(48);
      expect(within(group).getByText(/升级 Host 后可用别名/)).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("shows a calm read-only notice on HTTP 403 in VoiceSettingsPage", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      getVoiceStatus: () => Promise.reject(new HostRequestError(403, "operator_required", "Operator required")),
    };
    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText(/当前会话无权查看或修改此 Host 的语音配置/);
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("auto-expands offline models without a Hero banner when none are installed and places Qwen3-ASR first", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getVoiceStatus || !fixture.downloadVoiceModel) {
      throw new Error("Expected voice methods on fixture client");
    }
    const baseStatus = await fixture.getVoiceStatus();
    const downloadSpy = vi.fn(fixture.downloadVoiceModel.bind(fixture));
    const client: HostClient = {
      ...fixture,
      getVoiceStatus: async () => ({
        ...baseStatus,
        models: baseStatus.models.map((m) => ({ ...m, installed: false, active: false, localPath: null })),
      }),
      downloadVoiceModel: downloadSpy,
    };
    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      expect(dlg.querySelector(".voice-hero")).toBeNull();
      expect(dlg.querySelector(".voice-subhead")).toBeNull();
      const cards = [...dlg.querySelectorAll<HTMLElement>("[data-voice-model]")];
      expect(cards.map((c) => c.dataset.voiceModel)).toEqual([
        "qwen3-asr-0.6b",
        "sensevoice-small-int8",
        "x-asr-160ms",
      ]);
      expect(within(cards[0]!).getByText("推荐")).toBeTruthy();
      fireEvent.click(within(cards[0]!).getByRole("button", { name: "下载" }));
      await waitFor(() =>
        expect(downloadSpy).toHaveBeenCalledWith("qwen3-asr-0.6b", baseStatus.config.mirror, undefined, {
          background: true,
        }),
      );
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("supports TTS hero toggle, active offline model menu switching, and Ramulus speaker picker menus", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getVoiceStatus || !fixture.updateVoiceConfig) {
      throw new Error("Expected voice methods on fixture client");
    }
    const baseStatus = await fixture.getVoiceStatus();
    let currentConfig = {
      ...baseStatus.config,
      ttsEnabled: true,
      ttsProvider: "local_neural" as const,
      ttsLocalModelId: "kokoro-int8-multi-lang-v1_1" as const,
      ttsLocalSpeakerId: 3,
    };
    const updateSpy = vi.fn(async (patch: Parameters<NonNullable<HostClient["updateVoiceConfig"]>>[0]) => {
      const next = { ...currentConfig };
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) (next as Record<string, unknown>)[k] = v;
      }
      currentConfig = next;
      return currentConfig;
    });
    const client: HostClient = {
      ...fixture,
      getVoiceStatus: async () => ({
        ...baseStatus,
        config: currentConfig,
        ttsModels: baseStatus.ttsModels.map((m) => {
          const installed = m.id !== "vits-piper-zh-xiaoya-int8";
          return {
            ...m,
            installed,
            active: installed && m.id === currentConfig.ttsLocalModelId,
            localPath: installed ? `/models/${m.id}` : null,
          };
        }),
      }),
      updateVoiceConfig: updateSpy,
    };
    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      // Honest offline engine card shows installed count and active model name (never stale "download Qwen" hint)
      const localCard = await within(dlg).findByRole("button", { name: /本地离线神经 TTS/ });
      expect(localCard.textContent).toContain("4/5");
      expect(localCard.textContent).toContain("Kokoro · 按语言自动选择");
      expect(localCard.textContent).not.toContain("2.31 GB");

      // Active model picker switches directly from Kokoro to Qwen3-TTS via Ramulus overlay menu
      const modelPicker = within(dlg).getByRole("button", { name: /当前模型.*按语言自动选择/ });
      fireEvent.click(modelPicker);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Qwen3-TTS 1\.7B/ }));
      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith({
          ttsLocalModelId: QWEN_TTS_MODEL_ID,
          ttsLocalSpeakerId: 0,
        }),
      );

      // Qwen speaker picker uses Ramulus overlay menu and shows speaking style input
      const speakerPicker = await within(dlg).findByRole("button", { name: /本地发音人.*Vivian/ });
      fireEvent.click(speakerPicker);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Serena/ }));
      await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ ttsLocalSpeakerId: 1 }));
      expect(within(dlg).getByLabelText("朗读风格")).toBeTruthy();

      fireEvent.click(within(dlg).getByRole("button", { name: /当前模型.*Qwen3-TTS/ }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /按语言自动选择/ }));
      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith({
          ttsLocalModelId: KOKORO_TTS_MODEL_ID,
          ttsLocalSpeakerId: 3,
          ttsKokoroAuto: true,
        }),
      );
      expect(await within(dlg).findByRole("button", { name: /当前模型.*按语言自动选择/ })).toBeTruthy();

      // Toggling read-aloud off collapses cleanly without a muted hero banner
      const ttsSwitch = within(dlg).getByRole("switch", { name: "启用回复朗读" });
      fireEvent.click(ttsSwitch);
      await waitFor(() => expect(updateSpy).toHaveBeenCalledWith({ ttsEnabled: false }));
      await waitFor(() => expect(within(dlg).queryByText("朗读引擎")).toBeNull());
      expect(dlg.querySelector(".voice-hero")).toBeNull();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("renders UsagePage KPIs, daily chart, breakdowns, and updates monthly budget alerts", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getUsageSummary || !fixture.updateUsageBudget) {
      throw new Error("Expected usage methods on fixture client");
    }
    const summarySpy = vi.fn(fixture.getUsageSummary.bind(fixture));
    const budgetSpy = vi.fn(fixture.updateUsageBudget.bind(fixture));
    const client: HostClient = {
      ...fixture,
      getUsageSummary: summarySpy,
      updateUsageBudget: budgetSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("用量与预算");

      await waitFor(() => {
        expect(dlg.querySelector('[data-kpi="cost"]')).not.toBeNull();
        expect(dlg.querySelector('[data-kpi="tokens"]')).not.toBeNull();
        expect(dlg.querySelector('[data-kpi="cache"]')).not.toBeNull();
        expect(dlg.querySelector('[data-kpi="turns"]')).not.toBeNull();
      });

      // Source filter is absent; switch time range to 7d and breakdown tabs (Model, Workspace, Top Sessions)
      expect(within(dlg).queryByRole("button", { name: "全部来源" })).toBeNull();
      expect(within(dlg).queryByRole("button", { name: "仅原生 CLI" })).toBeNull();

      fireEvent.click(within(dlg).getByRole("button", { name: "近 7 天" }));
      await waitFor(() => expect(summarySpy).toHaveBeenCalledWith(expect.anything(), expect.anything()));
      const lastRangeArg = summarySpy.mock.calls.at(-1)?.[0];
      expect(typeof lastRangeArg === "string" ? lastRangeArg : lastRangeArg?.range).toBe("7d");

      // Live quotas cards render with 5-hour windows and grouped Antigravity buckets
      expect((await within(dlg).findAllByText("5 小时窗口")).length).toBeGreaterThanOrEqual(1);

      fireEvent.click(within(dlg).getByRole("button", { name: "按模型" }));
      expect(await within(dlg).findByText("GPT-6 Luna")).toBeTruthy();

      fireEvent.click(within(dlg).getByRole("button", { name: "按工作区" }));
      expect(await within(dlg).findByText("ramulus-docs")).toBeTruthy();

      fireEvent.click(within(dlg).getByRole("button", { name: "高消耗会话" }));
      expect(await within(dlg).findByText("Usage Analytics & Native Telemetry Overhaul")).toBeTruthy();

      // Switch chart metric to Tokens and verify legend renders
      fireEvent.click(within(dlg).getByRole("button", { name: "Token" }));
      expect(await within(dlg).findByText("缓存命中")).toBeTruthy();

      // Lower monthly limit below currentMonthCostUsd to trigger exceeded alert banner
      const limitInput = within(dlg).getByLabelText("月度预算上限（美元）");
      fireEvent.change(limitInput, { target: { value: "5" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "保存预算" }));

      await waitFor(() => {
        expect(budgetSpy).toHaveBeenCalledWith({ monthlyLimitUsd: 5, warnAtPercent: 80 });
        expect(within(dlg).getByRole("alert")).toBeTruthy();
      });
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("handles ChatGPT import, encrypted backup export/restore in Sync & data and About changelog in About & updates", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.importChats || !fixture.exportBackup || !fixture.restoreBackup) {
      throw new Error("Expected data portability methods on fixture client");
    }
    const importSpy = vi.fn(fixture.importChats.bind(fixture));
    const exportSpy = vi.fn(fixture.exportBackup.bind(fixture));
    const restoreSpy = vi.fn(fixture.restoreBackup.bind(fixture));
    const client: HostClient = {
      ...fixture,
      importChats: importSpy,
      exportBackup: exportSpy,
      restoreBackup: restoreSpy,
    };

    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-backup");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("同步与数据");

      // Import ChatGPT conversations.json
      const chatInput = within(dlg).getByLabelText("选择导出 JSON") as HTMLInputElement;
      const chatFile = new File(
        [JSON.stringify([{ title: "Thread A" }, { title: "Thread B" }])],
        "conversations.json",
        {
          type: "application/json",
        },
      );
      fireEvent.change(chatInput, { target: { files: [chatFile] } });

      const importRes = await within(dlg).findByTestId("chat-import-result");
      expect(importSpy).toHaveBeenCalledWith(expect.objectContaining({ source: "chatgpt" }));
      expect(within(importRes).getByText(/已导入 2 条对话/)).toBeTruthy();

      // Export encrypted backup
      const exportPassInput = within(dlg).getByLabelText("导出加密备份（.ramulus-backup）");
      fireEvent.change(exportPassInput, { target: { value: "super-secret-pass" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "导出加密备份" }));

      const exportRes = await within(dlg).findByTestId("backup-export-result");
      expect(exportSpy).toHaveBeenCalledWith({ passphrase: "super-secret-pass" });
      expect(within(exportRes).getByText(/已导出 ramulus-backup-/)).toBeTruthy();

      // Restore encrypted backup
      const backupInput = within(dlg).getByLabelText("选择 .ramulus-backup") as HTMLInputElement;
      const backupFile = new File([new Uint8Array([1, 2, 3, 4])], "my.ramulus-backup", {
        type: "application/octet-stream",
      });
      fireEvent.change(backupInput, { target: { files: [backupFile] } });
      await within(dlg).findByText("已选择：my.ramulus-backup");
      const restorePassInput = within(dlg).getByLabelText("恢复加密备份");
      fireEvent.change(restorePassInput, { target: { value: "super-secret-pass" } });
      fireEvent.click(within(dlg).getByRole("button", { name: "开始恢复" }));

      const restoreRes = await within(dlg).findByTestId("backup-restore-result");
      expect(restoreSpy).toHaveBeenCalledWith(
        expect.objectContaining({ passphrase: "super-secret-pass", mergeMode: "merge" }),
      );
      expect(within(restoreRes).getByText("备份恢复完成。")).toBeTruthy();

      // About & updates is pinned in the desktop Settings sidebar footer
      expect(within(dlg).queryByRole("button", { name: "本版亮点" })).toBeNull();
      const aboutBtn = within(dlg).getAllByRole("button", { name: /关于与更新/ })[0];
      if (!aboutBtn) throw new Error("Expected About & updates nav button");
      fireEvent.click(aboutBtn);
      await within(dlg).findByRole("heading", { name: "关于与更新" });

      // Open About changelog dialog
      fireEvent.click(within(dlg).getByRole("button", { name: "本版亮点" }));
      const changelogDlg = await screen.findByRole("dialog", { name: "更新日志" });
      expect(within(changelogDlg).getByText("Ramulus 近期更新亮点")).toBeTruthy();
      fireEvent.click(within(changelogDlg).getByRole("button", { name: "完成" }));
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      app.dispose();
      fixture.dispose();
    }
  });

  it("renders, saves, and runs the Scheduled Auto-Backup card in Sync & data Settings", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getBackupSchedule || !fixture.updateBackupSchedule || !fixture.runBackupSchedule) {
      throw new Error("Expected scheduled backup methods on fixture client");
    }
    const getSpy = vi.fn(fixture.getBackupSchedule.bind(fixture));
    const updateSpy = vi.fn(fixture.updateBackupSchedule.bind(fixture));
    const runSpy = vi.fn(fixture.runBackupSchedule.bind(fixture));
    const client: HostClient = {
      ...fixture,
      getBackupSchedule: getSpy,
      updateBackupSchedule: updateSpy,
      runBackupSchedule: runSpy,
    };

    const app = mountWithClient(client);
    try {
      const dlg = await openSettingsPage("同步与数据");
      const card = await within(dlg).findByTestId("backup-schedule-card");
      await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
      await within(card).findByText("尚未执行过定时备份。");

      const runBtn = within(card).getByRole("button", { name: "立即备份" }) as HTMLButtonElement;
      expect(runBtn.disabled).toBe(true);

      // Switch to Local folder, Weekly cadence, configure path + vault passphrase + retention count
      fireEvent.click(within(card).getByRole("button", { name: "本地目录" }));
      fireEvent.click(within(card).getByRole("button", { name: "每周" }));

      const passBadge = within(card).getByTestId("backup-schedule-passphrase-status");
      expect(passBadge.textContent).toBe("未设置加密口令");

      fireEvent.change(within(card).getByLabelText("本地备份目录"), {
        target: { value: "/Volumes/Backups/ramulus" },
      });
      fireEvent.change(within(card).getByLabelText("自动备份加密口令"), {
        target: { value: "vault-secret-pass" },
      });
      fireEvent.change(within(card).getByLabelText("保留最近份数"), {
        target: { value: "14" },
      });
      fireEvent.click(within(card).getByRole("button", { name: "保存计划" }));

      await waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith({
          target: "local_dir",
          interval: "weekly",
          localDir: "/Volumes/Backups/ramulus",
          webdavUrl: null,
          webdavUsername: null,
          keepLast: 14,
          passphrase: "vault-secret-pass",
        }),
      );

      await waitFor(() => {
        expect(within(card).getByTestId("backup-schedule-passphrase-status").textContent).toBe("口令已存入密钥库");
        expect((within(card).getByLabelText("自动备份加密口令") as HTMLInputElement).value).toBe("");
        expect(runBtn.disabled).toBe(false);
      });

      // Trigger immediate backup run
      fireEvent.click(runBtn);
      const runResult = await within(card).findByTestId("backup-schedule-run-result");
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(runResult.textContent).toContain("/Volumes/Backups/ramulus/ramulus-backup-");

      await waitFor(() => {
        expect(within(card).getByTestId("backup-schedule-status").textContent).toContain("上次备份成功");
      });

      // Switch to WebDAV target and confirm URL + credential inputs appear
      fireEvent.click(within(card).getByRole("button", { name: "WebDAV" }));
      expect(within(card).getByLabelText("WebDAV 地址")).toBeTruthy();
      expect(within(card).getByLabelText("WebDAV 用户名")).toBeTruthy();
      expect(within(card).getByLabelText("WebDAV 密码")).toBeTruthy();
    } finally {
      app.dispose();
      fixture.dispose();
    }
  });

  it("persists cloud mode and hides it on a legacy Host", async () => {
    const cloud = await createCloudFixtureClient();
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText("语音转文字");
      const localMode = await within(dlg).findByRole("button", { name: "本地离线模型" });
      fireEvent.click(await within(dlg).findByRole("button", { name: "外部服务" }));
      await waitFor(() => expect(cloud.updateVoiceConfig).toHaveBeenCalledWith({ sttProvider: "cloud_api" }));
      expect(within(dlg).getByRole("button", { name: "服务商: OpenAI" })).toBeTruthy();
      fireEvent.click(localMode);
      await waitFor(() => expect(cloud.updateVoiceConfig).toHaveBeenCalledWith({ sttProvider: "local_model" }));
      fireEvent.click(within(dlg).getByRole("button", { name: "自动" }));
      await waitFor(() => expect(cloud.updateVoiceConfig).toHaveBeenCalledWith({ sttProvider: "auto" }));
    } finally {
      app.dispose();
      cloud.fixture.dispose();
    }

    const legacy = createFixtureClient({ script: false, latencyMs: 0 });
    const legacyApp = mountWithClient(legacy);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByRole("button", { name: "本地离线模型" });
      expect(within(dlg).queryByRole("button", { name: "外部服务" })).toBeNull();
    } finally {
      legacyApp.dispose();
      legacy.dispose();
    }
  });

  it("exposes the live dictation bar for ready Cloud STT and renders interim text", async () => {
    const cloud = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-test-synthetic-9999" });
    const previewSpy = vi.fn(async ({ final }: { final: boolean }) => (final ? "云端最终结果" : "云端中间字幕"));
    cloud.client.previewVoiceDictation = previewSpy as NonNullable<HostClient["previewVoiceDictation"]>;
    const audio = installFakePcmAudioContext();
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
      configurable: true,
    });
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      const mic = within(dlg).getByRole("button", { name: "试说测试" });
      expect(mic).toBeTruthy();

      fireEvent.click(mic);
      await waitFor(() => expect(dlg.querySelector('.voice-dock[data-state="listening"]')).not.toBeNull());

      audio.pushAudio();
      await waitFor(() => expect(previewSpy).toHaveBeenCalled());
      expect(await within(dlg).findByText("云端中间字幕")).toBeTruthy();
      expect(dlg.querySelector(".voice-dock-text.is-interim")?.textContent).toBe("云端中间字幕");

      fireEvent.click(within(dlg).getByRole("button", { name: "完成" }));
      await waitFor(() => expect(previewSpy.mock.calls.some(([input]) => input.final)).toBe(true));
      expect(await within(dlg).findByText("云端最终结果")).toBeTruthy();
      expect(within(dlg).getByRole("region", { name: "测试转写结果" })).toBeTruthy();
    } finally {
      app.dispose();
      cloud.fixture.dispose();
      Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
      Object.defineProperty(window, "AudioContext", { value: undefined, configurable: true });
    }
  });

  it("saves, edits, cancels, and clears a cloud key inside the Provider Detail Sheet without retaining plaintext", async () => {
    const cloud = await createCloudFixtureClient();
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText("语音转文字");
      fireEvent.click(await within(dlg).findByRole("button", { name: "外部服务" }));
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const listSheet = await screen.findByRole("menu");
      fireEvent.click(within(listSheet).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheet = await screen.findByRole("dialog", { name: "OpenAI" });

      const key = within(detailSheet).getByLabelText("API Key") as HTMLInputElement;
      fireEvent.change(key, { target: { value: "sk-test-synthetic-9999" } });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "保存" }));
      await waitFor(() =>
        expect(cloud.updateVoiceConfig).toHaveBeenCalledWith({
          cloudStt: { preset: "openai" },
          cloudSttApiKey: "sk-test-synthetic-9999",
        }),
      );
      await within(detailSheet).findByText("sk-…9999");
      expect(detailSheet.textContent).not.toContain("sk-test-synthetic-9999");
      expect(within(detailSheet).queryByLabelText("API Key")).toBeNull();

      // Edit and Cancel round-trip
      fireEvent.click(within(detailSheet).getByRole("button", { name: "编辑" }));
      expect(within(detailSheet).getByLabelText("API Key")).toBeTruthy();
      fireEvent.click(within(detailSheet).getByRole("button", { name: "取消" }));
      expect(within(detailSheet).queryByLabelText("API Key")).toBeNull();

      fireEvent.click(within(detailSheet).getByRole("button", { name: "清除" }));
      await waitFor(() =>
        expect(cloud.updateVoiceConfig).toHaveBeenCalledWith({
          cloudStt: { preset: "openai" },
          cloudSttApiKey: null,
        }),
      );
    } finally {
      app.dispose();
      cloud.fixture.dispose();
    }
  });

  it("ignores a late cloud diagnostic after the settings surface unmounts", async () => {
    const cloud = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-test-synthetic-9999" });
    let resolveProbe!: (value: {
      ok: boolean;
      latencyMs: number;
      preset: "openai";
      model: string;
      code: string;
      message: string;
    }) => void;
    const pending = new Promise<{
      ok: boolean;
      latencyMs: number;
      preset: "openai";
      model: string;
      code: string;
      message: string;
    }>((resolve) => {
      resolveProbe = resolve;
    });
    cloud.client.testCloudStt = vi.fn(async () => pending);
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const listSheet = await screen.findByRole("menu");
      fireEvent.click(within(listSheet).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheet = await screen.findByRole("dialog", { name: "OpenAI" });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(cloud.client.testCloudStt).toHaveBeenCalledOnce());
      app.dispose();
      resolveProbe({
        ok: true,
        latencyMs: 42,
        preset: "openai",
        model: "gpt-live-transcribe",
        code: "200",
        message: "Host A diagnostic",
      });
      await act(async () => pending);
      expect(screen.queryByText("Host A diagnostic")).toBeNull();
    } finally {
      cloud.fixture.dispose();
    }
  });

  it("drops a slow Host A diagnostic when switching the settings page to Host B", async () => {
    const hostA = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-host-a-9999" });
    const hostB = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-host-b-9999" });
    let resolveA!: (value: {
      ok: boolean;
      latencyMs: number;
      preset: "openai";
      model: string;
      code: string;
      message: string;
    }) => void;
    const pendingA = new Promise<{
      ok: boolean;
      latencyMs: number;
      preset: "openai";
      model: string;
      code: string;
      message: string;
    }>((resolve) => {
      resolveA = resolve;
    });
    hostA.client.testCloudStt = vi.fn(async () => pendingA);
    hostB.client.testCloudStt = vi.fn(async () => ({
      ok: true,
      latencyMs: 7,
      preset: "openai" as const,
      model: "gpt-live-transcribe",
      code: "200",
      message: "Host B diagnostic",
    }));
    const app = mountWithHostClients({ a: hostA.client, b: hostB.client });
    try {
      const dlg = await openSettingsPage("语音与朗读");
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const listSheet = await screen.findByRole("menu");
      fireEvent.click(within(listSheet).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheet = await screen.findByRole("dialog", { name: "OpenAI" });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "测试连接" }));
      await waitFor(() => expect(hostA.client.testCloudStt).toHaveBeenCalledOnce());

      fireEvent.click(within(detailSheet).getByRole("button", { name: "关闭" }));
      fireEvent.click(within(dlg).getByRole("button", { name: "选择 Host" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Host B/ }));
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const listSheetB = await screen.findByRole("menu");
      fireEvent.click(within(listSheetB).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheetB = await screen.findByRole("dialog", { name: "OpenAI" });

      resolveA({
        ok: true,
        latencyMs: 42,
        preset: "openai",
        model: "gpt-live-transcribe",
        code: "200",
        message: "Host A diagnostic",
      });
      await act(async () => pendingA);
      expect(within(detailSheetB).queryByText("Host A diagnostic")).toBeNull();
      expect((within(detailSheetB).getByRole("button", { name: "测试连接" }) as HTMLButtonElement).disabled).toBe(
        false,
      );
      expect(hostB.client.testCloudStt).not.toHaveBeenCalled();
    } finally {
      app.dispose();
      hostA.fixture.dispose();
      hostB.fixture.dispose();
    }
  });

  it("serializes a pending API key save before switching cloud presets", async () => {
    const cloud = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-old-synthetic-9999" });
    const originalUpdate = cloud.updateVoiceConfig;
    const calls: VoiceConfigUpdate[] = [];
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const updateVoiceConfig = vi.fn(async (patch: VoiceConfigUpdate) => {
      calls.push(patch);
      if (calls.length === 1) await firstPending;
      return originalUpdate(patch);
    });
    cloud.client.updateVoiceConfig = updateVoiceConfig;
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const listSheet = await screen.findByRole("menu");
      fireEvent.click(within(listSheet).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheet = await screen.findByRole("dialog", { name: "OpenAI" });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "编辑" }));
      const key = within(detailSheet).getByLabelText("API Key");
      fireEvent.change(key, { target: { value: "sk-new-synthetic-9999" } });
      fireEvent.click(within(detailSheet).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(updateVoiceConfig).toHaveBeenCalledTimes(1));

      fireEvent.click(within(detailSheet).getByRole("button", { name: "关闭" }));
      fireEvent.click(await within(dlg).findByRole("button", { name: "服务商: OpenAI" }));
      const backList = await screen.findByRole("menu");
      fireEvent.click(within(backList).getByRole("menuitemradio", { name: /DashScope/ }));
      expect(updateVoiceConfig).toHaveBeenCalledTimes(1);

      releaseFirst();
      await waitFor(() => expect(updateVoiceConfig).toHaveBeenCalledTimes(2));
      expect(calls).toEqual([
        { cloudStt: { preset: "openai" }, cloudSttApiKey: "sk-new-synthetic-9999" },
        { cloudStt: { preset: "dashscope" } },
      ]);
      await waitFor(() => expect(within(dlg).getByRole("button", { name: /服务商:.*DashScope/ })).toBeTruthy());
    } finally {
      app.dispose();
      cloud.fixture.dispose();
    }
  });

  it("renders cloud connection diagnostic in the Provider Detail Sheet, restricts language to zh/en, and omits Custom model ID and Advanced settings", async () => {
    const cloud = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-test-synthetic-9999" });
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      await within(dlg).findByText("语音转文字");

      // Language segmented control only offers Chinese and English
      const langRow = dlg.querySelector<HTMLElement>('[data-setting="voice.language"]')!;
      expect([...langRow.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["中文", "English"]);

      // No Hero, no Advanced settings, no Region, no Custom model ID in model menu
      expect(dlg.querySelector(".voice-hero")).toBeNull();
      expect(within(dlg).queryByText("高级设置")).toBeNull();
      expect(within(dlg).queryByText("服务地域")).toBeNull();
      expect(within(dlg).getByText("gpt-live-transcribe")).toBeTruthy();
      expect(within(dlg).queryByRole("button", { name: "模型: gpt-live-transcribe" })).toBeNull();

      // Drill into OpenAI provider detail sheet and test connection at the bottom
      fireEvent.click(within(dlg).getByRole("button", { name: "服务商: OpenAI" }));
      const listSheet = await screen.findByRole("menu");
      expect(within(dlg).getByRole("switch", { name: "失败时回退本机模型" })).toBeTruthy();
      fireEvent.click(within(listSheet).getByRole("menuitemradio", { name: /OpenAI/ }));
      const detailSheet = await screen.findByRole("dialog", { name: "OpenAI" });
      const test = within(detailSheet).getByRole("button", { name: "测试连接" });
      fireEvent.click(test);
      await waitFor(() =>
        expect(cloud.testCloudStt).toHaveBeenCalledWith(
          {
            preset: "openai",
            baseUrl: "wss://api.openai.com/v1/realtime?intent=transcription",
            model: "gpt-live-transcribe",
          },
          expect.any(AbortSignal),
        ),
      );
      await within(detailSheet).findByText("Connected");
      expect(detailSheet.querySelector(".voice-cloud-diag.is-ok")).toBeTruthy();
      expect(within(detailSheet).getByText("200")).toBeTruthy();
      expect(within(dlg).queryByText("识别模式")).toBeTruthy();
    } finally {
      app.dispose();
      cloud.fixture.dispose();
    }
  });

  it("shows localized DashScope model capability and sample-rate notes without changing the chooser grammar", async () => {
    const cloud = await createCloudFixtureClient({ mode: "cloud", savedKey: "sk-test-synthetic-9999" });
    const app = mountWithClient(cloud.client);
    try {
      const dlg = await openSettingsPage("语音与朗读");
      fireEvent.click(within(dlg).getByRole("button", { name: "服务商: OpenAI" }));
      const providerMenu = await screen.findByRole("menu");
      fireEvent.click(within(providerMenu).getByRole("menuitemradio", { name: /DashScope/ }));
      await waitFor(() => expect(within(dlg).getByRole("button", { name: /服务商:.*DashScope/ })).toBeTruthy());

      const modelButton = within(dlg).getByRole("button", { name: "模型: qwen3-asr-flash-realtime" });
      fireEvent.click(modelButton);
      const modelMenu = await screen.findByRole("menu");
      const modelItems = within(modelMenu).getAllByRole("menuitemradio");
      expect(modelItems).toHaveLength(10);
      expect(within(modelMenu).getByRole("menuitemradio", { name: /qwen3-asr-flash-realtime/ }).textContent).toContain(
        "Qwen-ASR 会话",
      );
      const fun8k = modelItems.find(
        (item) => item.textContent?.startsWith("fun-asr-flash-8k-realtime") && !item.textContent.includes("2026"),
      );
      expect(fun8k?.textContent).toContain("8 kHz");
      expect(
        within(modelMenu).getByRole("menuitemradio", { name: /qwen-audio-3.1-asr-flash-message/ }).textContent,
      ).toContain("已开启实时字幕");
      expect(modelMenu.textContent).toContain("北京 / 新加坡");
    } finally {
      app.dispose();
      cloud.fixture.dispose();
    }
  });
});
