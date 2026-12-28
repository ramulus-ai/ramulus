import type { PluginChanges, PluginInstallation, PluginRun } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { PluginTarget } from "./connection.ts";
import { PreviousPluginFrame } from "./PluginView.tsx";

const i18n = createI18n("en");
const item: PluginInstallation = {
  installationId: "installed",
  workspaceId: "w",
  generation: 2,
  installedGeneration: 1,
  title: "Summary",
  actions: ["open"],
  origin: "private",
  status: "active",
  digest: "a".repeat(64),
};
const prior: PluginRun = {
  runId: "original",
  workspaceId: "w",
  installationId: "installed",
  generation: 1,
  actionId: "open",
  mode: "read",
  status: "succeeded",
  seq: 5,
  frame: {
    protocol: 1,
    instance: "original",
    generation: 1,
    revision: 1,
    root: {
      kind: "panel",
      title: "Summary",
      key: "root",
      children: [
        { kind: "text", key: "headline", text: "Prior result" },
        { kind: "button", key: "button", label: "Update", event: "click" },
        { kind: "input", key: "filter", label: "Filter", value: "", event: "submit" },
      ],
    },
  },
};

function session(snapshot = prior) {
  const signal = new AbortController().signal;
  const run = vi.fn(async () => snapshot);
  const command = vi.fn();
  let notify!: (change: PluginChanges) => void;
  const events = async function* (_workspace: string, _seq: number, signal: AbortSignal) {
    const batch = await new Promise<PluginChanges | null>((resolve) => {
      notify = resolve;
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    if (batch) yield batch;
  };
  const target = {
    id: "client",
    workspaceId: "w",
    online: true,
    session: signal,
    client: { command },
    api: { session: signal, run, events },
  } as unknown as PluginTarget;
  const view = (current = item, catalogSeq = 5) => (
    <I18nProvider i18n={i18n}>
      <PreviousPluginFrame target={target} generation={1} runId="original" item={current} catalogSeq={catalogSeq} />
    </I18nProvider>
  );
  return { view, run, command, notify: (batch: PluginChanges) => notify(batch) };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(["expired", "revoked"] as const)(
  "removes the prior frame on %s without replaying a command",
  async (status) => {
    const { view, run, command, notify } = session();
    const screen = render(view());
    expect(screen.queryByText("Prior result")).toBeNull();
    await act(async () => {});
    expect(screen.getByText("Prior result")).toBeTruthy();
    expect(run).toHaveBeenCalledExactlyOnceWith("w", "original", expect.any(AbortSignal));
    const inputs = screen.container.querySelectorAll<HTMLInputElement>("input,button");
    expect(inputs).toHaveLength(3);
    for (const input of inputs) expect(input.disabled).toBe(true);
    fireEvent.click(screen.getByText("Update"));
    fireEvent.submit(screen.container.querySelector("form")!);
    expect(command).not.toHaveBeenCalled();
    await act(async () =>
      notify({
        seq: 6,
        reset: false,
        events: [
          {
            seq: 6,
            type: "plugin.access.changed",
            resourceId: "original",
            revision: 1,
            workspaceId: "w",
            status,
          },
        ],
      }),
    );
    expect(screen.queryByText("Prior result")).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it("never extends the first deadline when another update arrives with the stream stalled", async () => {
  vi.useFakeTimers();
  const { view, run } = session();
  const screen = render(view());
  await act(async () => vi.advanceTimersByTimeAsync(24000));
  expect(screen.getByText("Prior result")).toBeTruthy();
  run.mockResolvedValueOnce({ ...prior, seq: 6 });
  screen.rerender(view({ ...item, generation: 3 }, 6));
  expect(screen.queryByText("Prior result")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(5999));
  expect(screen.getByText("Prior result")).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.queryByText("Prior result")).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
});

it("does not fetch old data for other workspaces, reinstalls, absent identity or unavailable actions", async () => {
  const { view, run } = session();
  const { installedGeneration: _, ...legacy } = item;
  for (const next of [
    { ...item, workspaceId: "other" },
    { ...item, installedGeneration: 2 },
    legacy,
    { ...item, unavailableActions: ["open"] },
    { ...item, status: "disabled" as const },
  ]) {
    const screen = render(view(next));
    await act(async () => {});
    expect(screen.container.textContent).toBe("");
    screen.unmount();
  }
  expect(run).not.toHaveBeenCalled();
});

it.each([
  { seq: 4 },
  { workspaceId: "elsewhere" },
  { installationId: "other" },
  { generation: 2 },
  { runId: "other" },
  { actionId: "other" },
  { mode: "sample" as const },
  { status: "cancelled" as const },
  { diagnostic: { code: "stale_frame" as const, retry: "refresh" as const } },
])("ignores responses outside the original read %j", async (override) => {
  const { view, run } = session({ ...prior, ...override });
  const screen = render(view());
  await act(async () => {});
  expect(run).toHaveBeenCalledTimes(1);
  expect(screen.container.textContent).toBe("");
});
