import { describe, expect, it } from "vitest";
import { developmentRendererUrl, matchesRenderer, webLink } from "./renderer-url.ts";

describe("Desktop renderer identity", () => {
  it("accepts the development entry and its in-document locations", () => {
    const renderer = new URL("http://localhost:5173/");
    expect(matchesRenderer("http://localhost:5173/#workbench", renderer)).toBe(true);
    expect(matchesRenderer("http://localhost:5173/other-page", renderer)).toBe(false);
  });

  it("accepts only the packaged file entry", () => {
    const renderer = new URL("file:///Ramulus%20Desktop/out/index.html");
    expect(matchesRenderer(renderer.href, renderer)).toBe(true);
    expect(matchesRenderer("file:///Ramulus%20Desktop/out/help.html", renderer)).toBe(false);
    expect(matchesRenderer("invalid-url", renderer)).toBe(false);
  });

  it("only loads a loopback development renderer", () => {
    expect(developmentRendererUrl("http://localhost:5173/")?.hostname).toBe("localhost");
    expect(developmentRendererUrl("http://[::1]:5173/")?.hostname).toBe("[::1]");
    expect(developmentRendererUrl(undefined)).toBeNull();
    expect(() => developmentRendererUrl("https://example.com/")).toThrow("loopback HTTP");
    expect(() => developmentRendererUrl("http://localhost:5173@foreign.invalid/")).toThrow("loopback HTTP");
  });

  it("opens only absolute HTTP and HTTPS links outside the renderer", () => {
    expect(webLink("https://example.com/docs")).toBe("https://example.com/docs");
    expect(webLink("/docs")).toBeNull();
    expect(webLink("file:///tmp/notes.txt")).toBeNull();
    expect(webLink("https://name:password@example.com/")).toBeNull();
  });
});
