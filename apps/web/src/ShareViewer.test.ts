// @vitest-environment happy-dom
import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import { afterEach, expect, it, vi } from "vitest";

const initial = location.href;
let unmount: (() => void) | undefined;

async function openReader(hash: string) {
  history.replaceState(null, "", `/s/public1${hash}`);
  const language = vi.spyOn(navigator, "language", "get").mockReturnValue("en");
  const { mountShareViewer } = await import("./ShareViewer.tsx");
  const root = document.createElement("div");
  unmount = mountShareViewer(root, "public1");
  return { root, language };
}

function changeHash(hash: string) {
  history.replaceState(null, "", `/s/public1${hash}`);
  window.dispatchEvent(new Event("hashchange"));
}

afterEach(() => {
  unmount?.();
  unmount = undefined;
  history.replaceState(null, "", initial);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock("@ramulus/client/share");
  vi.resetModules();
});

it("renders and translates link errors without evaluating the share SDK", async () => {
  const imported = vi.fn(() => ({}));
  vi.doMock("@ramulus/client/share", imported);
  const { root, language } = await openReader("");
  await vi.waitFor(() => expect(root.textContent).toContain("Missing decryption key"));
  changeHash(`#k=${"A".repeat(42)}!`);
  await vi.waitFor(() => expect(root.textContent).toContain("could not be decrypted"));
  language.mockReturnValue("zh-CN");
  window.dispatchEvent(new Event("languagechange"));
  await vi.waitFor(() => expect(root.textContent).toContain("该加密快照无法解密"));
  expect(root.querySelector('header a[href="/"]')).not.toBeNull();
  changeHash("#k=");
  await vi.waitFor(() => expect(root.textContent).toContain("链接缺少片段解密密钥"));
  await vi.dynamicImportSettled();
  expect(imported).not.toHaveBeenCalled();
});

it("retires a valid fragment during SDK loading before it can start a Cloud read", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const createCloudClient = vi.fn();
  const imported = vi.fn(async () => {
    await pending;
    return { createCloudClient };
  });
  vi.doMock("@ramulus/client/share", imported);
  try {
    const { root } = await openReader(`#k=${"A".repeat(43)}`);
    await vi.waitFor(() => expect(imported).toHaveBeenCalledOnce());
    changeHash("");
    await vi.waitFor(() => expect(root.textContent).toContain("Missing decryption key"));
  } finally {
    release();
    await vi.dynamicImportSettled();
  }
  expect(createCloudClient).not.toHaveBeenCalled();
});

it("keeps reload available when a deferred SDK chunk fails", async () => {
  vi.doMock("@ramulus/client/share", () => {
    throw new Error("offline");
  });
  const { root } = await openReader("");
  await vi.waitFor(() => expect(root.textContent).toContain("Missing decryption key"));
  changeHash(`#k=${"A".repeat(43)}`);
  await vi.waitFor(() => expect(root.querySelector("main button")?.textContent).toBe("Reload"));
  expect(root.textContent).not.toContain("expired");
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  root.querySelector<HTMLButtonElement>("main button")?.click();
  vi.unstubAllGlobals();
  expect(reload).toHaveBeenCalledOnce();
  changeHash("");
  await vi.waitFor(() => expect(root.querySelector("main button")).toBeNull());
});

it("opens an SDK-generated link, reuses its document on language change and handles expiry on return", async () => {
  const { encryptShareSnapshot } = await import("@ramulus/client");
  const { fragmentKey, ciphertext, iv } = await encryptShareSnapshot({
    kind: "markdown",
    title: "Reader fixture",
    content: "**Hello**",
  });
  const envelope = {
    id: "public1",
    kind: "markdown",
    ciphertext,
    iv,
    sizeBytes: ciphertext.length,
    views: 1,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  const fetchShare = vi
    .fn()
    .mockResolvedValueOnce(Response.json(envelope))
    .mockResolvedValueOnce(Response.json({ error: { code: "expired" } }, { status: 410 }));
  vi.stubGlobal("fetch", fetchShare);
  const { root, language } = await openReader(`#k=${fragmentKey}`);
  await vi.waitFor(() => expect(root.querySelector("strong")?.textContent).toBe("Hello"));
  expect(fetchShare).toHaveBeenCalledExactlyOnceWith(
    `${RAMULUS_URLS.cloudApi}/v1/shares/public1`,
    expect.objectContaining({ method: "GET", credentials: "omit" }),
  );
  language.mockReturnValue("zh-CN");
  window.dispatchEvent(new Event("languagechange"));
  await vi.waitFor(() => expect(root.textContent).toContain("复制内容"));
  expect(root.textContent).toContain("Reader fixture");
  expect(fetchShare).toHaveBeenCalledOnce();
  changeHash("");
  await vi.waitFor(() => expect(root.textContent).toContain("链接缺少片段解密密钥"));
  changeHash(`#${fragmentKey}`);
  await vi.waitFor(() => expect(root.textContent).toContain("已超过有效期"));
  expect(root.textContent).not.toContain("Reader fixture");
  expect(fetchShare).toHaveBeenCalledTimes(2);
});
