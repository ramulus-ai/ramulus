import { savePendingOAuthPkce } from "@ramulus/client";
import { afterEach, expect, it, vi } from "vitest";
import { readCloudAuthCallback } from "./cloud-auth-callback.ts";

const redirectUri = "https://example.invalid/auth/callback";
const read = (query: string) => readCloudAuthCallback(new URL(`${redirectUri}?${query}`));
afterEach(() => vi.unstubAllGlobals());

it("requires one unambiguous response bound to a pending sign-in and consumes it only once", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: store.get.bind(store),
    setItem: store.set.bind(store),
    removeItem: store.delete.bind(store),
  });
  vi.stubGlobal("localStorage", undefined);
  const pending = { provider: "github" as const, codeVerifier: "verifier", state: "pending", redirectUri };
  savePendingOAuthPkce(pending);
  const query = "code=fixture&state=pending";
  for (const malformed of [
    "code=fixture",
    "code=fixture&state=other",
    `${query}&code=other`,
    `${query}&state=other`,
    `${query}&error=denied`,
    `${query}&linked=google`,
  ]) {
    expect(read(malformed).kind).toBe("error");
  }
  expect(read(query)).toMatchObject({ kind: "exchange", pkce: pending, code: "fixture" });
  expect(read(query).kind).toBe("error");
  savePendingOAuthPkce({ ...pending, redirectUri: "https://another.invalid/auth/callback" });
  expect(read(query).kind).toBe("error");
  expect(read("linked=github")).toEqual({ kind: "linked", linked: "github" });
  expect(read("error=denied")).toEqual({ kind: "error", error: "denied" });
});
