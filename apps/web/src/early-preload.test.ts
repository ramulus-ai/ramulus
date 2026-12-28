import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { pairedCache } from "./paired-cache.ts";

const source = readFileSync(new URL("./early-preload.js", import.meta.url), "utf8");
const origin = "http://127.0.0.1:8200";
const path = "/api/snapshot?compact=1&archivedLimit=200";
const scope = "ab".repeat(16);
const treeCacheKey = `web:${origin}|${scope}`;
const validator = { path, treeCacheKey, etag: '"v1"' };

function boot(url: string, options: { hint?: object; remote?: boolean; blocked?: boolean } = {}) {
  const modules: string[] = [];
  const localStorage = {
    getItem(key: string) {
      if (options.blocked) throw new Error("storage blocked");
      if (key === "ramulus.web.pairedScope.v1") return scope;
      if (key === "ramulus.snap.etag.v1") return JSON.stringify(options.hint ?? validator);
      return null;
    },
  };
  const fetch = vi.fn().mockResolvedValue(null);
  const window: { __ramulusEarlySnapshot?: { treeCacheKey: string; etag: string | null } } = {};
  const manifest = {
    entry: ["main.js"],
    remote: options.remote,
    remoteModules: ["relay.js"],
    catalogs: { en: "en.js" },
  };
  runInNewContext(source.replace("/* PRELOAD_MANIFEST */ null", JSON.stringify(manifest)), {
    window,
    location: new URL(url, origin),
    localStorage,
    navigator: { languages: ["en"] },
    document: {
      querySelector: () => null,
      createElement: () => ({}),
      head: { appendChild: (link: { href: string }) => modules.push(link.href) },
    },
    fetch,
  });
  return { fetch, modules, snapshot: window.__ramulusEarlySnapshot, localStorage };
}

it("only uses a validator for the active paired cache and request shape", () => {
  const result = boot("/");
  vi.stubGlobal("localStorage", result.localStorage);
  try {
    const reader = pairedCache({ pair: vi.fn() }, origin, false);
    expect(result.snapshot).toMatchObject({ treeCacheKey: reader.treeCacheKey, etag: validator.etag });
    expect(result.fetch).toHaveBeenCalledExactlyOnceWith(
      path,
      expect.objectContaining({
        headers: { Accept: "application/json", "If-None-Match": validator.etag },
      }),
    );
    expect(result.modules).toEqual(["main.js", "en.js"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([{ treeCacheKey: "other" }, { path: "/api/snapshot" }, { treeCacheKey: undefined }])(
  "discards a mismatched or unscoped hint %o",
  (mismatch) => {
    const result = boot("/", { hint: { ...validator, ...mismatch } });
    expect(result.snapshot?.etag).toBeNull();
    expect(result.fetch.mock.calls[0]?.[1].headers).toEqual({ Accept: "application/json" });
  },
);

it("allows an unconditional request without local storage", () => {
  const result = boot("/", { blocked: true });
  expect(result.snapshot?.etag).toBeNull();
  expect(result.fetch).toHaveBeenCalledOnce();
});

it.each(["/pair#test", "/invite#test", "/app", "/remote", "/s/public1", "/#invite=test"])(
  "skips the same-origin snapshot at %s",
  (pathname) => {
    expect(boot(pathname).fetch).not.toHaveBeenCalled();
  },
);

it("preloads the Relay entry for a remote build even at the root URL", () => {
  const result = boot("/", { remote: true });
  expect(result.modules).toContain("relay.js");
  expect(result.fetch).not.toHaveBeenCalled();
});

it.each(["/s/public1#k=fragment", "/s/", "/s/short", "/S/invalid/path"])("skips all Workbench hints on %s", (url) => {
  for (const remote of [false, true]) {
    const result = boot(url, { remote, blocked: true });
    expect(result.modules).toEqual([]);
    expect(result.fetch).not.toHaveBeenCalled();
    expect(result.snapshot).toBeUndefined();
  }
});
