import {
  type PluginSourceBundle,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceArchiveFiles,
  pluginSourceLimits,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { zipSync } from "fflate";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { hashSource, readPluginFile, sourceZipName } from "./community-files.ts";
import { SourcePicker } from "./SourcePicker.tsx";

afterEach(cleanup);
const encode = (text: string) => new TextEncoder().encode(text);
const zip = (entries: Record<string, Uint8Array>) => zipSync(entries, { level: 0, mtime: new Date(2000, 0, 1) });
const file = (bytes: Uint8Array, name = "notes.zip") => new File([new Uint8Array(bytes)], name);
const main = { "plugin.ts": encode("export default 1;") };

it("opens all 32 source files directly from the import and compare pickers without including a ZIP in checkout", async () => {
  const bundle = await pluginDirectorySource(
    "daily-notes",
    [
      { path: "plugin.tsx", source: "\uFEFFexport default 1;\r\n" },
      { path: "plugin.lock.json", source: "{}" },
      ...Array.from({ length: 30 }, (_, i) => ({ path: `lib/笔记/label${i}.ts`, source: 'export default "🌿";\r\n' })),
    ],
    hashSource,
  );
  const bytes = zip(await pluginSourceArchiveFiles(bundle, hashSource));
  const name = sourceZipName(bundle.title, bundle.sourceDigest).slice(0, -4);
  const choose = vi.fn<(read: () => Promise<PluginSourceBundle>) => void>();
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <SourcePicker disabled={false} choose={choose} />
      <SourcePicker compare disabled={false} choose={choose} />
      <SourcePicker checkout disabled={false} choose={choose} />
    </I18nProvider>,
  );
  const inputs = Array.from(view.container.querySelectorAll<HTMLInputElement>("input[accept]"));
  expect(inputs.map((item) => item.accept.includes(".zip"))).toEqual([true, true, false]);
  for (const [index, suffix] of [" (1)", " 2"].entries()) {
    fireEvent.change(inputs[index]!, { target: { files: [file(bytes, `${name}${suffix}.zip`)] } });
    await expect(choose.mock.calls[index]![0]()).resolves.toEqual(bundle);
  }
});

it("uses the desktop Save As title without trusting it for source identity", async () => {
  const bytes = zip({ ...main, "lib/lines.ts": encode("export const n = 1;") });
  const original = await readPluginFile(file(bytes, "line-tools.zip"));
  await expect(readPluginFile(file(bytes, "Line Tools 2.zip"))).resolves.toEqual({
    ...original,
    title: "Line Tools 2",
  });
});

it("preserves a named single-file CLI export even if the ZIP was renamed", async () => {
  const bundle = await pluginSingleSource("one-note.ts", "export default 1;", hashSource);
  expect(await readPluginFile(file(zip(await pluginSourceArchiveFiles(bundle, hashSource))))).toEqual(bundle);
});

it("rejects unsafe paths, duplicate entries, partial or corrupt archives and submission packages as a whole", async () => {
  const data = zip(main);
  const corrupt = data.slice();
  corrupt[30 + "plugin.ts".length] = 0x78;
  const duplicate = zip({ ...main, "a.ts": encode("a"), "b.ts": encode("b") });
  for (let offset = 0; offset < duplicate.length; offset++) {
    if (duplicate[offset] === 98 && duplicate[offset + 1] === 46) duplicate[offset] = 97;
  }
  for (const bad of [
    data.slice(0, -1),
    new Uint8Array([...data, 0]),
    corrupt,
    duplicate,
    zip({ "plugins/demo/plugin.ts": encode("x"), "catalog.json": encode("{}") }),
    zip({ ...main, "lib/x.ts": encode("1"), "Lib/x.ts": encode("2") }),
    zip({ ...main, "../escape.ts": encode("x") }),
    zip({ ...main, "bad.ts": new Uint8Array([255]) }),
    zip({ ...main, ".env": encode("x") }),
  ])
    await expect(readPluginFile(file(bad))).rejects.toThrow();
});

it("rejects compression, oversized members, excessive totals and a 33rd file before decoding text", async () => {
  const full = new Uint8Array(pluginSourceLimits.fileBytes);
  const extras = (n: number, body: Uint8Array) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`lib/${i}.ts`, body]));
  await expect(readPluginFile(file(zipSync({ ...main, "data.js": full }, { level: 9 })))).rejects.toThrow(
    "invalid_source",
  );
  for (const bad of [
    zip({ ...main, "large.ts": new Uint8Array(full.length + 1) }),
    zip({ ...main, ...extras(8, full) }),
    zip({ ...main, ...extras(32, encode("x")) }),
  ])
    await expect(readPluginFile(file(bad))).rejects.toThrow("quota_exceeded");
});
