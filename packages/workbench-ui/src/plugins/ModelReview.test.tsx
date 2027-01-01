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
  view.rerender(
    display({
      ...run,
      status: "succeeded",
      model: {
        status: "completed",
        requestDigest,
        responseHook: "applied",
        usageHook: "delivered",
        usage: { outputTokens: 9 },
      },
    }),
  );
  expect(view.getByText("Processed by the plugin")).toBeTruthy();
  expect(view.getByText("Token counts delivered")).toBeTruthy();
  view.rerender(
    display({
      ...run,
      status: "succeeded",
      model: { status: "completed", requestDigest, responseHook: "skipped", usageHook: "unknown" },
    }),
  );
  expect(view.getByText(/couldn’t process/)).toBeTruthy();
  expect(view.getByText(/may have run/)).toBeTruthy();
  expect(view.queryByText(/Showing the original reply/)).toBeNull();
  expect(view.queryByText("Token counts delivered")).toBeNull();
});

async function start(
  mode:
    | "applied"
    | "skipped"
    | "mismatch"
    | "failed"
    | "hook"
    | "hook-stale"
    | "hook-mismatch"
    | "callbacks"
    | "callbacks-mismatch",
) {
  const trusted = mode.startsWith("hook");
  let account = {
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
        eventHooks: ["observe"],
        responseHooks: ["format"],
        usageHooks: ["meter"],
        ...(trusted ? { hooks: ["redact"] } : { transforms: ["redact"] }),
      };
    if (request.kind === "models") return { kind: "models", models: ["fixture"] };
    if (trusted && !request.transform.hookRunId)
      return {
        kind: "hook",
        runId: "run",
        version: request.version,
        from: 1,
        to: 1,
        principal: "tester",
        binding: "e".repeat(64),
        handle: "process",
        requestDigest: "f".repeat(64),
        expiresAt: Date.now() + 60000,
        actionId: "redact",
        required: true,
        excerpt: mode === "hook-mismatch" ? "other lines" : diff,
      };
    if (mode === "failed") throw Object.assign(Error("invalid"), { code: "incompatible_contract" });
    const excerpt = mode === "skipped" ? diff : transformed;
    return {
      kind: "review",
      ...(request.callbacks
        ? {
            callbacks: {
              ...request.callbacks,
              ...(mode === "callbacks-mismatch" ? { onEvent: "other" } : {}),
              binding: "e".repeat(64),
              principal: "tester",
            },
          }
        : {}),
      account,
      version: request.version,
      from: 1,
      to: 1,
      model: "fixture",
      handle: "issued",
      requestDigest: "b".repeat(64),
      expiresAt: Date.now() + 60000,
      transform: {
        ...request.transform,
        ...(trusted ? { hook: { runId: request.transform.hookRunId, binding: "e".repeat(64) } } : {}),
        status: mode === "skipped" ? "skipped" : "applied",
        excerpt,
      },
      content: `${request.instruction}\n\n${mode === "mismatch" ? diff : excerpt}`,
    };
  });
  const command = vi.fn(async (_type, _args, commandId) => {
    if (mode === "hook-stale") {
      account = { ...account, revision: "c".repeat(64), label: "Updated fixture" };
      return { status: "rejected", commandId, error: { code: "scope_changed" } };
    }
    return { status: "accepted", commandId, result: { runId: "processed" } };
  });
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
  expect(view.getByText("format").closest("button")?.getAttribute("aria-pressed")).toBe("false");
  expect(view.getByText("meter").closest("button")?.getAttribute("aria-pressed")).toBe("false");
  expect(view.getByText("observe").closest("button")?.getAttribute("aria-pressed")).toBe("false");
  if (mode.startsWith("callbacks")) {
    fireEvent.click(view.getByText("observe"));
    fireEvent.click(view.getByText("format"));
    fireEvent.click(view.getByText("meter"));
  }
  if (mode === "skipped") fireEvent.click(view.getByRole("switch"));
  fireEvent.click(view.getByText(trusted ? "Review plugin input" : "Review before sending"));
  await waitFor(() => expect(reviewModel).toHaveBeenCalledTimes(3));
  expect(reviewModel.mock.calls[2]?.[1].transform).toEqual({ actionId: "redact", required: mode !== "skipped" });
  expect(reviewModel.mock.calls[2]?.[1].callbacks).toEqual(
    mode.startsWith("callbacks") ? { onEvent: "observe", onResponse: "format", onUsage: "meter" } : undefined,
  );
  expect(command).not.toHaveBeenCalled();
  return { view, command, reviewModel, diff, transformed };
}
it("discloses distinct recipients before handing off a reply or token counts", async () => {
  const { view, command } = await start("callbacks");
  expect(await view.findByText("Only byte and update counts go to observe")).toBeTruthy();
  expect(await view.findByText("Full reply goes to format")).toBeTruthy();
  expect(view.getByText("Only token counts and status go to meter")).toBeTruthy();
  expect(view.getByText(/account tester/)).toBeTruthy();
  fireEvent.click(view.getByText("Send"));
  expect(
    await view.findByText(
      /Only byte and update counts go to observe.*Full reply goes to format.*Only token counts and status go to meter/,
    ),
  ).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Confirm"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
});
it("blocks submission when the Host names another progress recipient", async () => {
  const { view, command } = await start("callbacks-mismatch");
  expect(await view.findByText(/message or destination/)).toBeTruthy();
  expect(view.queryByText("Send")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});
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
it("shows the exact input and system access before running a hook, then reviews the output separately", async () => {
  const { view, command, diff, transformed } = await start("hook");
  expect(await view.findByText(/account tester/)).toBeTruthy();
  expect(view.getByText(diff)).toBeTruthy();
  expect(view.queryByText("Send")).toBeNull();
  fireEvent.click(view.getByText("Back"));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Review plugin input"));
  fireEvent.click(await view.findByText("Run once"));
  expect(await view.findByText(transformed)).toBeTruthy();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.model.process",
    { workspaceId: "w", runId: "run", handle: "process", requestDigest: "f".repeat(64) },
    expect.any(String),
  );
  expect(view.getByText("Send")).toBeTruthy();
});
it("reloads a changed account without replaying the old hook approval", async () => {
  const { view, command, reviewModel } = await start("hook-stale");
  fireEvent.click(await view.findByText("Run once"));
  const refresh = await view.findByText("Refresh");
  expect(view.queryByText("Local fixture")).toBeNull();
  expect(view.queryByText("Run once")).toBeNull();
  expect(view.queryByText("Send")).toBeNull();
  expect(reviewModel).toHaveBeenCalledTimes(3);
  fireEvent.click(refresh);
  const updated = await view.findByText("Updated fixture");
  expect(reviewModel.mock.calls.at(-1)?.[1].kind).toBe("selection");
  fireEvent.click(updated);
  expect(await view.findByText("Review before sending")).toBeTruthy();
  expect(reviewModel.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "models", revision: "c".repeat(64) });
  expect(view.getByText("redact").closest("button")?.getAttribute("aria-pressed")).toBe("false");
  expect(view.queryByText("Run once")).toBeNull();
  expect(view.queryByText("Send")).toBeNull();
  expect(command).toHaveBeenCalledTimes(1);
});
it("withholds trusted execution on a changed excerpt", async () => {
  const { view, command } = await start("hook-mismatch");
  expect(await view.findByText(/message or destination/)).toBeTruthy();
  expect(view.queryByText("Run once")).toBeNull();
  expect(command).not.toHaveBeenCalled();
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
