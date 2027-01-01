// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/fixture-client.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider, type T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { FileView } from "../FileView.tsx";
import { resetFileSessionsForTest } from "../model/file-sessions.ts";
import { MediaPreview } from "../preview/lazy-previews.ts";
import { InlineImage } from "./InlineImage.tsx";
import { mediaUrlPool } from "./media-pool.ts";

const open = vi.hoisted(() => vi.fn());
vi.mock("./ImageLightbox.tsx", () => ({ useImageLightbox: () => ({ open }) }));

const i18n = createI18n("en");
const t: T = (key, values) => translate(i18n, key, values);
let dispose: (() => void) | undefined;
afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  mediaUrlPool.purgeScope("*");
  resetFileSessionsForTest();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function shell() {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  Object.assign(client, {
    listFiles: async () => [],
    createFileStreamTicket: async () => null,
    createAttachmentStreamTicket: async () => null,
    openFileDownload: undefined,
  });
  const host = createHostStore(client);
  Object.assign(host, { isLocalResource: () => false, isLocalWorkspace: () => false });
  const ui = createUiStore(null);
  const toast = vi.fn();
  const menu = vi.fn();
  const saveFile = vi.fn(async (_input: { filename: string; blob: Blob }) => ({ saved: true }));
  const copyImage = vi.fn(async (_input: { filename: string; bytes: Uint8Array }) => true);
  const writeClipboardText = vi.fn(async () => {});
  const api = {
    host,
    ui,
    t,
    group: () => ({ root: { kind: "pane" } }),
    overlays: { toast, menu },
    platform: { kind: "desktop", device: { saveFile, copyImage, copyFile: vi.fn(), writeClipboardText } },
  } as unknown as ShellApi;
  dispose = () => {
    host.stop();
    client.dispose();
  };
  host.start();
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const wrap = (child: ReactNode) => (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={host}>
          <ShellContext.Provider value={api}>{child}</ShellContext.Provider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>
  );
  function run(label: string) {
    const items = menu.mock.calls.at(-1)![1] as { label?: string; run?: () => void }[];
    items.find((item) => item.label === label)!.run!();
  }
  return { client, host, wrap, run, toast, menu, saveFile, copyImage, writeClipboardText };
}

const png = (data: string) => new Blob([data], { type: "image/png" });

function pendingImage() {
  let resolve!: (blob: Blob) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Blob>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("keeps the last frame display-only through fast navigation, late reads, a workspace change and failure", async () => {
  await MediaPreview.preload();
  const { client, host, wrap, menu, run, toast, saveFile, copyImage } = await shell();
  const ws = host.getState().workspaces[0]!.id;
  const file = (path: string, workspace = ws) => wrap(<FileView ws={workspace} path={path} />);
  const b = pendingImage();
  const d = pendingImage();
  const other = pendingImage();
  const read = vi.fn(
    async (owner: string, path: string, _signal: AbortSignal, _previous: Blob, opts?: { download?: boolean }) => {
      if (owner !== ws) {
        if (opts?.download) throw new Error("missing original");
        return other.promise;
      }
      if (opts?.download) return png(`original ${path}`);
      return path === "D.png" ? d.promise : b.promise;
    },
  );
  Object.assign(client, { readFilePreview: read });
  host.resources!.prime(`filePreview:${ws}:A.png`, png("frame A"), { staleTimeMs: 30_000 });
  const view = render(file("A.png"));
  const download = () => fireEvent.click(view.container.querySelector(".file-quick-action")!);
  const lightbox = () => view.queryByRole("button", { name: t("preview.openLightbox") });
  const frame = () => view.container.querySelector<HTMLImageElement>(".preview-image-mat img")!;
  await waitFor(() => expect(lightbox()).toBeTruthy());
  const initial = frame().src;
  view.rerender(file("B.png"));
  await waitFor(() => expect(read.mock.calls.some((call) => call[1] === "B.png")).toBe(true));
  view.rerender(file("D.png"));
  await act(async () => {
    b.resolve(png("late B"));
  });
  expect(frame().src).toBe(initial);
  expect(frame().closest('[aria-busy="true"]')).toBeTruthy();
  expect(lightbox()).toBeNull();
  fireEvent.contextMenu(frame());
  expect(menu).not.toHaveBeenCalled();
  download();
  await waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
  const saved = saveFile.mock.calls[0]![0];
  expect(saved.filename).toBe("D.png");
  expect(await saved.blob.text()).toBe("original D.png");
  const current = png("current D");
  await act(async () => {
    d.resolve(current);
  });
  await waitFor(() => expect(lightbox()).toBeTruthy());
  fireEvent.click(lightbox()!);
  expect(open).toHaveBeenCalledWith([expect.objectContaining({ fileName: "D.png", rawBlob: current })], 0);
  fireEvent.contextMenu(frame());
  run(t("media.copyOriginalImage"));
  await waitFor(() => expect(copyImage).toHaveBeenCalledOnce());
  expect(copyImage.mock.calls[0]![0]).toMatchObject({
    filename: "D.png",
    bytes: new TextEncoder().encode("current D"),
  });
  download();
  await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
  expect(saveFile.mock.calls[1]![0].blob).toBe(current);

  view.rerender(file("D.png", "other"));
  expect(frame()).toBeNull();
  expect(lightbox()).toBeNull();
  await waitFor(() => expect(read.mock.calls.some((call) => call[0] === "other")).toBe(true));
  await act(async () => {
    other.reject(new Error("preview unavailable"));
  });
  await waitFor(() => expect(view.container.querySelector(".preview-status")).toBeTruthy());
  download();
  await waitFor(() => expect(toast).toHaveBeenCalledWith(t("media.downloadFailed"), { kind: "err" }));
  expect(saveFile).toHaveBeenCalledTimes(2);
});

it.each([
  ["animation.gif", "image/gif", "GIF89a\u0000frame1\u0000frame2", true],
  ["shape.svg", "image/svg+xml", '<svg viewBox="0 0 20 30"><path d="M0 0L1 1"/></svg>', false],
] as const)(
  "never saves a thumbnail or placeholder on failure and retries the raw %s",
  async (name, mime, data, thumbReady) => {
    const { client, wrap, run, toast, saveFile, copyImage, writeClipboardText } = await shell();
    vi.stubGlobal("IntersectionObserver", undefined);
    const fetchPreview = vi.fn(async () => new Response("placeholder"));
    vi.stubGlobal("fetch", fetchPreview);
    const original = new Blob([data], { type: mime });
    let available = false;
    const readAttachment = vi.fn(async (_id: string, { variant }: { variant: string }) => {
      if (variant === "thumb")
        return thumbReady ? new Blob(["thumb"], { type: "image/webp" }) : new Promise<Blob>(() => {});
      if (!available) throw new Error("full unavailable");
      return original;
    });
    Object.assign(client, { readAttachment });
    const view = render(
      wrap(
        <InlineImage
          source={{
            kind: "attachment",
            ref: {
              id: name,
              kind: "image",
              name,
              mime,
              size: original.size,
              sha256: "0".repeat(64),
              lqip: "data:image/webp;base64,AQ==",
            },
          }}
        />,
      ),
    );
    await waitFor(() =>
      expect(readAttachment).toHaveBeenCalledWith(name, expect.objectContaining({ variant: "thumb" })),
    );
    if (thumbReady) await view.findByRole("img", { name });
    else expect(view.container.querySelector(".inline-img-lqip")).toBeTruthy();
    fireEvent.contextMenu(view.getByRole("button", { name }));
    run(t("media.lightbox.download"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t("media.downloadFailed"), { kind: "err" }));
    run(t("media.copyOriginalImage"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t("media.fileCopyFailed"), { kind: "err" }));
    expect(fetchPreview).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
    expect(copyImage).not.toHaveBeenCalled();
    available = true;
    run(t("media.lightbox.download"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
    const saved = saveFile.mock.calls[0]![0];
    expect(saved.filename).toBe(name);
    expect(saved.blob.type).toBe(mime);
    expect(await saved.blob.text()).toBe(data);
    run(t("media.copyOriginalImage"));
    await waitFor(() => expect(copyImage).toHaveBeenCalledOnce());
    expect(copyImage.mock.calls[0]![0]).toMatchObject({ filename: name, bytes: new TextEncoder().encode(data) });
    if (mime === "image/svg+xml") {
      run(t("media.copySvgSource"));
      await waitFor(() => expect(writeClipboardText).toHaveBeenCalledWith(data));
    }
  },
);
