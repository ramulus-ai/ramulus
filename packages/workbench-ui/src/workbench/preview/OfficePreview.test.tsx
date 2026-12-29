// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import OfficePreview from "./OfficePreview.tsx";
import type { OfficeWorkerRequest, OfficeWorkerResponse } from "./office.ts";

vi.mock("mammoth", () => ({ default: {} }));
vi.mock("read-excel-file/web-worker", () => ({ default: vi.fn() }));

const worker = {
  onmessage: null as null | ((event: MessageEvent<OfficeWorkerRequest>) => Promise<void>),
  postMessage: vi.fn<(response: OfficeWorkerResponse) => void>(),
};

beforeAll(async () => {
  vi.stubGlobal("self", worker);
  await import("./office.worker.ts");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  worker.postMessage.mockClear();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const i18n = createI18n("en");
const rels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

// happy-dom parses the XML but treats "*" as a literal namespace and
// doesn't assign the declared namespace to r:embed attributes.
function supportXmlNamespaces() {
  const parse = DOMParser.prototype.parseFromString;
  vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, source, type) {
    const doc = parse.call(this, source, type);
    const elements = Array.from(doc.getElementsByTagName("*"));
    for (const el of elements) {
      const id = el.getAttribute("r:embed");
      if (id) {
        el.removeAttribute("r:embed");
        el.setAttributeNS(rels, "r:embed", id);
      }
    }
    for (const parent of [doc, ...elements]) {
      Object.defineProperty(parent, "getElementsByTagNameNS", {
        value: (ns: string, local: string) =>
          Array.from(parent.getElementsByTagName("*")).filter(
            (el) => el.localName === local && (ns === "*" || el.namespaceURI === ns),
          ),
      });
    }
    return doc;
  });
}

// Exercise the production ZIP filter and the worker message boundary in-process.
async function parseDeck(media: Record<string, Uint8Array>, slides: string[]) {
  vi.stubGlobal("self", worker);
  const parts: Record<string, Uint8Array> = {};
  const links = Object.keys(media).map(
    (id) => `<Relationship Id="${id}" Type="${rels}/image" Target="../media/${id}.png"/>`,
  );
  for (const [index, content] of slides.entries()) {
    const slide = `slide${index + 1}.xml`;
    parts[`ppt/slides/${slide}`] = strToU8(
      `<p:sld xmlns:p="urn:slides" xmlns:a="urn:drawing" xmlns:r="${rels}">${content}</p:sld>`,
    );
    parts[`ppt/slides/_rels/${slide}.rels`] = strToU8(`<Relationships>${links.join("")}</Relationships>`);
  }
  for (const [id, bytes] of Object.entries(media)) parts[`ppt/media/${id}.png`] = bytes;
  const file = new Blob([new Uint8Array(zipSync(parts, { level: 1 }))]);
  await worker.onmessage!(new MessageEvent("message", { data: { id: 1, kind: "pptx", file } }));
  const { result } = worker.postMessage.mock.calls[0]![0];
  if (result.kind !== "pptx") throw new Error("Expected a deck");
  return { file, result };
}

function picture(id: string) {
  return `<p:pic><p:nvPicPr><p:cNvPr descr="${id}"/></p:nvPicPr><p:blipFill><a:blip r:embed="${id}"/></p:blipFill></p:pic>`;
}

it("marks only slides referencing excluded media and preserves images and text within budget", async () => {
  const limit = 4 * 1024 * 1024;
  const full = new Uint8Array(limit);
  const { file, result } = await parseDeck(
    {
      huge: new Uint8Array(limit + 1),
      kept: full,
      second: full,
      third: full,
      overTotal: new Uint8Array(1),
    },
    [
      picture("huge"),
      `${picture("kept")}${picture("overTotal")}<p:sp><a:p><a:r><a:t>Caption</a:t></a:r></a:p></p:sp>`,
      picture("third"),
      "",
    ],
  );
  expect(result.limited).toBe(false);
  expect(result.media["ppt/media/huge.png"]).toBeNull();
  expect(result.media["ppt/media/kept.png"]?.blob.size).toBe(limit);
  expect(result.media["ppt/media/third.png"]?.blob.size).toBe(limit);
  expect(result.media["ppt/media/overTotal.png"]).toBeNull();
  expect(result.parts["ppt/slides/slide1.xml"]).toContain("huge");
  // Resolve the UI worker's module URL against the window, not the worker shim.
  vi.stubGlobal("self", window);
  supportXmlNamespaces();
  class WorkerBridge {
    onmessage: ((event: MessageEvent<OfficeWorkerResponse>) => void) | null = null;
    postMessage({ id }: OfficeWorkerRequest) {
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: { id, result } })));
    }
    terminate() {}
  }
  vi.stubGlobal("Worker", WorkerBridge);
  const view = render(
    <I18nProvider i18n={i18n}>
      <OfficePreview file={file} kind="pptx" path="deck.pptx" ws="w" />
    </I18nProvider>,
  );
  const sheet = () => view.getByRole("article");
  const card = (n: number) => view.container.querySelectorAll(".slide-strip-card")[n - 1]!;
  const warning = i18n.t("preview.slideMediaLimited");
  const empty = i18n.t("preview.slideEmpty");
  await waitFor(() => expect(sheet().textContent).toContain(warning));
  expect(sheet().textContent).not.toContain(empty);
  expect(sheet().querySelector("img")).toBeNull();
  expect(card(1).textContent).toContain(i18n.t("genui.kit.mediaUnavailable"));
  fireEvent.click(card(2));
  expect(sheet().textContent).toContain("Caption");
  expect(sheet().textContent).toContain(warning);
  expect(sheet().querySelectorAll("img")).toHaveLength(1);
  expect(sheet().querySelector("img")?.alt).toBe("kept");
  fireEvent.click(card(3));
  expect(sheet().querySelector("img")?.alt).toBe("third");
  expect(sheet().textContent).not.toContain(warning);
  fireEvent.click(card(4));
  expect(sheet().textContent).toContain(empty);
  expect(sheet().textContent).not.toContain(warning);
});

it("retains at most 128 images and reports the name of the excluded asset without its bytes", async () => {
  const media = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`img${i}`, new Uint8Array([i])]));
  const { result } = await parseDeck(media, [picture("img128")]);
  expect(result.media["ppt/media/img127.png"]?.blob.size).toBe(1);
  expect(result.media["ppt/media/img128.png"]).toBeNull();
});
