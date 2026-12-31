import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginCatalog, PluginInstallation } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { PluginTarget } from "../../plugins/connection.ts";
import * as plugins from "../../plugins/WorkspacePlugins.tsx";
import type { Overlays } from "../../ui/overlays.tsx";
import { SelectionTools, type ToolMenu } from "./SelectionTools.tsx";

it("explains oversized selections only when every authorized text action is over its byte limit", () => {
  const editor = new EditorView({ doc: "河".repeat(41) + "x".repeat(16384) });
  const menu: { current: ToolMenu | null } = { current: null };
  const target = {
    workspaceId: "w",
    operator: true,
    online: true,
    session: new AbortController().signal,
  } as PluginTarget;
  const tool = (title: string, maxBytes: number): PluginInstallation => ({
    installationId: title,
    title,
    workspaceId: "w",
    origin: "private",
    status: "active",
    generation: 1,
    digest: "a".repeat(64),
    entry: "script",
    actions: ["format"],
    textActions: [{ actionId: "format", maxBytes }],
  });
  const data: PluginCatalog = {
    items: [tool("Short", 120)],
    canManage: true,
    safeMode: { enabled: false, revision: 1 },
    cursor: null,
    seq: 1,
  };
  vi.spyOn(plugins, "usePluginList").mockReturnValue({ target, data, offline: false, refresh: vi.fn() });
  const open = vi.spyOn(plugins, "openPlugin").mockResolvedValue(undefined);
  const select = (head: number) => editor.dispatch({ selection: { anchor: 0, head } });
  try {
    render(
      <I18nProvider i18n={createI18n("en")}>
        <SelectionTools
          workspace="w"
          overlays={{} as Overlays}
          view={{ current: editor }}
          version={{ current: 0 }}
          menu={menu}
        />
      </I18nProvider>,
    );
    const read = () => menu.current!();
    expect(read()).toEqual([]);
    select(40);
    expect(read()).toMatchObject([{ label: "Short", run: expect.any(Function) }]);
    select(41);
    expect(read()).toEqual([{ icon: "puzzle", label: "Text plugins", disabled: "Use up to 120 bytes of text." }]);
    data.items.push(tool("Long", 123));
    expect(read()).toMatchObject([{ label: "Long", run: expect.any(Function) }]);
    select(editor.state.doc.length);
    const slice = vi.spyOn(EditorState.prototype, "sliceDoc");
    expect(read()).toMatchObject([{ disabled: "Use up to 123 bytes of text." }]);
    data.canManage = false;
    expect(read()).toEqual([]);
    expect(slice).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    cleanup();
    editor.destroy();
    vi.restoreAllMocks();
  }
});
