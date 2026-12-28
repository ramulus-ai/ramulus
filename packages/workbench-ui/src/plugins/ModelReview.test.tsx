import type { PluginRun } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { ModelReview } from "./ModelReview.tsx";
import { RunDisplay } from "./PluginView.tsx";

afterEach(cleanup);

it.each([true, false])("can cancel a receiving review with a rendered panel set to %s", async (panel) => {
  const command = vi.fn(async (_type, _args, commandId) => ({ status: "accepted", commandId }));
  const target = {
    workspaceId: "w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    client: { command },
  } as unknown as PluginTarget;
  const requestDigest = "a".repeat(64);
  const run: PluginRun = {
    runId: "review",
    workspaceId: "w",
    installationId: "i",
    generation: 1,
    actionId: "check",
    mode: "read",
    status: "running",
    seq: 1,
    model: { status: "sending", requestDigest },
    progress: {
      type: "plugin.progress",
      phase: "delivering",
      runId: "review",
      ordinal: 1,
      completed: 1234,
      total: 16384,
    },
    ...(panel
      ? {
          frame: {
            protocol: 1,
            instance: "review",
            generation: 1,
            revision: 1,
            root: {
              kind: "panel",
              title: "Open panel",
              key: "panel",
              children: [{ kind: "button", key: "btn", label: "Update", event: "click" }],
            },
          },
        }
      : {}),
  };
  const display = (run: PluginRun) => (
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <RunDisplay run={run} target={target} refresh={vi.fn()} offline={false} />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(display(run));
  expect(view.getByText(/1,234 bytes/)).toBeTruthy();
  expect(view.queryByRole("progressbar")).toBeNull();
  if (panel) expect(view.getByRole("button", { name: "Update" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith(
      "plugin.cancel",
      { runId: "review", workspaceId: "w" },
      expect.any(String),
    ),
  );
  view.rerender(display({ ...run, status: "cancelled", model: { status: "unknown", requestDigest } }));
  expect(view.getByText(/won’t be sent again/)).toBeTruthy();
  expect(view.queryByText(/1,234 bytes/)).toBeNull();
  view.rerender(
    display({ ...run, status: "succeeded", model: { status: "completed", requestDigest, usage: { outputTokens: 9 } } }),
  );
  expect(view.getByText(/In — · Out 9/)).toBeTruthy();
});

async function start(mode: "applied" | "skipped" | "mismatch" | "failed") {
  const account = {
    id: "test",
    revision: "d".repeat(64),
    recipient: "http://127.0.0.1:1234/v1/chat/completions",
    label: "Local fixture",
  };
  const diff = "+const privateName = 1;",
    transformed = "+const renamed = 1;";
  const reviewModel = vi.fn(async (_workspace, request) => {
    if (request.kind === "selection")
      return {
        kind: "selection",
        accounts: [account],
        diff,
        version: "a".repeat(64),
        path: "file.ts",
        transforms: ["redact"],
      };
    if (request.kind === "models") return { kind: "models", models: ["fixture"] };
    if (mode === "failed") throw Object.assign(Error("invalid"), { code: "incompatible_contract" });
    const excerpt = mode === "skipped" ? diff : transformed;
    return {
      kind: "review",
      account,
      version: request.version,
      from: 1,
      to: 1,
      model: "fixture",
      handle: "issued",
      requestDigest: "b".repeat(64),
      expiresAt: Date.now() + 60000,
      transform: { ...request.transform, status: mode === "skipped" ? "skipped" : "applied", excerpt },
      content: `${request.instruction}\n\n${mode === "mismatch" ? diff : excerpt}`,
    };
  });
  const command = vi.fn(async (_type, _args, commandId) => ({ status: "accepted", commandId }));
  const target = {
    workspaceId: "w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    api: { reviewModel },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <ModelReview delegate={false} runId="run" state={{ status: "available" }} refresh={vi.fn()} target={target} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  fireEvent.click(view.getByText("Review with a model"));
  fireEvent.click(await view.findByText("Local fixture"));
  fireEvent.click(await view.findByText("redact"));
  if (mode === "skipped") fireEvent.click(view.getByRole("switch"));
  fireEvent.click(view.getByText("Review before sending"));
  await waitFor(() => expect(reviewModel).toHaveBeenCalledTimes(3));
  expect(reviewModel.mock.calls[2]?.[1].transform).toEqual({ actionId: "redact", required: mode !== "skipped" });
  expect(command).not.toHaveBeenCalled();
  return { view, command, diff, transformed };
}
it("shows the final excerpt and sends only the approval handle after a separate confirmation", async () => {
  const { view, command, diff, transformed } = await start("applied");
  expect(await view.findByText(transformed)).toBeTruthy();
  expect(view.queryByText(diff)).toBeNull();
  fireEvent.click(view.getByText("Send"));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
    "plugin.model.send",
    { workspaceId: "w", runId: "run", handle: "issued", requestDigest: "b".repeat(64) },
  ]);
});
it("labels the unmodified excerpt after an optional failure and defaults back to mandatory processing", async () => {
  const { view, diff } = await start("skipped");
  expect(await view.findByText(/Review the original text/)).toBeTruthy();
  expect(view.getByText(diff)).toBeTruthy();
  fireEvent.click(view.getByText("Back"));
  fireEvent.click(view.getByText("redact"));
  fireEvent.click(view.getByText("redact"));
  expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("true");
});
it.each(["failed", "mismatch"] as const)("withholds submission when processing is %s", async (mode) => {
  const { view, command } = await start(mode);
  expect(await view.findByText(mode === "failed" ? /Local processing failed/ : /message or destination/)).toBeTruthy();
  expect(view.queryByText("Send")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});
