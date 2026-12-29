// @vitest-environment happy-dom
import { createResourceCache, HostRequestError, type HostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { Markdown } from "../../markdown.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { VisualizationReference } from "./VisualizationReference.tsx";

afterEach(cleanup);

function marker(path: string) {
  return `\uE200visualize\uE202${JSON.stringify({ path, title: "Gesture study", mode: "wide" })}\uE201`;
}

function setup(text: string) {
  const readFile = vi.fn().mockResolvedValue({ text: "<div>Figure</div>", size: 17, truncated: false });
  const host = { client: { readFile }, resources: createResourceCache() } as unknown as HostStore;
  const view = (value: string) => (
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={host}>
        <Markdown text={value} renderVisualizations workspaceId="tablet~ws" workspacePath="/work" />
      </HostProvider>
    </I18nProvider>
  );
  const dom = render(view(text));
  return { ...dom, update: (value: string) => dom.rerender(view(value)), readFile };
}

it("resolves the literal path on the originating Host, preserving adjacent prose and shared reads", async () => {
  const ref = marker("/Volumes/Disk/test #1%20.html");
  const { container, readFile } = setup(`Before\n${ref}\nAfter\n\n${ref}`);
  await waitFor(() => expect(container.querySelectorAll('iframe[title="Gesture study"]')).toHaveLength(2));
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readFile).toHaveBeenCalledWith("tablet~hostfs_root", "Volumes/Disk/test #1%20.html", expect.anything());
  expect(container.textContent).toContain("Before");
  expect(container.textContent).toContain("After");
  expect(container.textContent).not.toContain("visualize");
  const frame = container.querySelector("iframe");
  expect(frame?.getAttribute("sandbox")).toBe("");
  expect(frame?.getAttribute("srcdoc")).toContain("<div>Figure</div>");
  expect(frame?.closest("[data-visualization]")?.getAttribute("data-visualization")).toBe("wide");
});

it("leaves code examples literal and never reads incomplete or non-file references", () => {
  const quoted = marker("/work/example.html");
  const { container, readFile, update } = setup(`\`\`\`text\n${quoted}\n\`\`\`\n\n\`${quoted}\``);
  expect(container.textContent).toContain(quoted);
  for (const text of [marker("https://example.test/demo.html"), quoted.slice(0, -1), marker("/work/data.txt")]) {
    update(text);
    expect(screen.getByRole("status").textContent).toContain("no readable Host file");
    expect(container.textContent).not.toContain("visualize");
  }
  expect(readFile).not.toHaveBeenCalled();
});

it("opens oversized references on the original Host without running a partial document in chat", async () => {
  const readFile = vi.fn().mockResolvedValue({ text: "<script>", size: 4 * 1024 * 1024, truncated: true });
  const host = { client: { readFile }, resources: createResourceCache() } as unknown as HostStore;
  const openTab = vi.fn();
  const shell = { openTab } as unknown as ShellApi;
  const i18n = createI18n("en");
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <ShellContext.Provider value={shell}>
          <VisualizationReference
            raw={marker("/other/report #1%20.html")}
            streaming={false}
            workspaceId="tablet~ws"
            workspacePath="/work"
          />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  const open = await screen.findByRole("button", { name: i18n.t("context.drawer.openFile") });
  expect(screen.getByRole("status").textContent).toContain("report #1%20.html");
  expect(screen.getByRole("status").textContent).toContain("4.0 MB");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(container.querySelector("iframe")).toBeNull();
  expect(openTab).not.toHaveBeenCalled();
  fireEvent.click(open);
  expect(openTab).toHaveBeenCalledWith("file:tablet~hostfs_root:other/report #1%20.html", {
    dest: "workbench",
    beside: true,
  });
  expect(readFile).toHaveBeenCalledTimes(1);
});

it("uses workspace access when possible and recovers a failed read without replaying the turn", async () => {
  const { readFile, update } = setup("Ready.");
  readFile.mockRejectedValueOnce(new HostRequestError(404, "file_access", "File not found"));
  update(marker("/work/figure.html"));
  expect(await screen.findByText("Couldn’t find “figure.html”")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByTitle("Gesture study")).toBeTruthy();
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledWith("tablet~ws", "figure.html", expect.anything());
});
