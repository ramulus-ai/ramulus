import { describe, expect, it } from "vitest";
import { embeddedDownload, htmlDownloadBridge } from "./html-download.ts";

describe("HTML preview downloads", () => {
  it("keeps the click handler specific to a single frame and decodes self-contained files", async () => {
    const bridge = htmlDownloadBridge();
    expect(bridge.id).not.toBe(htmlDownloadBridge().id);
    expect(bridge.script).toContain("event.isTrusted");
    const file = embeddedDownload("ticket.png", "data:image/png;base64,YWJj");
    expect(file?.filename).toBe("ticket.png");
    expect(file?.blob.type).toBe("image/png");
    expect(await file?.blob.text()).toBe("abc");
  });

  it("rejects paths, hidden extensions, controls, malformed payloads and remote downloads", () => {
    for (const name of [null, ".", "..", "../x", "a\\b", "x\n.png", "x\u202egnp.exe", "x".repeat(256)]) {
      expect(embeddedDownload(name, "data:,ok")).toBeNull();
    }
    for (const url of [
      null,
      "file:///tmp/a",
      "https://example.test/a",
      "blob:null/123",
      "data:bad",
      "data:, %xy",
      "data:;base64,!",
      `data:,${"x".repeat(8 * 1024 * 1024)}`,
    ]) {
      expect(embeddedDownload("a", url)).toBeNull();
    }
  });
});
