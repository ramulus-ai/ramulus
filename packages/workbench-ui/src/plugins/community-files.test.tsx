import { pluginFileTitle, pluginSingleSource, pluginSourceLimits } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource, readPluginDirectory, readPluginFile } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { ComparePluginFile, ImportSource } from "./SourceTransfer.tsx";

const i18n = createI18n("en");
afterEach(cleanup);

it("identifies a UTF-8 local file by exactly the same bytes as a source bundle", async () => {
  const source = "export const demo='桌面';\r\n";
  const file = await readPluginFile(new File([source], "demo.ts"));
  expect(file).toEqual(await pluginSingleSource("demo.ts", source, hashSource));
  expect(file.files[0]?.blobId).toBe(await hashSource(source));
});

it("rejects malformed or tampered source packages without interpreting JSON as an entry", async () => {
  const source = "export const n = 1;\r\n";
  const bundle = await pluginSingleSource("two-words.ts", source, hashSource);
  expect(bundle.title).toBe("Two Words");
  expect(await readPluginFile(new File([JSON.stringify(bundle)], "backup.json"))).toEqual(bundle);
  const altered = JSON.stringify(bundle).replace("n = 1", "n = 2");
  await expect(readPluginFile(new File([altered], "recipe.json"))).rejects.toThrow("digest_mismatch");
  await expect(readPluginFile(new File(['{"action":"x","action":"open"}'], "bad.json"))).rejects.toThrow();
});

it("reads a complete selected folder and refuses missing entries, mixed roots and oversized selections before reading", async () => {
  const file = (name: string, text = "export {}") =>
    Object.defineProperty(new File([text], name.split("/").at(-1)!), "webkitRelativePath", { value: name });
  const main = file("notes/plugin.ts"),
    helper = file("notes/lib/n.js"),
    fixture = file("notes/fixtures/data.json", "{}");
  const bundle = await readPluginDirectory([main, helper, fixture]);
  expect(bundle.files.map((f) => f.path)).toEqual(["fixtures/data.json", "lib/n.js", "plugin.ts"]);
  expect(bundle.title).toBe("Notes");
  const read = vi.spyOn(main, "arrayBuffer");
  for (const bad of [
    [helper],
    [main, file("notes/plugin.tsx")],
    [main, file("other/n.ts")],
    [main, file("notes/.env")],
    [main, ...Array(32).fill(helper)],
  ])
    await expect(readPluginDirectory(bad)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("rejects unsafe names, empty scripts, malformed text and oversized single files", async () => {
  for (const path of [
    "foo/bar.ts",
    "../code.ts",
    "a--b.ts",
    "con.js",
    "test.d.ts",
    "a.ts\n",
    `${"a".repeat(49)}.tsx`,
  ]) {
    expect(pluginFileTitle(path)).toBeNull();
  }
  await expect(readPluginFile(new File([new Uint8Array([255])], "bad.ts"))).rejects.toThrow();
  for (const text of ["", " ", "\0", "x".repeat(pluginSourceLimits.fileBytes + 1)]) {
    await expect(pluginSingleSource("test.ts", text, hashSource)).rejects.toThrow();
  }
});

it("lists metadata once, only retrieves selected bytes and sends no import command on cancel", async () => {
  const bundle = await pluginSingleSource("usage.ts", "export const ok=1;", hashSource);
  const first = {
    title: bundle.title,
    path: "usage.ts",
    id: "usage",
    files: 1,
    sourceDigest: bundle.sourceDigest,
    bundleDigest: await hashSource(JSON.stringify(bundle)),
    risks: [],
    summary: "Example",
    attribution: "Author",
    license: "MIT",
  };
  const registry = vi
    .fn()
    .mockResolvedValue({ registry: { revision: 0, entries: [first] }, status: "bundled", checkedAt: 0, online: false });
  const prepareRegistry = vi.fn().mockResolvedValue({
    bundle,
    ticket: { title: first.title, files: 1, handle: "verified", sourceDigest: first.sourceDigest },
  });
  const prepareSource = vi.fn();
  const command = vi.fn();
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "space",
    api: { prepareSource, registry, prepareRegistry },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <StrictMode>
          <ImportSource registry gallery target={target} disabled={false} select={vi.fn()} />
        </StrictMode>
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  const search = await view.findByRole("searchbox");
  expect(registry).toHaveBeenCalledOnce();
  expect(prepareRegistry).not.toHaveBeenCalled();
  fireEvent.change(search, { target: { value: "no-such-file.xyz" } });
  expect(view.getByText("No compatible plugins found")).toBeTruthy();
  fireEvent.change(search, { target: { value: first.path } });
  fireEvent.click(view.getByText("Try as draft"));
  fireEvent.click(await view.findByText("Cancel"));
  await waitFor(() => expect(view.queryByText("Cancel")).toBeNull());
  expect(prepareRegistry).toHaveBeenCalledOnce();
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("compares a same-name update locally and requires a separate choice to stage the text", async () => {
  const edit = vi.fn();
  const view = render(
    <I18nProvider i18n={i18n}>
      <ComparePluginFile path="review.ts" original="before" edit={edit} />
    </I18nProvider>,
  );
  const input = view.getByLabelText("Compare local file");
  const compare = (name: string) => fireEvent.change(input, { target: { files: [new File(["after"], name)] } });
  compare("other.ts");
  expect(await view.findByRole("status")).toBeTruthy();
  compare("review.ts");
  const button = await view.findByText("Open in editor");
  expect(edit).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(edit).toHaveBeenCalledExactlyOnceWith("after");
});

it("reviews a replacement locally and commits the selected revision only after confirmation", async () => {
  const { PackageUpdate } = await import("./PackageUpdate.tsx");
  const original = await pluginSingleSource("first.ts", "export const n=1", hashSource);
  const next = await pluginSingleSource("second.ts", "export const n=2", hashSource);
  const prepareSource = vi
    .fn()
    .mockResolvedValue({ handle: "once", title: next.title, sourceDigest: next.sourceDigest, files: 1 });
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "draft", revision: "8", sourceDigest: next.sourceDigest },
  }));
  const sourceHost = { hostId: "here", dataEpoch: "epoch" };
  const target = {
    operator: true,
    online: true,
    workspaceId: "space",
    sourceHost,
    session: new AbortController().signal,
    api: { prepareSource, exportSource: vi.fn().mockResolvedValue(original) },
    client: { command },
  } as unknown as PluginTarget;
  const draft = {
    workspaceId: "space",
    draftId: "draft",
    revision: 7,
    sourceDigest: original.sourceDigest,
    title: "Example",
    status: "ready",
  } as import("@ramulus/core").PluginDraft;
  const view = render(
    <I18nProvider i18n={i18n}>
      <PackageUpdate target={target} draft={draft} disabled={false} commit={(save) => void save()} />
    </I18nProvider>,
  );
  const pick = () =>
    fireEvent.change(view.container.querySelector("input[type=file]")!, {
      target: { files: [new File([next.files[0]!.source], "second.ts")] },
    });
  pick();
  expect(await view.findByText("first.ts")).toBeTruthy();
  expect(view.getByText("second.ts")).toBeTruthy();
  fireEvent.click(view.getByText("Cancel"));
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  pick();
  await view.findByText("second.ts");
  fireEvent.click(view.container.querySelector("button.primary")!);
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(prepareSource).toHaveBeenCalledWith("space", JSON.stringify(next), target.session);
  expect(command).toHaveBeenCalledWith(
    "plugin.draft.import",
    {
      workspaceId: "space",
      handle: "once",
      sourceDigest: next.sourceDigest,
      replace: { draftId: "draft", revision: 7, sourceDigest: original.sourceDigest, ...sourceHost },
    },
    expect.any(String),
  );
});
