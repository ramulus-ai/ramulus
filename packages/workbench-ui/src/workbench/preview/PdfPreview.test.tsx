// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { PDFDataRangeTransport } from "pdfjs-dist";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { clearFileSessions, getFileViewState, setFileViewState } from "../model/file-sessions.ts";
import PdfPreview, { type PdfRangeReader } from "./PdfPreview.tsx";

const { connected, documentId, rotations, painted, textView, opened, delivered, destroyed } = vi.hoisted(() => ({
  connected: vi.fn(),
  documentId: { value: "original" },
  rotations: new Map<number, number>(),
  painted: vi.fn(),
  textView: vi.fn(),
  opened: vi.fn<(options: { range?: PDFDataRangeTransport }) => void>(),
  delivered: vi.fn(),
  destroyed: vi.fn(async () => {}),
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  PDFDataRangeTransport: class {
    length: number;
    constructor(length: number) {
      this.length = length;
    }
    onDataRange = delivered;
    abort() {}
  },
  getDocument: (options: { range?: PDFDataRangeTransport }) => {
    opened(options);
    return {
      destroy: destroyed,
      promise: Promise.resolve({
        fingerprints: [documentId.value, null],
        numPages: 240,
        getOutline: async () => [],
        getPage: async (pageNumber: number) => ({
          pageNumber,
          rotate: rotations.get(pageNumber) ?? 0,
          getViewport: ({ scale, rotation }: { scale: number; rotation: number }) => {
            const height = pageNumber === 2 ? 640 : 792;
            return {
              pageNumber,
              rotation,
              scale,
              width: (rotation % 180 ? height : 612) * scale,
              height: (rotation % 180 ? 612 : height) * scale,
              userUnit: 1,
            };
          },
          render: ({ viewport }: { viewport: unknown }) => {
            painted(viewport);
            return { promise: Promise.resolve(), cancel() {} };
          },
          streamTextContent: () => ({}),
        }),
      }),
    };
  },
  TextLayer: class {
    container: HTMLElement;
    constructor({ container, viewport }: { container: HTMLElement; viewport: unknown }) {
      textView(viewport);
      this.container = container;
    }
    async render() {
      connected(this.container.isConnected);
      this.container.style.setProperty("--min-font-size", "1");
      this.container.append(document.createElement("span"));
    }
    cancel() {}
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  rotations.clear();
  documentId.value = "original";
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(652);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
});

afterEach(() => {
  cleanup();
  clearFileSessions();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openReader(workspaceFile?: { ws: string; path: string }, expectedPage = 1) {
  const { container, unmount } = render(
    <I18nProvider i18n={createI18n("en")}>
      <PdfPreview streamUrl="/book.pdf" workspaceFile={workspaceFile} />
    </I18nProvider>,
  );
  await waitFor(() => expect(container.querySelector(`[data-page="${expectedPage}"] .textLayer span`)).toBeTruthy());
  const scroller = container.querySelector<HTMLElement>(".preview-pdf")!;
  const extent = container.querySelector<HTMLElement>(".preview-pdf-virt")!;
  if (extent)
    Object.defineProperty(scroller, "scrollHeight", { get: () => Number.parseFloat(extent.style.height) + 40 });
  return { container, scroller, extent, unmount };
}

it("corrects mixed page heights and attaches the completed selectable layer in one step", async () => {
  const { container, extent } = await openReader();
  expect(connected).toHaveBeenCalled();
  expect(connected).not.toHaveBeenCalledWith(true);
  expect(container.querySelector<HTMLElement>(".textLayer")?.style.getPropertyValue("--min-font-size")).toBe("1");
  expect(extent.style.height).toBe(`${239 * (792 + 20) + 640 + 20}px`);
});

it("keeps the same point on a distant page through zoom and back, including the shorter page above it", async () => {
  const { container, scroller } = await openReader();
  const zoom = container.querySelector("select.preview-select")!;
  const topAt = (scale: number) => (40 * 792 + 640 + 396) * scale + 41 * 20 + 20 - 800 * 0.42;
  scroller.scrollTop = topAt(1);
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="42"]')).toBeTruthy());
  const canvas = scroller.querySelector('[data-page="42"] canvas');
  fireEvent.change(zoom, { target: { value: "150" } });
  expect(scroller.scrollTop).toBeCloseTo(topAt(1.5));
  expect(scroller.querySelector('[data-page="42"] canvas')).toBe(canvas);
  fireEvent.scroll(scroller);
  fireEvent.change(zoom, { target: { value: "100" } });
  expect(scroller.scrollTop).toBeCloseTo(topAt(1));
});

it("prepares neighboring canvases without building offscreen text or replacing existing selections", async () => {
  const { scroller } = await openReader();
  const first = scroller.querySelector('[data-page="1"] .textLayer');
  expect(scroller.querySelector('[data-page="2"] canvas')).toBeTruthy();
  expect(scroller.querySelector('[data-page="2"] .textLayer')).toBeNull();
  scroller.scrollTop = 812;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="2"] .textLayer')).toBeTruthy());
  expect(scroller.querySelector('[data-page="1"] .textLayer')).toBe(first);
});

it("restores an evicted file at its page and zoom without applying the bookmark to a replacement", async () => {
  const source = { ws: "ws", path: "book.pdf" };
  const first = await openReader(source);
  first.scroller.scrollTop = 40 * 812 + 660 + 80;
  fireEvent.scroll(first.scroller);
  fireEvent.change(first.container.querySelector("select.preview-select")!, { target: { value: "150" } });
  first.unmount();
  expect(getFileViewState(source.ws, source.path)?.pdf).toMatchObject({ page: 42, fraction: 0.5, zoom: 1.5 });
  const second = await openReader(source, 42);
  expect(second.scroller.querySelector<HTMLElement>('[data-page="42"]')?.style.width).toBe("918px");
  second.unmount();
  documentId.value = "different";
  const replaced = await openReader(source, 1);
  expect(replaced.scroller.scrollTop).toBe(0);
  expect(replaced.scroller.querySelector('[data-page="42"]')).toBeNull();
});

it("fits each authored orientation, aligns thumbnails and text, and restores only the user's additional rotation", async () => {
  rotations.set(1, 90);
  rotations.set(2, 270);
  const source = { ws: "ws", path: "mixed.pdf" };
  const first = await openReader(source);
  const sheet = (n: number) => first.scroller.querySelector<HTMLElement>(`[data-page="${n}"]`)!;
  expect(sheet(1).style.width).toBe("612px");
  expect(Number.parseFloat(sheet(1).style.height)).toBeCloseTo((612 * 612) / 792);
  expect(sheet(2).style.width).toBe("612px");
  expect(Number.parseFloat(sheet(2).style.height)).toBeCloseTo((612 * 612) / 640);
  expect(sheet(3).style.height).toBe("792px");
  expect(textView).toHaveBeenCalledWith(expect.objectContaining({ pageNumber: 1, rotation: 90, width: 612 }));
  expect(painted).toHaveBeenCalledWith(expect.objectContaining({ pageNumber: 2, rotation: 270, width: 612 }));
  fireEvent.click(first.container.querySelector(".preview-tools button[aria-pressed]")!);
  await waitFor(() =>
    expect(painted).toHaveBeenCalledWith(
      expect.objectContaining({ pageNumber: 1, rotation: 90, width: expect.closeTo(128) }),
    ),
  );
  first.unmount();
  const position = getFileViewState(source.ws, source.path)!;
  expect(position.pdf?.rotation).toBe(0);
  setFileViewState(source.ws, source.path, {
    ...position,
    pdf: { ...position.pdf!, page: 2, rotation: 90, layout: "single", fraction: 0.75 },
  });
  const second = await openReader(source, 2);
  expect(second.scroller.querySelector<HTMLElement>('[data-page="2"]')?.style.height).toBe("640px");
  expect(textView).toHaveBeenCalledWith(expect.objectContaining({ pageNumber: 2, rotation: 0, height: 640 }));
  expect(second.scroller.scrollTop).toBeCloseTo(20 + 0.75 * 640 - 800 * 0.42);
  second.unmount();
  expect(getFileViewState(source.ws, source.path)?.pdf?.rotation).toBe(90);
});

const locale = createI18n("en");
function rangeView(readRange: PdfRangeReader, etag: string | null, retry = vi.fn()) {
  return (
    <I18nProvider i18n={locale}>
      <PdfPreview streamSize={12} streamEtag={etag} readRange={readRange} retry={retry} />
    </I18nProvider>
  );
}

function transport() {
  return opened.mock.calls.at(-1)![0].range!;
}

const part = (etag: string | null, totalSize = 12, length = 4) => ({
  bytes: new Uint8Array(length).fill(etag === "A" ? 1 : 2),
  etag,
  totalSize,
});

it("rejects an equal-length replacement, aborts concurrent reads and reopens with fresh metadata", async () => {
  let finish!: (value: ReturnType<typeof part>) => void;
  const slow = new Promise<ReturnType<typeof part>>((resolve) => {
    finish = resolve;
  });
  const read = vi
    .fn<PdfRangeReader>()
    .mockResolvedValueOnce(part("A"))
    .mockReturnValueOnce(slow)
    .mockResolvedValue(part("B"));
  const retry = vi.fn();
  const view = render(rangeView(read, "A", retry));
  const old = transport();
  await act(async () => {
    await old.requestDataRange(0, 4);
  });
  expect(read).toHaveBeenCalledWith({ start: 0, end: 3 }, expect.anything());
  expect(delivered).toHaveBeenCalledWith(0, part("A").bytes);
  expect(view.container.querySelector(".preview-pdf")).toBeTruthy();
  old.requestDataRange(4, 8);
  await act(async () => {
    await old.requestDataRange(8, 12);
  });
  expect(read.mock.calls[1]![1].aborted).toBe(true);
  expect(view.queryByText(locale.t("spec.conflictReload"))).toBeTruthy();
  expect(view.container.querySelector(".preview-pdf")).toBeNull();
  expect(destroyed).toHaveBeenCalledOnce();
  fireEvent.click(view.getByRole("button", { name: locale.t("file.reload") }));
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(rangeView(read, "B", retry));
  await act(async () => {
    finish(part("A"));
    await transport().requestDataRange(0, 4);
  });
  expect(delivered).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenLastCalledWith(0, part("B").bytes);
  expect(view.container.querySelector(".preview-pdf")).toBeTruthy();
});

it.each([
  ["first range after replacement", part("B")],
  ["missing validator", part(null)],
  ["changed total", part("A", 16)],
  ["short read", part("A", 12, 3)],
  ["oversized read", part("A", 12, 5)],
] as const)("rejects a %s before handing any bytes to the worker", async (_, response) => {
  const view = render(rangeView(async () => response, "A"));
  await act(async () => {
    await transport().requestDataRange(0, 4);
  });
  expect(delivered).not.toHaveBeenCalled();
  expect(destroyed).toHaveBeenCalledOnce();
  expect(view.container.querySelector(".preview-status button")).toBeTruthy();
});

it("pins the first tag for an immutable source and ignores late responses after unmount", async () => {
  const read = vi.fn<PdfRangeReader>().mockResolvedValueOnce(part("A")).mockResolvedValue(part("B"));
  const view = render(rangeView(read, null));
  await act(async () => {
    await transport().requestDataRange(0, 4);
    await transport().requestDataRange(4, 8);
  });
  expect(delivered).toHaveBeenCalledOnce();
  expect(destroyed).toHaveBeenCalledOnce();
  fireEvent.click(view.getByRole("button", { name: locale.t("file.reload") }));
  expect(opened).toHaveBeenCalledTimes(2);
  const pending = transport().requestDataRange(0, 4);
  view.unmount();
  await pending;
  expect(read.mock.calls.at(-1)![1].aborted).toBe(true);
  expect(delivered).toHaveBeenCalledOnce();
});

it("checks signed HTTP ranges including their offsets and rejects a changed ticket source", async () => {
  const response = (range: string, etag: string) =>
    new Response(part(etag).bytes, {
      status: 206,
      headers: { "Content-Range": range, "Content-Length": "4", etag },
    });
  const fetchRange = vi
    .fn()
    .mockResolvedValueOnce(response("bytes 0-3/12", "A"))
    .mockResolvedValueOnce(response("bytes 0-3/12", "A"))
    .mockResolvedValueOnce(response("bytes 0-3/12", "B"));
  vi.stubGlobal("fetch", fetchRange);
  const view = (url: string) => (
    <I18nProvider i18n={locale}>
      <PdfPreview streamUrl={url} streamSize={12} streamEtag="A" retry={vi.fn()} />
    </I18nProvider>
  );
  const result = render(view("/media-stream/a"));
  await act(async () => {
    await transport().requestDataRange(0, 4);
    await transport().requestDataRange(4, 8);
  });
  expect(fetchRange).toHaveBeenLastCalledWith(
    "/media-stream/a",
    expect.objectContaining({ headers: { Range: "bytes=4-7" } }),
  );
  expect(delivered).toHaveBeenCalledOnce();
  expect(result.queryByText(locale.t("preview.pdfError"))).toBeTruthy();
  result.rerender(view("/media-stream/b"));
  await act(async () => {
    await transport().requestDataRange(0, 4);
  });
  expect(delivered).toHaveBeenCalledOnce();
  expect(result.queryByText(locale.t("spec.conflictReload"))).toBeTruthy();
});
