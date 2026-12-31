// @vitest-environment happy-dom
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider, type T } from "../../i18n.tsx";
import type { SaveClientFileMode } from "../../platform.ts";
import { saveMediaFile } from "../rich/media-actions.ts";
import { MediaTransfer } from "../rich/media-transfer.ts";
import MediaPreview from "./MediaPreview.tsx";

const i18n = createI18n("en");
const t: T = (key, values) => translate(i18n, key, values);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const transfer = new MediaTransfer();
  const completed: number[][] = [];
  let offline = true;
  const readChunk = vi.fn(async (offset: number) => {
    if (offset === 2 && offline) throw new TypeError("connection lost");
    return new Uint8Array([offset, offset + 1]);
  });
  const openDownload = vi.fn(async () => ({ size: 4, body: new ReadableStream<Uint8Array>(), readChunk }));
  const start = vi.fn((mode: SaveClientFileMode) =>
    saveMediaFile({
      mode,
      t,
      transfer,
      openDownload,
      filename: "clip.mp4",
      platform: {
        kind: "mobile",
        device: {
          async saveFile({ stream }) {
            const reader = stream!.getReader();
            const bytes: number[] = [];
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              bytes.push(...value);
            }
            completed.push(bytes);
            return true;
          },
        },
      },
    }),
  );
  const view = render(
    <I18nProvider i18n={i18n}>
      <MediaPreview
        kind="video"
        name="clip.mp4"
        hasAudioHint={false}
        streamUrl="/media-stream/clip"
        transfer={transfer}
        onDownload={start}
      />
    </I18nProvider>,
  );
  const failPlayer = () => {
    const video = view.container.querySelector("video")!;
    Object.defineProperty(video, "error", { value: { code: 2 } });
    fireEvent.error(video);
    expect(view.getByText(t("preview.mediaReadFailed"))).toBeTruthy();
  };
  const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const interrupt = async () => {
    await advance(1501);
    expect(transfer.getSnapshot()).toEqual({ state: "interrupted", received: 2, size: 4 });
    expect(view.getByText(`${t("state.interrupted")} 50%`)).toBeTruthy();
    expect(view.queryByRole("button", { name: t("preview.download") })).toBeNull();
    offline = false;
  };
  return { transfer, start, openDownload, completed, readChunk, failPlayer, click, interrupt, advance };
}

it("resumes an interrupted download started from a failed player at its last verified offset", async () => {
  const ctx = setup();
  ctx.failPlayer();
  ctx.click(t("preview.download"));
  await ctx.interrupt();
  ctx.click(t("updater.resumeDownload"));
  await ctx.advance(0);
  expect(ctx.openDownload).toHaveBeenCalledOnce();
  expect(ctx.readChunk.mock.calls.map(([offset]) => offset)).toEqual([0, 2, 2, 2, 2]);
  expect(ctx.completed).toEqual([[0, 1, 2, 3]]);
  expect(ctx.transfer.getSnapshot()).toBeNull();
});

it("keeps pause, resume and cancel reachable when playback fails during a download, then allows a fresh save", async () => {
  const ctx = setup();
  await act(async () => {
    void ctx.start("downloads");
  });
  expect(ctx.transfer.getSnapshot()?.state).toBe("retrying");
  ctx.failPlayer();
  ctx.click(t("preview.pause"));
  expect(ctx.transfer.getSnapshot()?.state).toBe("paused");
  ctx.click(t("updater.resumeDownload"));
  await ctx.interrupt();
  ctx.click(t("common.cancel"));
  await ctx.advance(0);
  expect(ctx.transfer.getSnapshot()).toBeNull();
  expect(ctx.completed).toEqual([]);
  ctx.click(t("preview.download"));
  await ctx.advance(0);
  expect(ctx.openDownload).toHaveBeenCalledTimes(2);
  expect(ctx.completed).toEqual([[0, 1, 2, 3]]);
});
