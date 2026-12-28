// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { TabVisibilityContext } from "../../shell/context.ts";
import { clearFileSessions, getFileViewState } from "../model/file-sessions.ts";
import { setWindowInactive } from "../use-now.ts";
import PdfPreview from "./PdfPreview.tsx";

const { connected, documentId, renderPage } = vi.hoisted(() => ({
  connected: vi.fn(),
  documentId: { value: "original" },
  renderPage: vi.fn<(page: number, canvas: HTMLCanvasElement) => { promise: Promise<void>; cancel(): void }>(),
}));
const displayDraw = vi.fn<(target: HTMLCanvasElement, width: number, height: number) => void>();
const cropDraw = vi.fn<(target: HTMLCanvasElement, source: HTMLCanvasElement, ...bounds: number[]) => void>();

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  PDFDataRangeTransport: class {},
  getDocument: ({ url }: { url: string }) => ({
    destroy: async () => {},
    promise: Promise.resolve({
      fingerprints: [documentId.value, null],
      numPages: url.startsWith("/large-") ? 9 : 240,
      getOutline: async () => [],
      getPage: async (pageNumber: number) => ({
        pageNumber,
        getViewport: ({ scale, rotation }: { scale: number; rotation: number }) => {
          const large = url.startsWith("/large-");
          const width = large ? 1836 : 612;
          const height = large ? 2376 : pageNumber === 2 ? 640 : 792;
          return {
            width: (rotation % 180 ? height : width) * scale,
            height: (rotation % 180 ? width : height) * scale,
            userUnit: 1,
          };
        },
        render: ({ canvas }: { canvas: HTMLCanvasElement }) => renderPage(pageNumber, canvas),
        streamTextContent: () => `Synthetic page ${pageNumber}`,
      }),
    }),
  }),
  TextLayer: class {
    container: HTMLElement;
    text: string;
    constructor({ container, textContentSource }: { container: HTMLElement; textContentSource: string }) {
      this.container = container;
      this.text = textContentSource;
    }
    async render() {
      connected(this.container.isConnected);
      this.container.style.setProperty("--min-font-size", "1");
      const span = document.createElement("span");
      span.textContent = this.text;
      this.container.append(span);
    }
    cancel() {}
  },
}));

beforeEach(() => {
  connected.mockClear();
  renderPage.mockReset().mockImplementation(() => ({ promise: Promise.resolve(), cancel() {} }));
  displayDraw.mockClear();
  cropDraw.mockClear();
  documentId.value = "original";
  vi.stubGlobal("devicePixelRatio", 1);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return {
      clearRect() {},
      drawImage: (source: HTMLCanvasElement, ...bounds: number[]) => {
        if (bounds.length === 8) cropDraw(this, source, ...bounds);
        else displayDraw(this, source.width, source.height);
      },
    } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(652);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
});

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  clearFileSessions();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function pageCanvas(scroller: HTMLElement, page: number) {
  return scroller.querySelector<HTMLCanvasElement>(`[data-page="${page}"] > canvas:not([aria-hidden])`)!;
}

async function openReader(
  workspaceFile?: { ws: string; path: string },
  expectedPage = 1,
  streamUrl = "/book.pdf",
  reactStrictMode = false,
) {
  const { container, unmount } = render(
    <I18nProvider i18n={createI18n("en")}>
      <PdfPreview streamUrl={streamUrl} workspaceFile={workspaceFile} />
    </I18nProvider>,
    { reactStrictMode },
  );
  await waitFor(() => expect(container.querySelector(`[data-page="${expectedPage}"] .textLayer span`)).toBeTruthy());
  const scroller = container.querySelector<HTMLElement>(".preview-pdf")!;
  const extent = container.querySelector<HTMLElement>(".preview-pdf-virt")!;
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

it("uses the closest retired scale during zoom and ignores an interrupted upgrade on a warm return", async () => {
  const { container, scroller } = await openReader();
  const zoom = container.querySelector("select.preview-select")!;
  const original = pageCanvas(scroller, 1);
  fireEvent.change(zoom, { target: { value: "150" } });
  await waitFor(() => expect(pageCanvas(scroller, 1).width).toBe(918));
  const intermediate = pageCanvas(scroller, 1);
  fireEvent.change(zoom, { target: { value: "100" } });
  expect(pageCanvas(scroller, 1).width).toBe(612);

  const pending = delayedRender();
  renderPage
    .mockClear()
    .mockImplementation((page) => (page === 1 ? pending : { promise: Promise.resolve(), cancel() {} }));
  fireEvent.change(zoom, { target: { value: "200" } });
  const fallback = pageCanvas(scroller, 1);
  expect(fallback).toBe(intermediate);
  expect([fallback.width, fallback.height]).toEqual([918, 1188]);
  expect(fallback.parentElement?.dataset.status).toBe("upgrading");
  const target = renderPage.mock.calls.find(([page]) => page === 1)![1];
  expect(target.isConnected).toBe(false);
  fireEvent.change(zoom, { target: { value: "100" } });
  const restored = pageCanvas(scroller, 1);
  expect(restored).toBe(original);
  expect(displayDraw).not.toHaveBeenCalled();
  expect(pending.cancel).toHaveBeenCalledOnce();
  expect([target.width, target.height]).toEqual([0, 0]);
  await act(async () => pending.resolve());
  expect(pageCanvas(scroller, 1)).toBe(restored);
  expect([restored.width, restored.height]).toEqual([612, 792]);
  expect(restored.parentElement?.dataset.status).toBe("ready");
  expect(renderPage.mock.calls.filter(([page]) => page === 1)).toHaveLength(1);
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

it("pauses on native minimize before page visibility changes and cancels a short hide's release", async () => {
  const { scroller } = await openReader();
  const anchor = scroller.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
  const neighbor = scroller.querySelector<HTMLCanvasElement>('[data-page="3"] canvas')!;
  const size = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];
  const original = size(anchor);
  const overscan = size(neighbor);
  expect(overscan[0]).toBeGreaterThan(0);
  vi.useFakeTimers();
  try {
    act(() => setWindowInactive(true));
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(true);
    await advance(999);
    expect(size(neighbor)).toEqual(overscan);
    act(() => setWindowInactive(false));
    await advance(2);
    expect(size(neighbor)).toEqual(overscan);
    act(() => setWindowInactive(true));
    await advance(1000);
    expect(size(neighbor)).toEqual([0, 0]);
    expect(size(anchor)).toEqual(original);
    act(() => setWindowInactive(false));
    await advance(1);
    expect(scroller.querySelector('[data-page="1"] canvas')).toBe(anchor);
    expect(size(pageCanvas(scroller, 3))).toEqual(overscan);
    expect(size(neighbor)).toEqual([0, 0]);
  } finally {
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

it("keeps only the anchor and exact exposed pixels across two hidden five-page spreads", async () => {
  const i18n = createI18n("en");
  const tabs = (hidden: boolean) => (
    <I18nProvider i18n={i18n}>
      {["a", "b"].map((id) => (
        <TabVisibilityContext.Provider key={id} value={hidden}>
          <PdfPreview streamUrl={`/large-${id}.pdf`} />
        </TabVisibilityContext.Provider>
      ))}
    </I18nProvider>
  );
  const { container, rerender } = render(tabs(false));
  await waitFor(() => expect(container.querySelectorAll('[data-page="1"] .textLayer span')).toHaveLength(2));
  const readers = [...container.querySelectorAll<HTMLElement>(".preview-pdf")];
  expect(readers).toHaveLength(2);
  const zooms = [...container.querySelectorAll<HTMLSelectElement>("select.preview-select")];
  for (const zoom of zooms) fireEvent.change(zoom, { target: { value: "200" } });
  // Same nine 1836 × 2376 pt pages as the H5 fixture. At the 7/8 boundary,
  // there are five mounted pages and the reading line is on opposite sides.
  const boundary = 7 * (2376 * 2 + 20) + 20;
  for (const [index, reader] of readers.entries()) {
    const extent = reader.querySelector<HTMLElement>(".preview-pdf-virt")!;
    Object.defineProperty(reader, "scrollHeight", { get: () => Number.parseFloat(extent.style.height) + 40 });
    reader.scrollTop = boundary - (index === 0 ? 400 : 200);
    reader.scrollLeft = 520;
    fireEvent.scroll(reader);
  }
  await waitFor(() => {
    expect(container.querySelectorAll('.preview-pdf-sheet[data-status="ready"]')).toHaveLength(10);
    const text = container.querySelectorAll('[data-page="7"] .textLayer span, [data-page="8"] .textLayer span');
    expect(text).toHaveLength(4);
  });
  const readingCanvases = () => [
    ...container.querySelectorAll<HTMLCanvasElement>('[data-page="7"] canvas, [data-page="8"] canvas'),
  ];
  const canvases = readingCanvases();
  const positions = readers.map((r) => r.scrollTop);
  const selection = document.getSelection()!;
  const layer = container.querySelector('[data-page="8"] .textLayer span')!;
  const range = document.createRange();
  range.selectNodeContents(layer);
  selection.removeAllRanges();
  selection.addRange(range);
  // These are logical backing pixels. RSS, GPU residency and presentation
  // require independent browser measurements.
  const sample = () =>
    readers.map((r) => {
      const pixels = (role: string) =>
        [...r.querySelectorAll<HTMLCanvasElement>(`[data-pdf-role="${role}"] canvas`)].reduce(
          (n, c) => n + c.width * c.height,
          0,
        );
      return {
        page: Number(r.querySelector<HTMLElement>('[data-pdf-role="anchor"] .preview-pdf-sheet')?.dataset.page),
        anchor: pixels("anchor"),
        visible: pixels("visible"),
        buffer: pixels("buffer"),
        released: r.querySelectorAll('.preview-pdf-sheet canvas[width="0"][height="0"]').length,
      };
    });
  const pixels = 3045 * 3940;
  const visible = sample();
  expect(visible).toEqual(
    [7, 8].map((page) => ({ page, anchor: pixels, visible: pixels, buffer: 3 * pixels, released: 0 })),
  );
  const rendered = renderPage.mock.calls.map(([, canvas]) => canvas);
  const offscreen = rendered.filter((c) => !c.isConnected);
  expect(rendered.filter((c) => c.isConnected && c.width * c.height === pixels)).toHaveLength(10);
  renderPage.mockClear();
  displayDraw.mockClear();
  vi.useFakeTimers();
  try {
    rerender(tabs(true));
    expect(offscreen.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    await advance(999);
    expect(sample()).toEqual(visible);
    rerender(tabs(false));
    await advance(2);
    expect(sample()).toEqual(visible);
    expect(cropDraw).not.toHaveBeenCalled();
    rerender(tabs(true));
    await advance(1000);
    const hidden = sample();
    // The inset puts the left edge at 500 CSS px. One tab exposes the
    // first 400 px of page 8, the other the last 180 px of page 7.
    const x = Math.floor((500 * 3045) / 3672);
    const w = Math.ceil((1152 * 3045) / 3672) - x;
    const heights = [Math.ceil((400 * 3940) / 4752), Math.ceil((180 * 3940) / 4752)];
    expect(hidden).toEqual(visible.map((s, i) => ({ ...s, visible: w * heights[i]!, buffer: 0, released: 4 })));
    expect(container.querySelectorAll('[data-paint="retained"][data-status="ready"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-paint="released"]')).toHaveLength(6);
    const crops = [...container.querySelectorAll<HTMLCanvasElement>('[data-paint="clipped"] canvas[aria-hidden]')];
    expect(crops).toHaveLength(2);
    expect(cropDraw).toHaveBeenCalledTimes(2);
    for (const [i, crop] of crops.entries()) {
      const h = heights[i]!;
      const y = i === 0 ? 0 : 3940 - h;
      expect(cropDraw).toHaveBeenCalledWith(crop, canvases[i + 1], x, y, w, h, 0, 0, w, h);
      expect(Number.parseFloat(crop.style.top)).toBeCloseTo((100 * y) / 3940);
      expect(Number.parseFloat(crop.style.left)).toBeCloseTo((100 * x) / 3045);
    }
    expect(renderPage).not.toHaveBeenCalled();
    expect(displayDraw).not.toHaveBeenCalled();
    rerender(tabs(false));
    // The original crop remains in place until the replacement completes.
    expect(sample()).toEqual(hidden);
    expect(crops.every((crop) => crop.isConnected)).toBe(true);
    // Both exposed neighbors get a slot before the first batch settles.
    expect(renderPage.mock.calls.map(([page]) => page)).toEqual(expect.arrayContaining([7, 8]));
    await advance(1);
    expect(sample()).toEqual(visible);
    expect(crops.every((crop) => !crop.isConnected && !crop.width && !crop.height)).toBe(true);
    const returned = readingCanvases();
    for (const i of [0, 3]) expect(returned[i]).toBe(canvases[i]);
    for (const i of [1, 2]) {
      expect(canvases[i]?.isConnected).toBe(false);
      expect(returned[i]?.getAttribute("aria-label")).toBe(canvases[i]?.getAttribute("aria-label"));
    }
    // Each complete render is the display itself. A second fullscreen
    // backing store per sheet would be invisible in a DOM-only pixel count.
    expect(displayDraw).not.toHaveBeenCalled();
    const mounted = [...container.querySelectorAll<HTMLCanvasElement>(".preview-pdf-sheet > canvas")];
    const stores = new Set([...mounted, ...renderPage.mock.calls.map(([, canvas]) => canvas)]);
    expect([...stores].reduce((n, c) => n + c.width * c.height, 0)).toBe(10 * pixels);
    for (const [page, canvas] of renderPage.mock.calls) {
      expect(canvas.isConnected).toBe(true);
      expect(canvas.parentElement?.dataset.page).toBe(String(page));
      expect([canvas.width, canvas.height]).toEqual([3045, 3940]);
    }
    rerender(tabs(true));
    rerender(tabs(false));
    await advance(1);
    const renders = renderPage.mock.calls.map(([page]) => page).sort((a, b) => a - b);
    expect(renders).toEqual([5, 5, 6, 6, 7, 8, 9, 9]);
    expect(displayDraw).not.toHaveBeenCalled();
    for (const [i, canvas] of readingCanvases().entries()) expect(canvas).toBe(returned[i]);
    if (import.meta.env.VITE_RAMULUS_TEST_COUNTS)
      console.info("PDF backing pixels per tab", {
        visible,
        hidden,
        returned: sample(),
        renders,
        draws: displayDraw.mock.calls.length,
      });
    expect(zooms.map((zoom) => zoom.value)).toEqual(["200", "200"]);
    expect(readers.map((r) => r.scrollTop)).toEqual(positions);
    expect(readers.map((r) => r.scrollLeft)).toEqual([520, 520]);
    expect(container.querySelector('[data-page="8"] .textLayer span')).toBe(layer);
    expect(selection.getRangeAt(0).startContainer).toBe(layer);
    expect(selection.toString()).toBe("Synthetic page 8");
  } finally {
    selection.removeAllRanges();
    vi.useRealTimers();
  }
});

it("keeps one sharp row for a one-pixel intersection and nothing for the preceding gap", async () => {
  const { scroller } = await openReader();
  const second = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas')!;
  const boundary = 20 + 792 + 20 - scroller.clientHeight;
  vi.useFakeTimers();
  try {
    scroller.scrollTop = boundary + 1;
    fireEvent.scroll(scroller);
    act(() => setWindowInactive(true));
    await advance(1000);
    expect([second.width, second.height]).toEqual([0, 0]);
    const crop = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas[aria-hidden]')!;
    expect([crop.width, crop.height]).toEqual([612, 1]);
    expect(cropDraw).toHaveBeenCalledWith(crop, second, 0, 0, 612, 1, 0, 0, 612, 1);
    act(() => setWindowInactive(false));
    expect(crop.isConnected).toBe(true);
    await advance(1);
    const restored = pageCanvas(scroller, 2);
    expect([restored.width, restored.height]).toEqual([612, 640]);
    expect(crop.isConnected).toBe(false);
    scroller.scrollTop = boundary;
    fireEvent.scroll(scroller);
    act(() => setWindowInactive(true));
    await advance(1000);
    expect([restored.width, restored.height]).toEqual([0, 0]);
    expect(cropDraw).toHaveBeenCalledTimes(1);
    displayDraw.mockClear();
    renderPage.mockClear();
    act(() => setWindowInactive(false));
    await advance(1);
    const renders = renderPage.mock.calls.filter(([page]) => page === 2);
    expect(renders).toHaveLength(1);
    expect(pageCanvas(scroller, 2)).toBe(renders[0]?.[1]);
    expect(displayDraw).not.toHaveBeenCalled();
  } finally {
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

function delayedRender() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, cancel: vi.fn(), resolve, reject };
}

it("upgrades both reading pages before overscan after a density change and preserves exact text offsets", async () => {
  const { container, scroller } = await openReader(undefined, 1, "/large-density.pdf");
  fireEvent.change(container.querySelector("select.preview-select")!, { target: { value: "50" } });
  scroller.scrollTop = 7 * (1188 + 20) + 20 - 400;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="8"] .textLayer span')).toBeTruthy());
  const anchor = pageCanvas(scroller, 7);
  const text = scroller.querySelector('[data-page="8"] .textLayer span')!.firstChild as Text;
  const range = document.createRange();
  range.setStart(text, 2);
  range.setEnd(text, 12);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const first = delayedRender();
  const second = delayedRender();
  renderPage.mockClear().mockReturnValueOnce(first).mockReturnValueOnce(second);
  vi.useFakeTimers();
  try {
    act(() => setWindowInactive(true));
    await advance(1000);
    const crop = scroller.querySelector<HTMLCanvasElement>('[data-page="8"] canvas[aria-hidden]')!;
    expect(crop.height).toBe(400);
    vi.stubGlobal("devicePixelRatio", 2);
    act(() => setWindowInactive(false));
    expect(renderPage.mock.calls.map(([p]) => p)).toEqual([7, 8]);
    expect(renderPage.mock.calls.every(([, canvas]) => !canvas.isConnected)).toBe(true);
    expect(pageCanvas(scroller, 7)).toBe(anchor);
    expect([anchor.width, anchor.height]).toEqual([918, 1188]);
    expect(crop.isConnected).toBe(true);
    second.resolve();
    await advance(1);
    expect(pageCanvas(scroller, 7)).toBe(anchor);
    expect(crop.isConnected).toBe(false);
    first.resolve();
    await advance(1);
    for (const page of [7, 8]) {
      const canvas = pageCanvas(scroller, page);
      expect([canvas.width, canvas.height]).toEqual([1836, 2376]);
      expect(canvas).toBe(renderPage.mock.calls.find(([p]) => p === page)?.[1]);
    }
    const result = selection.getRangeAt(0);
    expect(result.startContainer).toBe(text);
    expect(result.endContainer).toBe(text);
    expect([result.startOffset, result.endOffset]).toEqual([2, 12]);
    expect(selection.toString()).toBe(text.data.slice(2, 12));
  } finally {
    selection.removeAllRanges();
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

it("retains the full neighbor if cropping fails and keeps the crop through a failed replacement", async () => {
  const { scroller } = await openReader();
  scroller.scrollTop = 132;
  fireEvent.scroll(scroller);
  const full = pageCanvas(scroller, 2);
  cropDraw.mockImplementationOnce(() => {
    throw new Error("unavailable canvas");
  });
  vi.useFakeTimers();
  try {
    act(() => setWindowInactive(true));
    await advance(1000);
    expect([full.width, full.height]).toEqual([612, 640]);
    const failedCrop = cropDraw.mock.calls[0]![0];
    expect([failedCrop.width, failedCrop.height]).toEqual([0, 0]);
    act(() => setWindowInactive(false));
    await advance(1);
    expect(pageCanvas(scroller, 2)).toBe(full);
    act(() => setWindowInactive(true));
    await advance(999);
    expect(full.width).toBe(612);
    await advance(1);
    const crop = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas[aria-hidden]')!;
    const failed = delayedRender();
    renderPage.mockClear().mockReturnValueOnce(failed);
    act(() => setWindowInactive(false));
    const [page, target] = renderPage.mock.calls[0]!;
    expect(page).toBe(2);
    failed.reject(new Error("render failed"));
    await advance(1);
    expect([target.width, target.height]).toEqual([0, 0]);
    expect(crop.isConnected).toBe(true);
    expect([crop.width, crop.height]).toEqual([612, 100]);
    expect(full.parentElement?.dataset.status).toBe("error");
    act(() => setWindowInactive(true));
    act(() => setWindowInactive(false));
    await advance(1);
    expect(pageCanvas(scroller, 2).parentElement?.dataset.status).toBe("ready");
    expect(crop.isConnected).toBe(false);
  } finally {
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

it("preserves the same sharp crop through a canceled return until the new render wins", async () => {
  const { scroller, unmount } = await openReader();
  const second = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas')!;
  scroller.scrollTop = 132;
  fireEvent.scroll(scroller);
  const stale = delayedRender();
  const fresh = delayedRender();
  let attempts = 0;
  renderPage.mockImplementation((page) => {
    if (page === 2) return attempts++ === 0 ? stale : fresh;
    return { promise: Promise.resolve(), cancel() {} };
  });
  vi.useFakeTimers();
  try {
    act(() => setWindowInactive(true));
    await advance(1000);
    const crop = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas[aria-hidden]')!;
    expect([crop.width, crop.height]).toEqual([612, 100]);
    act(() => setWindowInactive(false));
    act(() => setWindowInactive(true));
    expect(stale.cancel).toHaveBeenCalledOnce();
    await advance(1000);
    expect(cropDraw).toHaveBeenCalledTimes(1);
    vi.stubGlobal("devicePixelRatio", 2);
    act(() => setWindowInactive(false));
    stale.resolve();
    await advance(1);
    expect(crop.isConnected).toBe(true);
    expect([second.width, second.height]).toEqual([0, 0]);
    expect(second.parentElement?.dataset.status).toBe("upgrading");
    fresh.resolve();
    await advance(1);
    const restored = pageCanvas(scroller, 2);
    expect([restored.width, restored.height]).toEqual([1224, 1280]);
    expect(second.isConnected).toBe(false);
    expect(crop.isConnected).toBe(false);
    act(() => setWindowInactive(true));
    await advance(1000);
    const finalCrop = scroller.querySelector<HTMLCanvasElement>('[data-page="2"] canvas[aria-hidden]')!;
    expect([finalCrop.width, finalCrop.height]).toEqual([1224, 200]);
    unmount();
    expect([finalCrop.width, finalCrop.height]).toEqual([0, 0]);
  } finally {
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

it.each(["hidden", "returned"])("discards canceled PDF work that settles while %s", async (phase) => {
  const { container, scroller, unmount } = await openReader(undefined, 1, "/large-delay.pdf");
  const anchor = scroller.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
  const first = delayedRender();
  const second = delayedRender();
  renderPage.mockClear().mockReturnValueOnce(first).mockReturnValueOnce(second);
  fireEvent.change(container.querySelector("select.preview-select")!, { target: { value: "200" } });
  expect(renderPage).toHaveBeenCalledTimes(2);
  const canceled = renderPage.mock.calls.map(([, canvas]) => canvas);
  expect(canceled.every((c) => c.width === 3045 && c.height === 3940)).toBe(true);
  displayDraw.mockClear();
  vi.useFakeTimers();
  try {
    act(() => setWindowInactive(true));
    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(second.cancel).toHaveBeenCalledTimes(1);
    expect(canceled.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    await advance(1000);
    expect(renderPage).toHaveBeenCalledTimes(2);
    expect(displayDraw).not.toHaveBeenCalled();
    const settle = async () => {
      first.resolve();
      second.reject(new Error("late cancellation"));
      await advance(1);
    };
    if (phase === "hidden") await settle();
    expect(displayDraw).not.toHaveBeenCalled();
    expect(anchor.width).toBe(612);
    act(() => setWindowInactive(false));
    // Both canceled jobs may still be pending. Neither owns a render slot.
    await advance(1);
    const restored = pageCanvas(scroller, 1);
    expect([restored.width, restored.height]).toEqual([3045, 3940]);
    expect(renderPage.mock.calls.slice(2).filter(([, c]) => c.isConnected)).toHaveLength(3);
    expect(displayDraw).not.toHaveBeenCalled();
    if (phase === "returned") await settle();
    expect(renderPage).toHaveBeenCalledTimes(5);
    expect(pageCanvas(scroller, 1)).toBe(restored);
    expect(displayDraw).not.toHaveBeenCalled();
    expect(canceled.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    expect(scroller.querySelectorAll('.preview-pdf-sheet[data-status="ready"]')).toHaveLength(3);
    unmount();
    expect([anchor.width, anchor.height]).toEqual([0, 0]);
    expect(renderPage.mock.calls.every(([, canvas]) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  } finally {
    act(() => setWindowInactive(false));
    vi.useRealTimers();
  }
});

it("refreshes only missing or wrong-density backing stores on a quick return", async () => {
  const { scroller } = await openReader();
  const anchor = scroller.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
  const layer = scroller.querySelector(".textLayer");
  act(() => setWindowInactive(true));
  vi.stubGlobal("devicePixelRatio", 2);
  renderPage.mockClear();
  displayDraw.mockClear();
  await act(async () => setWindowInactive(false));
  const dense = pageCanvas(scroller, 1);
  expect(dense).not.toBe(anchor);
  expect([dense.width, dense.height]).toEqual([1224, 1584]);
  expect(renderPage.mock.calls.filter(([page]) => page === 1)).toHaveLength(1);
  act(() => setWindowInactive(true));
  dense.width = 0;
  dense.height = 0;
  renderPage.mockClear();
  await act(async () => setWindowInactive(false));
  const restored = pageCanvas(scroller, 1);
  expect(renderPage).toHaveBeenCalledTimes(1);
  expect(renderPage).toHaveBeenCalledWith(1, restored);
  expect([restored.width, restored.height]).toEqual([1224, 1584]);
  expect(displayDraw).not.toHaveBeenCalled();
  expect(scroller.querySelector(".textLayer")).toBe(layer);
});

it("discards a lost cache hit and keeps the last good display through an unavailable replacement", async () => {
  const { container, scroller } = await openReader();
  const zoom = container.querySelector("select.preview-select")!;
  const lost = pageCanvas(scroller, 1);
  fireEvent.change(zoom, { target: { value: "150" } });
  await waitFor(() => expect(pageCanvas(scroller, 1).width).toBe(918));
  const good = pageCanvas(scroller, 1);
  Object.defineProperty(lost, "getContext", { value: () => ({ isContextLost: () => true }) });
  const pending = delayedRender();
  renderPage
    .mockClear()
    .mockImplementation((page) => (page === 1 ? pending : { promise: Promise.resolve(), cancel() {} }));
  fireEvent.change(zoom, { target: { value: "100" } });
  expect([lost.width, lost.height]).toEqual([0, 0]);
  expect(pageCanvas(scroller, 1)).toBe(good);
  const target = renderPage.mock.calls.find(([page]) => page === 1)![1];
  Object.defineProperty(target, "getContext", { value: () => null });
  await act(async () => pending.resolve());
  expect([target.width, target.height]).toEqual([0, 0]);
  expect(pageCanvas(scroller, 1)).toBe(good);
  expect(good.parentElement?.dataset.status).toBe("error");
  fireEvent.change(zoom, { target: { value: "150" } });
  expect(good.parentElement?.dataset.status).toBe("ready");
  expect(displayDraw).not.toHaveBeenCalled();
});

it("closes a visible large PDF without evicting another reader's detached pages in StrictMode", async () => {
  const openZoomed = async (url: string, width: number, heights: number[]) => {
    const reader = await openReader(undefined, 1, url, true);
    fireEvent.change(reader.container.querySelector("select.preview-select")!, { target: { value: "200" } });
    const pages = () => [1, 2, 3].map((page) => pageCanvas(reader.scroller, page));
    await waitFor(() => expect(pages().map((c) => [c?.width, c?.height])).toEqual(heights.map((h) => [width, h])));
    return { ...reader, canvases: pages() };
  };
  // Three 12 MP sheets exceed the shared 96 MiB offscreen budget. Even a
  // transient insertion while closing the reader would evict the book.
  const large = await openZoomed("/large-b.pdf", 3045, [3940, 3940, 3940]);
  const book = await openZoomed("/book.pdf", 1224, [1584, 1280, 1584]);
  const first = book.canvases[0]!;
  book.scroller.scrollTop = 5 * (2 * 792 + 20) + (2 * 640 + 20);
  fireEvent.scroll(book.scroller);
  await waitFor(() => expect(book.scroller.querySelector('[data-page="7"][data-status="ready"]')).toBeTruthy());
  expect(first.isConnected).toBe(false);
  expect(first.width).toBe(1224);
  large.unmount();
  expect(large.canvases.every((c) => !c.width && !c.height)).toBe(true);
  expect(first.width).toBe(1224);
  renderPage.mockClear();
  book.scroller.scrollTop = 0;
  fireEvent.scroll(book.scroller);
  await waitFor(() => expect(book.scroller.querySelector('[data-page="1"][data-status="ready"]')).toBeTruthy());
  expect(pageCanvas(book.scroller, 1)).toBe(first);
  expect(renderPage.mock.calls.some(([page]) => page === 1)).toBe(false);
  expect(displayDraw).not.toHaveBeenCalled();
  book.unmount();
  expect([first.width, first.height]).toEqual([0, 0]);
});

it("moves a detached display out of the LRU before remounting it", async () => {
  const cancel = vi.fn();
  renderPage.mockImplementation(() => ({ promise: Promise.resolve(), cancel }));
  const { scroller } = await openReader();
  const first = scroller.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
  const cached = renderPage.mock.calls.find(([page]) => page === 1)![1];
  scroller.scrollTop = 5 * 812 + 660;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="7"][data-status="ready"]')).toBeTruthy());
  expect(first.isConnected).toBe(false);
  expect(first).toBe(cached);
  expect([cached.width, cached.height]).toEqual([612, 792]);
  expect(cancel).not.toHaveBeenCalled();
  renderPage.mockClear();
  displayDraw.mockClear();
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-page="1"][data-status="ready"]')).toBeTruthy());
  const restored = scroller.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
  expect(restored).toBe(first);
  expect(displayDraw).not.toHaveBeenCalled();
  expect(renderPage.mock.calls.some(([page]) => page === 1)).toBe(false);
  act(() => setWindowInactive(true));
  expect([restored.width, restored.height]).toEqual([612, 792]);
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
