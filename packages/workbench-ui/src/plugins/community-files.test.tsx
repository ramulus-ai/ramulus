import {
  type PluginDraft,
  PluginRegistryPage,
  pluginDirectorySource,
  pluginFileTitle,
  pluginRepository,
  pluginSingleSource,
  pluginSourceLimits,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { SaveClientFileInput, SaveClientFileResult } from "../platform.ts";
import * as platformIO from "../platform-io.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource, readPluginDirectory, readPluginFile, sourceZipName } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { ComparePluginFile, ExportSource, ImportSource } from "./SourceTransfer.tsx";

const i18n = createI18n("en");
afterEach(cleanup);

it("exports the confirmed directory ZIP through desktop Save As and retries after cancellation and failure", async () => {
  const bundle = await pluginDirectorySource(
    "notes",
    [
      { path: "plugin.ts", source: 'export { label } from "./lib/title";\r\n' },
      { path: "lib/title.ts", source: 'export const label = "笔记 🌿";\r\n' },
    ],
    hashSource,
  );
  const draft = {
    draftId: "notes",
    workspaceId: "here",
    title: bundle.title,
    status: "ready",
    revision: 2,
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const exportSource = vi.fn().mockResolvedValue(bundle);
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "here",
    api: { exportSource },
  } as unknown as PluginTarget;
  const tree = (revision: number) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <ExportSource target={target} disabled={false} draft={{ ...draft, revision }} />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>
  );
  const filename = `ramulus-source-notes-${bundle.sourceDigest.slice(0, 12)}.zip`;
  const previous = platformIO.getActivePlatform();
  const save = vi
    .fn<(input: SaveClientFileInput) => Promise<SaveClientFileResult>>()
    .mockResolvedValueOnce({ saved: false, canceled: true })
    .mockRejectedValueOnce(Error("EACCES /private/notes"))
    .mockResolvedValue({ saved: true, filename, path: `/chosen/${filename}` });
  platformIO.registerActivePlatform({ kind: "desktop", device: { saveFile: save } });
  try {
    const view = render(tree(1));
    const open = () => fireEvent.click(view.getByRole("button", { name: i18n.t("plugins.saveSourceZip") }));
    expect(view.queryByText("Save single file")).toBeNull();
    expect(view.getByText(i18n.t("plugins.exportSource"))).toBeTruthy();
    open();
    expect(await view.findByText("Confirm")).toBeTruthy();
    view.rerender(tree(2));
    await waitFor(() => expect(view.queryByText("Confirm")).toBeNull());
    expect(exportSource).not.toHaveBeenCalled();
    open();
    fireEvent.click(await view.findByText("Cancel"));
    await waitFor(() => expect(view.queryByText("Cancel")).toBeNull());
    expect(exportSource).not.toHaveBeenCalled();
    open();
    fireEvent.click(await view.findByText("Confirm"));
    await waitFor(() => {
      expect(save).toHaveBeenCalledOnce();
      expect(view.queryByText(i18n.t("common.loading"))).toBeNull();
    });
    expect(exportSource).toHaveBeenCalledExactlyOnceWith("here", "notes", 2, expect.any(AbortSignal));
    expect(save.mock.calls[0]?.[0].mode).toBe("save-as");
    expect(view.queryByText(i18n.t("media.downloadFailed"))).toBeNull();
    expect(view.queryByText(i18n.t("file.savedToast", { name: filename }))).toBeNull();
    open();
    fireEvent.click(await view.findByText("Confirm"));
    await view.findByText(i18n.t("media.downloadFailed"));
    expect(view.queryByText(/EACCES/)).toBeNull();
    open();
    fireEvent.click(await view.findByText("Confirm"));
    await view.findByText(i18n.t("file.savedToast", { name: filename }));
    expect(save).toHaveBeenCalledTimes(3);
    expect(view.queryByText(i18n.t("media.downloadFailed"))).toBeNull();
    const file = save.mock.calls.at(-1)?.[0];
    expect(file?.filename).toBe(filename);
    const blob = file?.blob;
    if (!blob) throw Error("No source ZIP");
    expect(blob.type).toBe("application/zip");
    const { unzipSync } = await import("fflate");
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const folder = Object.entries(files).map(([path, bytes]) =>
      Object.defineProperty(new File([new Uint8Array(bytes)], path.split("/").at(-1)!), "webkitRelativePath", {
        value: `${filename.slice(0, -4)}/${path}`,
      }),
    );
    expect(await readPluginDirectory(folder)).toEqual(bundle);
  } finally {
    platformIO.registerActivePlatform(previous);
  }
});

it("requires explicit credit and license, refuses changed drafts and keeps canceled downloads local", async () => {
  const bundle = await pluginSingleSource("plugin.tsx", "export const demo = 1;", hashSource);
  const draft = {
    draftId: "local",
    workspaceId: "here",
    title: "Plugin",
    status: "ready",
    revision: 1,
    previewRevision: 1,
    previewDigest: await hashSource("build"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const api = {
    registry: vi.fn(),
    exportSource: vi.fn().mockResolvedValue(bundle),
    draft: vi
      .fn()
      .mockResolvedValueOnce({ ...draft, revision: 2 })
      .mockResolvedValue(draft),
  };
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "here",
    api,
  } as unknown as PluginTarget;
  const save = vi
    .spyOn(platformIO, "saveClientFileDetailed")
    .mockResolvedValueOnce({ saved: false, canceled: true })
    .mockResolvedValue({ saved: true, filename: "demo.zip" });
  try {
    const view = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ExportSource target={target} disabled={false} draft={draft} />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );
    expect(view.queryByText(i18n.t("plugins.saveSourceZip"))).toBeNull();
    expect(view.getByText("Save single file")).toBeTruthy();
    const review = async (mode: "new" | "merge" | "update" = "new") => {
      fireEvent.click(view.getByRole("button", { name: "Prepare a contribution" }));
      for (const [label, value] of [
        ["Plugin ID", "demo"],
        ["One-line summary", "Example"],
        ["Author or team", "Team"],
      ] as const)
        fireEvent.change(await view.findByLabelText(label), { target: { value } });
      const next = view.getByRole("button", { name: "Continue" });
      expect((next as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(view.getByLabelText("Open-source license"), { target: { value: "MIT" } });
      fireEvent.click(next);
      expect(await view.findByText("plugins/demo.tsx")).toBeTruthy();
      expect(view.queryByRole("button", { name: i18n.t("plugins.submit.published") })).toBeNull();
      expect(api.registry).not.toHaveBeenCalled();
      if (mode !== "new") {
        const picker = view.getByLabelText(i18n.t("plugins.submit.attach"));
        const add = (name: string) =>
          fireEvent.change(picker, {
            target: {
              files: [
                new File(
                  [JSON.stringify({ [name]: { summary: "Other", attribution: "Another", license: "ISC" } })],
                  "catalog.json",
                ),
              ],
            },
          });
        add("demo");
        expect(await view.findByText(/That plugin ID is taken/)).toBeTruthy();
        expect((view.getByText("Save ZIP").closest("button") as HTMLButtonElement).disabled).toBe(true);
        if (mode === "update") {
          fireEvent.click(view.getByRole("button", { name: "Update an existing plugin" }));
          expect(await view.findByText("catalog.json")).toBeTruthy();
          expect(view.getByLabelText("Choose original file")).toBeTruthy();
          return;
        }
        add("older");
        expect(await view.findByText("catalog.json + demo")).toBeTruthy();
      }
      fireEvent.click(view.getByText("Save ZIP"));
    };
    await review();
    expect(await view.findByText(/The plugin changed/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(view.getByText("Cancel"));
    await waitFor(() => expect(view.queryByText("Cancel")).toBeNull());
    await review("update");
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(view.getByText("Cancel"));
    await waitFor(() => expect(view.queryByText("Cancel")).toBeNull());
    await review("merge");
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    fireEvent.click(view.getByText("Save ZIP"));
    expect(await view.findByText("Contribution package prepared")).toBeTruthy();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ filename: "demo.zip" }));
    const { unzipSync } = await import("fflate");
    const blob = save.mock.calls.at(-1)?.[0].blob;
    if (!blob) throw Error("No contribution ZIP");
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(["catalog.json", "plugins/demo.tsx"]);
    expect(JSON.parse(new TextDecoder().decode(files["catalog.json"]))).toEqual({
      older: { summary: "Other", attribution: "Another", license: "ISC" },
      demo: { summary: "Example", attribution: "Team", license: "MIT" },
    });
  } finally {
    save.mockRestore();
  }
});

it("reads GitHub only on request, keeps ZIP available offline and releases a published update without importing", async () => {
  const base = await pluginSingleSource("demo.ts", "export default 1;", hashSource);
  const bundle = await pluginSingleSource("demo.ts", "export default 2;", hashSource);
  const draft = {
    draftId: "local",
    workspaceId: "here",
    title: bundle.title,
    status: "ready",
    revision: 1,
    previewRevision: 1,
    previewDigest: await hashSource("build"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const credit = { summary: "Original", attribution: "Community authors", license: "ISC" };
  const identity = { repositoryId: 51, ownerId: 9, commit: "a".repeat(40) };
  const { title, sourceDigest } = base;
  const bundleDigest = await hashSource(JSON.stringify(base));
  const entry = {
    ...credit,
    id: "demo",
    path: "demo.ts",
    title,
    files: 1,
    bytes: 17,
    sourceDigest,
    bundleDigest,
    actions: ["run"],
    features: [],
    risks: [],
  };
  const page = PluginRegistryPage.parse({
    registry: { format: "ramulus.plugins.registry.v1", ...identity, revision: 7, entries: [entry] },
    catalog: JSON.stringify({ demo: credit }),
    status: "current",
    checkedAt: 1,
    online: true,
  });
  const ticket = { title, sourceDigest, files: 1, handle: "reviewed", expiresAt: Date.now() + 60000 };
  const origin = { ...identity, kind: "registry", path: entry.id, repository: pluginRepository, sourceDigest };
  const session = new AbortController().signal;
  const api = {
    session,
    registry: vi
      .fn()
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValueOnce({ ...page, registry: { ...page.registry, entries: [] }, catalog: "{}" })
      .mockResolvedValue(page),
    prepareRegistry: vi.fn().mockResolvedValue({ ticket, origin, bundle: base }),
    releaseSource: vi.fn().mockResolvedValue(true),
    exportSource: vi.fn().mockResolvedValue(bundle),
    draft: vi.fn().mockResolvedValue(draft),
  };
  const command = vi.fn();
  const target = {
    operator: true,
    online: true,
    workspaceId: "here",
    api,
    session,
    client: { command },
  } as unknown as PluginTarget;
  const save = vi
    .spyOn(platformIO, "saveClientFileDetailed")
    .mockResolvedValueOnce({ saved: false, canceled: true })
    .mockResolvedValue({ saved: true, filename: "demo.patch" });
  try {
    const view = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ExportSource target={target} disabled={false} draft={draft} published />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );
    const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
    const read = i18n.t("plugins.submit.published");
    click("Prepare a contribution");
    fireEvent.change(await view.findByLabelText("One-line summary"), { target: { value: "Local idea" } });
    fireEvent.change(view.getByLabelText("Author or team"), { target: { value: "Local team" } });
    fireEvent.change(view.getByLabelText("Open-source license"), { target: { value: "MIT" } });
    click("Continue");
    await view.findByRole("button", { name: read });
    expect(api.registry).not.toHaveBeenCalled();
    click(read);
    await view.findByText(i18n.t("plugins.submit.offline"));
    expect(api.registry).toHaveBeenCalledExactlyOnceWith("here", "contribution", expect.any(AbortSignal));
    click("Save ZIP");
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filename: "demo.zip" })),
    );
    expect(api.registry).toHaveBeenCalledOnce();
    save.mockResolvedValueOnce({ saved: false, canceled: true });
    click(read);
    await view.findByText("ZIP · catalog.entry.json");
    click("Save ZIP");
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const onlineZip = save.mock.calls.at(-1)?.[0].blob;
    if (!onlineZip) throw Error("Missing ZIP");
    const { unzipSync } = await import("fflate");
    const files = unzipSync(new Uint8Array(await onlineZip.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(["catalog.entry.json", "plugins/demo.ts"]);
    click("Clear");
    click(read);
    await view.findByText(i18n.t("plugins.submit.conflict"));
    click("Update an existing plugin");
    expect(((await view.findByRole("combobox", { name: "Plugin ID" })) as HTMLSelectElement).value).toBe(entry.path);
    expect(api.prepareRegistry).not.toHaveBeenCalled();
    click("Continue");
    await view.findByText(credit.attribution);
    expect(view.getByText(credit.license)).toBeTruthy();
    expect(api.prepareRegistry).toHaveBeenCalledExactlyOnceWith(
      "here",
      { revision: 7, id: entry.id, bundleDigest },
      expect.any(AbortSignal),
    );
    expect(api.releaseSource).toHaveBeenCalledExactlyOnceWith("here", ticket, session);
    click("Save Git patch");
    await view.findByText("git apply demo.patch");
    expect(await save.mock.calls.at(-1)?.[0].blob?.text()).not.toContain("catalog.json");
    expect(api.registry).toHaveBeenCalledTimes(3);
    expect(api.prepareRegistry).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  } finally {
    save.mockRestore();
  }
});

it("reviews system access and bundled libraries, then saves a new plugin patch against the exact chosen catalog", async () => {
  const source = "export const value = 1;";
  const entry = "index.ts";
  const files = [{ path: entry, sha256: await hashSource(source) }];
  const lock = {
    format: 1,
    sdkMajor: 1,
    compiler: "6.0.3",
    target: "ES2022",
    packages: [{ name: "tools", version: "1.2.0", license: "MIT", source: "bundle", entry, files }],
  };
  const bundle = await pluginDirectorySource(
    "demo",
    [
      { path: "plugin.ts", source: "export default 1;" },
      { path: "plugin.lock.json", source: JSON.stringify(lock) },
      { path: "vendor/tools/index.ts", source },
    ],
    hashSource,
  );
  const draft = {
    draftId: "author",
    workspaceId: "here",
    title: bundle.title,
    status: "ready",
    revision: 2,
    previewRevision: 2,
    previewDigest: await hashSource("build"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
    actionPermissions: [{ id: "run", uses: ["host.full", "state.read"] }],
  } satisfies PluginDraft;
  const api = { exportSource: vi.fn().mockResolvedValue(bundle), draft: vi.fn().mockResolvedValue(draft) };
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "here",
    api,
  } as unknown as PluginTarget;
  const save = vi
    .spyOn(platformIO, "saveClientFileDetailed")
    .mockResolvedValue({ saved: true, filename: "demo.patch" });
  try {
    const view = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ExportSource target={target} disabled={false} draft={draft} />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Prepare a contribution" }));
    fireEvent.change(await view.findByLabelText("One-line summary"), { target: { value: "Example" } });
    fireEvent.change(view.getByLabelText("Author or team"), { target: { value: "Team" } });
    fireEvent.change(view.getByLabelText("Open-source license"), { target: { value: "MIT" } });
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    expect(await view.findByText("Full system access")).toBeTruthy();
    expect(view.getByText("host.full, state.read")).toBeTruthy();
    expect(view.getByText("Bundled dependencies")).toBeTruthy();
    expect(view.getByText("tools")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Save Git patch" })).toBeNull();
    const catalog = new File(["\uFEFF{}\r\n"], "catalog.json");
    const choose = () =>
      fireEvent.change(view.getByLabelText(i18n.t("plugins.submit.attach")), { target: { files: [catalog] } });
    choose();
    const patch = await view.findByRole("button", { name: "Save Git patch" });
    expect(view.getByRole("button", { name: "Save ZIP" })).toBeTruthy();
    const read = vi.spyOn(catalog, "arrayBuffer").mockResolvedValueOnce(new TextEncoder().encode("{}\r\n").buffer);
    fireEvent.click(patch);
    expect(await view.findByText(i18n.t("plugins.submit.invalidCatalog"))).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    read.mockRestore();
    choose();
    fireEvent.click(await view.findByRole("button", { name: "Save Git patch" }));
    expect(await view.findByText("git apply --check demo.patch")).toBeTruthy();
    expect(view.getByText("git apply demo.patch")).toBeTruthy();
    expect(api.exportSource).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    const file = save.mock.calls[0]?.[0];
    expect(file?.filename).toBe("demo.patch");
    expect(file?.blob?.type).toBe("text/x-patch");
    const patchText = await file?.blob?.text();
    expect(patchText).toContain("b/catalog.json");
    expect(patchText).toContain("-\uFEFF{}\r\n");
    expect(patchText).toContain("b/plugins/demo/vendor/tools/index.ts");
  } finally {
    save.mockRestore();
  }
});

it("reviews an existing plugin as a local patch, keeps the original credit and checks the old files before saving", async () => {
  const bundle = await pluginDirectorySource(
    "new-draft",
    [
      { path: "plugin.tsx", source: "export default 1;" },
      { path: "rows.ts", source: "export const rows = [];" },
    ],
    hashSource,
  );
  const draft = {
    draftId: "author",
    workspaceId: "here",
    title: bundle.title,
    status: "ready",
    revision: 2,
    previewRevision: 2,
    previewDigest: await hashSource("test"),
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
  } satisfies PluginDraft;
  const api = { exportSource: vi.fn().mockResolvedValue(bundle), draft: vi.fn().mockResolvedValue(draft) };
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "here",
    api,
  } as unknown as PluginTarget;
  const save = vi
    .spyOn(platformIO, "saveClientFileDetailed")
    .mockResolvedValueOnce({ saved: false, canceled: true })
    .mockRejectedValueOnce(Error("EACCES /private/demo.patch"))
    .mockResolvedValue({ saved: true, filename: "review (2).patch" });
  try {
    const view = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ExportSource target={target} disabled={false} draft={draft} />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Prepare a contribution" }));
    fireEvent.click(await view.findByRole("button", { name: "Update an existing plugin" }));
    const choose = (label: string, file: File) =>
      fireEvent.change(view.getByLabelText(label), { target: { files: [file] } });
    const old = new File(["export default 0;"], "demo.tsx");
    choose(
      "Choose catalog.json",
      new File(
        [JSON.stringify({ demo: { summary: "Original", attribution: "Authors", license: "ISC" } })],
        "catalog.json",
      ),
    );
    await view.findByText("catalog.json");
    choose("Choose original file", new File(["export default 0;"], "other.tsx"));
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    expect(await view.findByText(/Check the catalog ID/)).toBeTruthy();
    choose("Choose original file", old);
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    expect(await view.findByText("Authors")).toBeTruthy();
    expect(view.getByText("ISC")).toBeTruthy();
    expect(view.getByText("Removed")).toBeTruthy();
    expect(view.getByText("plugins/demo.tsx")).toBeTruthy();
    expect(view.getByText("plugins/demo/rows.ts")).toBeTruthy();
    const patch = view.getByRole("button", { name: "Save Git patch" });
    const read = vi.spyOn(old, "arrayBuffer").mockResolvedValueOnce(new TextEncoder().encode("edited").buffer);
    fireEvent.click(patch);
    expect(await view.findByText(/The plugin changed/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    read.mockRestore();
    fireEvent.click(view.getByRole("button", { name: "Back" }));
    fireEvent.click(view.getByRole("button", { name: "Continue" }));
    fireEvent.click(await view.findByRole("button", { name: "Save Git patch" }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledOnce();
      expect((view.getByRole("button", { name: "Save Git patch" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(view.getByRole("button", { name: "Save Git patch" }));
    await view.findByText(i18n.t("media.downloadFailed"));
    expect(view.queryByText(/EACCES/)).toBeNull();
    expect(view.getByText("Authors")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Save Git patch" }));
    expect(await view.findByText('git apply "review (2).patch"')).toBeTruthy();
    expect(view.getByText('git apply --check "review (2).patch"')).toBeTruthy();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ filename: "demo.patch", mode: "save-as" }));
    const text = await save.mock.calls.at(-1)?.[0].blob?.text();
    expect(text).toContain("deleted file mode 100644");
    expect(text).toContain("plugins/demo/rows.ts");
    expect(text).not.toContain("catalog.json");
  } finally {
    save.mockRestore();
  }
});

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

it("recovers only reversible ZIP titles and keeps differently numbered roots separate", async () => {
  const digest = "abcdef012345".padEnd(64, "a");
  const root = "ramulus-source-daily-notes-abcdef012345";
  const fallback = "ramulus-source-abcdef012345";
  expect(sourceZipName("Daily Notes", digest)).toBe(`${root}.zip`);
  for (const title of ["每日笔记", "API Tools", "Private Key"])
    expect(sourceZipName(title, digest)).toBe(`${fallback}.zip`);
  const file = (folder: string, name = "plugin.ts") =>
    Object.defineProperty(new File(["export {}"], name), "webkitRelativePath", { value: `${folder}/${name}` });
  for (const suffix of [" (1)", " 2"]) {
    const bundle = await readPluginDirectory([file(root + suffix)]);
    expect(bundle.title).toBe("Daily Notes");
    expect(bundle.sourceDigest).not.toBe(digest);
    expect((await readPluginDirectory([file(fallback + suffix)])).title).toBe("Ramulus Source Abcdef012345");
  }
  const first = file(`${root} (1)`);
  const read = vi.spyOn(first, "arrayBuffer");
  await expect(readPluginDirectory([first, file(`${root} 2`, "lib.ts")])).rejects.toThrow();
  await expect(readPluginDirectory([first, file(`${root} (1)`, ".env")])).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  for (const folder of ["daily-notes (1)", "ramulus-source-notes-bad 2", `${root} copy`])
    await expect(readPluginDirectory([file(folder)])).rejects.toThrow();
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
  const releaseSource = vi.fn().mockResolvedValue(true);
  const command = vi.fn();
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "space",
    api: { prepareSource, registry, prepareRegistry, releaseSource },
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
  expect(view.getByText("No matching plugins")).toBeTruthy();
  fireEvent.change(search, { target: { value: first.path } });
  fireEvent.click(view.getByText("Try as draft"));
  const cancel = await view.findByText("Cancel");
  expect(view.queryByText("space")).toBeNull();
  fireEvent.click(view.getByText(/Source and changes · 1/));
  expect(view.getAllByText("usage.ts").length).toBeGreaterThan(1);
  fireEvent.click(cancel);
  await waitFor(() => expect(view.queryByText("Cancel")).toBeNull());
  expect(prepareRegistry).toHaveBeenCalledOnce();
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith(
    "space",
    expect.objectContaining({ handle: "verified" }),
    target.session,
  );
  expect(registry).toHaveBeenCalledOnce();
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("does not contact the community registry when opening a team directory or returning from it", async () => {
  const registry = vi.fn().mockResolvedValue({
    registry: { revision: 0, entries: [] },
    status: "bundled",
    checkedAt: 0,
    online: false,
  });
  const directory = vi.fn().mockResolvedValue({ name: "Team", sourceId: "one", entries: [] });
  const target = {
    operator: true,
    online: true,
    session: new AbortController().signal,
    workspaceId: "space",
    api: { registry, directory },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <ImportSource directory registry gallery target={target} disabled={false} select={vi.fn()} />
      </OverlayProvider>
    </I18nProvider>,
  );
  fireEvent.click(view.getByText("Private directory"));
  expect(await view.findByText("Team")).toBeTruthy();
  fireEvent.click(view.getByText("Back"));
  expect(directory).toHaveBeenCalledOnce();
  expect(registry).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Community picks"));
  expect(await view.findByRole("searchbox")).toBeTruthy();
  expect(registry).toHaveBeenCalledOnce();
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
      <PackageUpdate target={target} features={[]} draft={draft} disabled={false} commit={(save) => void save()} />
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
