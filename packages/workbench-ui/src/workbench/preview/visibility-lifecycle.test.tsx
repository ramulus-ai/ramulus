// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import MediaPreview from "./MediaPreview.tsx";
import OfficePreview from "./OfficePreview.tsx";
import type { OfficeWorkerRequest, OfficeWorkerResponse } from "./office.ts";

const i18n = createI18n("en");
const shell = { overlays: { toast: vi.fn() } } as unknown as ShellApi;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["video", "audio"] as const)(
  "pauses %s immediately, releases the source after a grace period and restores the seek point only for the same file",
  (kind) => {
    vi.useFakeTimers();
    const source = "/media-stream/one";
    const view = (hidden: boolean, url = source) => (
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={hidden}>
            <MediaPreview
              kind={kind}
              streamUrl={url}
              streamSize={4096}
              mime={kind === "video" ? "video/mp4" : "audio/mpeg"}
              name="clip"
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>
    );
    const { container, rerender } = render(view(true));
    const media = container.querySelector<HTMLMediaElement>(kind)!;
    expect(media.hasAttribute("src")).toBe(false);
    const pause = vi.spyOn(media, "pause").mockImplementation(() => {});
    const load = vi.spyOn(media, "load").mockImplementation(() => {
      media.currentTime = 0;
    });
    const play = vi.spyOn(media, "play").mockResolvedValue(undefined);
    rerender(view(false));
    expect(media.getAttribute("src")).toBe(source);
    Object.defineProperty(media, "paused", { value: false, configurable: true });
    media.currentTime = 43;
    rerender(view(true));
    expect(pause).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    rerender(view(false));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(load).not.toHaveBeenCalled();
    rerender(view(true));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(media.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.error(media);
    rerender(view(false));
    fireEvent.loadedMetadata(media);
    expect(media.currentTime).toBe(43);
    expect(play).not.toHaveBeenCalled();
    rerender(view(true));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    rerender(view(false, "/media-stream/two"));
    fireEvent.loadedMetadata(media);
    expect(media.currentTime).toBe(0);
  },
);

it("only dispatches visible Office jobs, cancels active work and never restarts a completed preview after a hide", async () => {
  vi.useFakeTimers();
  const workers: OfficeWorker[] = [];
  class OfficeWorker {
    onmessage: ((event: MessageEvent<OfficeWorkerResponse>) => void) | null = null;
    postMessage = vi.fn<(request: OfficeWorkerRequest) => void>();
    terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
  }
  vi.stubGlobal("Worker", OfficeWorker);
  const files = [new Blob(["A"]), new Blob(["B"]), new Blob(["C"])];
  const view = (...hidden: boolean[]) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        {files.map((file, i) => (
          <TabVisibilityContext.Provider value={Boolean(hidden[i])} key={String.fromCharCode(65 + i)}>
            <OfficePreview file={file} kind="docx" ws="w" path={`${String.fromCharCode(65 + i)}.docx`} />
          </TabVisibilityContext.Provider>
        ))}
      </ShellContext.Provider>
    </I18nProvider>
  );
  const { rerender } = render(view(true, true, true));
  expect(workers).toHaveLength(0);
  rerender(view(false, false, false));
  const first = workers[0]!;
  expect(first.postMessage).toHaveBeenCalledTimes(1);
  rerender(view(false, true, false));
  expect(first.terminate).not.toHaveBeenCalled();
  rerender(view(true, true, false));
  expect(first.terminate).toHaveBeenCalledTimes(1);
  const second = workers[1]!;
  expect(second.postMessage).toHaveBeenCalledTimes(1);
  const request = second.postMessage.mock.calls[0]![0];
  expect(request.file).toBe(files[2]);
  await act(async () => {
    second.onmessage?.(new MessageEvent("message", { data: { id: request.id, result: { kind: "docx", html: "" } } }));
  });
  rerender(view(true, true, true));
  rerender(view(true, true, false));
  expect(second.postMessage).toHaveBeenCalledTimes(1);
  act(() => {
    vi.advanceTimersByTime(60_000);
  });
  expect(second.terminate).toHaveBeenCalledTimes(1);
});
