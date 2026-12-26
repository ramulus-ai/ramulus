import type { HostClient } from "@ramulus/client";
import type { HostDirectoryListing } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { RemoteDirBrowser } from "./RemoteDirBrowser.tsx";

afterEach(cleanup);

function listing(path: string): HostDirectoryListing {
  return {
    path,
    parent: null,
    home: null,
    entries: ["B", "C"].map((name) => ({ name, path: `${path}/${name}`, isGitRepo: false })),
  };
}

function mountBrowser() {
  const requests: {
    path?: string | undefined;
    resolve: (value: HostDirectoryListing) => void;
    reject: (reason: Error) => void;
  }[] = [];
  const client = {
    listDirectories: (path?: string) =>
      new Promise<HostDirectoryListing>((resolve, reject) => requests.push({ path, resolve, reject })),
  } as HostClient;
  const select = vi.fn();
  function Host() {
    const [path, setPath] = useState("/A");
    const [blocked, setBlocked] = useState(false);
    return (
      <>
        <RemoteDirBrowser
          client={client}
          value={path}
          onChange={setPath}
          onSelect={select}
          onBlockedChange={setBlocked}
        />
        <button type="button" disabled={blocked} onClick={() => select(path)}>
          Next
        </button>
      </>
    );
  }
  render(
    <I18nProvider i18n={createI18n("zh-CN")}>
      <Host />
    </I18nProvider>,
  );
  return { requests, select };
}

it("locks both submission paths and retries the attempted directory", async () => {
  const { requests, select } = mountBrowser();
  await act(async () => {
    requests[0]!.resolve(listing("/A"));
  });
  fireEvent.click(screen.getByText("B"));
  const use = screen.getByRole<HTMLButtonElement>("button", { name: "选择当前目录" });
  const next = screen.getByRole<HTMLButtonElement>("button", { name: "Next" });
  expect(use.disabled && next.disabled).toBe(true);
  await act(async () => {
    requests[1]!.reject(new Error("Offline"));
  });
  expect(use.disabled && next.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "返回" }).getAttribute("title")).toBe("/A");
  fireEvent.click(screen.getByText("重试"));
  expect(requests[2]?.path).toBe("/A/B");
  await act(async () => {
    requests[2]!.resolve(listing("/A/B"));
  });
  expect(next.disabled).toBe(false);
  fireEvent.click(use);
  expect(select).toHaveBeenCalledExactlyOnceWith("/A/B");
});

it("keeps the latest directory when an earlier response resolves late", async () => {
  const { requests, select } = mountBrowser();
  await act(async () => {
    requests[0]!.resolve(listing("/A"));
  });
  fireEvent.click(screen.getByText("B"));
  fireEvent.click(screen.getByText("C"));
  await act(async () => {
    requests[2]!.resolve(listing("/A/C"));
  });
  await act(async () => {
    requests[1]!.resolve(listing("/A/B"));
  });
  fireEvent.click(screen.getByText("选择当前目录"));
  expect(select).toHaveBeenCalledExactlyOnceWith("/A/C");
});
