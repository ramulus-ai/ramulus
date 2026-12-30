// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import type { VoiceDictationController } from "./use-voice-dictation.ts";
import { VoiceDictationBar } from "./VoiceDictationBar.tsx";

const levels = new Array<number>(15).fill(0);

function makeVoice(overrides: Partial<VoiceDictationController> = {}): VoiceDictationController {
  return {
    phase: "listening",
    mode: "host_stream",
    targetHostName: null,
    targetModelLabel: null,
    isRemoteTarget: false,
    elapsedMs: 1_000,
    meter: {
      subscribe: () => () => {},
      snapshot: () => levels,
      update: () => {},
    },
    interimText: "",
    isStreaming: true,
    hasMeter: true,
    bargeInActive: false,
    silenceWarning: false,
    error: null,
    toggle: vi.fn(),
    finish: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    dismissError: vi.fn(),
    transcribeFile: vi.fn(),
    ...overrides,
  };
}

function renderBar(voice: VoiceDictationController, compact = false) {
  return render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ openSettings: vi.fn() } as unknown as ShellApi}>
        <VoiceDictationBar voice={voice} compact={compact} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("VoiceDictationBar streaming captions", () => {
  it("keeps the locked recording indicators, controls, and interim text in both layouts", () => {
    for (const compact of [false, true]) {
      const voice = makeVoice({ interimText: "hello" });
      const { container, unmount } = renderBar(voice, compact);
      const dock = container.querySelector<HTMLElement>(".voice-dock");

      expect(dock?.dataset.state).toBe("listening");
      expect(dock?.querySelector(".kbd")).toBeNull();
      expect(dock?.querySelectorAll(".voice-wave-bar")).toHaveLength(15);
      expect(dock?.querySelector(".voice-dock-timer")?.textContent).toBe("00:01");
      const interim = dock?.querySelector(".voice-dock-text.is-interim, .voice-dock-caption-text.is-interim");
      expect(interim?.textContent).toBe("hello");
      expect(screen.getByRole("button", { name: "Cancel dictation" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();

      unmount();
    }
  });

  it("shows a quiet microphone warning for metered recordings, even with streaming enabled", () => {
    for (const compact of [false, true]) {
      const { unmount } = renderBar(makeVoice({ silenceWarning: true }), compact);
      expect(screen.getByText("No sound. Check your mic.")).toBeTruthy();
      unmount();
    }
  });
  it("does not draw an audio meter when the browser supplies only text", () => {
    const { container } = renderBar(makeVoice({ mode: "os_dictation", hasMeter: false }));
    expect(container.querySelector(".voice-wave")).toBeNull();
    expect(container.querySelector(".voice-dock-mic")).toBeTruthy();
  });
  it("leaves finalization cancellable and keeps the preview visible", () => {
    const { container } = renderBar(makeVoice({ phase: "transcribing", usesCloud: true, interimText: "check this" }));
    expect(container.querySelector(".voice-dock-text")?.textContent).toBe("check this");
    expect(screen.getByRole("button", { name: "Cancel dictation" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Transcribing…");
  });
});
