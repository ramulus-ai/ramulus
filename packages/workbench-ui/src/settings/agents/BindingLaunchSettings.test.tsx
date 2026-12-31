// @vitest-environment happy-dom
import { type ExecutorBindingsClient, HostRequestError } from "@ramulus/client";
import type { ExecutorBinding } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { BindingLaunchSettings } from "./BindingLaunchSettings.tsx";

afterEach(cleanup);

const initial: ExecutorBinding = {
  executor: "codex",
  scope: { kind: "executor_default" },
  id: "default",
  target: { kind: "isolated_profile", profileId: "first" },
  updatedAt: 10,
  envOverrides: { EXTRA: "keep", HTTP_PROXY: "http-first", HTTPS_PROXY: "https-first" },
  customBinary: "/synthetic/first",
};
const newer: ExecutorBinding = {
  ...initial,
  target: { kind: "isolated_profile", profileId: "second" },
  updatedAt: 11,
  envOverrides: { EXTRA: "keep", HTTP_PROXY: "http-second", HTTPS_PROXY: "https-second" },
  customBinary: "/synthetic/second",
};

function editor(supported = true) {
  const i18n = createI18n("en");
  const onSaved = vi.fn();
  const upsert = vi.fn<ExecutorBindingsClient["upsert"]>();
  const updateLaunch = vi.fn<NonNullable<ExecutorBindingsClient["updateLaunch"]>>().mockResolvedValue(newer);
  const list = vi.fn<ExecutorBindingsClient["list"]>().mockResolvedValue([newer]);
  const client = { updateLaunch, list, upsert, remove: vi.fn() };
  const form = (binding: ExecutorBinding | undefined) => (
    <I18nProvider i18n={i18n}>
      <BindingLaunchSettings
        executor="codex"
        binding={binding}
        client={client}
        supported={supported}
        connected
        hydrated
        onSaved={onSaved}
      />
    </I18nProvider>
  );
  const view = render(form(initial));
  return {
    upsert,
    updateLaunch,
    list,
    onSaved,
    publish: (binding: ExecutorBinding | undefined) => view.rerender(form(binding)),
    save: screen.getByRole<HTMLButtonElement>("button", { name: "Save" }),
    proxy: screen.getByLabelText<HTMLInputElement>("Proxy & environment overrides"),
    binary: screen.getByLabelText<HTMLInputElement>("Custom binary path override"),
  };
}

it.each(["event-first", "response-first"] as const)(
  "keeps a dirty proxy draft on conflict and requires an explicit reload (%s)",
  async (order) => {
    const ui = editor();
    fireEvent.change(ui.proxy, { target: { value: "draft" } });
    if (order === "event-first") {
      ui.publish(newer);
      expect(ui.save.disabled).toBe(true);
      fireEvent.click(ui.save);
      expect(ui.updateLaunch).not.toHaveBeenCalled();
    } else {
      ui.updateLaunch.mockRejectedValueOnce(new HostRequestError(409, "binding_changed", "changed"));
      fireEvent.click(ui.save);
      await screen.findByRole("alert");
      expect(ui.updateLaunch.mock.calls).toEqual([
        [
          {
            executor: "codex",
            scope: initial.scope,
            expectedRevision: 10,
            envPatch: { HTTP_PROXY: "draft", HTTPS_PROXY: "draft" },
          },
        ],
      ]);
    }
    expect(ui.save.disabled).toBe(true);
    expect(ui.proxy.value).toBe("draft");
    expect(ui.binary.value).toBe(initial.customBinary);
    expect(ui.list).not.toHaveBeenCalled();
    expect(ui.onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload settings" }));
    await waitFor(() => expect(ui.proxy.value).toBe("https-second"));
    expect(ui.binary.value).toBe(newer.customBinary);
    expect(ui.list).toHaveBeenCalledWith("codex");
    fireEvent.change(ui.binary, { target: { value: "" } });
    // A delayed event for the just-reloaded version does not invalidate a newer draft.
    ui.publish(newer);
    expect(ui.save.disabled).toBe(false);
    fireEvent.click(ui.save);
    await waitFor(() => expect(ui.onSaved).toHaveBeenCalledOnce());
    expect(ui.updateLaunch).toHaveBeenLastCalledWith({
      executor: "codex",
      scope: initial.scope,
      expectedRevision: 11,
      customBinary: null,
    });
    expect(ui.upsert).not.toHaveBeenCalled();
  },
);

it("clears just the proxy keys and creates launch settings with a null revision for a new scope", async () => {
  const ui = editor();
  fireEvent.change(ui.proxy, { target: { value: "" } });
  fireEvent.click(ui.save);
  await waitFor(() => expect(ui.onSaved).toHaveBeenCalledOnce());
  expect(ui.updateLaunch).toHaveBeenCalledWith({
    executor: "codex",
    scope: initial.scope,
    expectedRevision: 10,
    envPatch: { HTTP_PROXY: null, HTTPS_PROXY: null },
  });
  ui.publish(undefined);
  fireEvent.change(ui.binary, { target: { value: "/synthetic/third" } });
  fireEvent.click(ui.save);
  await waitFor(() => expect(ui.onSaved).toHaveBeenCalledTimes(2));
  expect(ui.updateLaunch).toHaveBeenLastCalledWith({
    executor: "codex",
    scope: initial.scope,
    expectedRevision: null,
    customBinary: "/synthetic/third",
  });
  expect(ui.upsert).not.toHaveBeenCalled();
});

it("does not fall back to a full binding write on an older Host", () => {
  const ui = editor(false);
  expect(ui.proxy.disabled).toBe(true);
  expect(ui.binary.disabled).toBe(true);
  fireEvent.click(ui.save);
  expect(ui.updateLaunch).not.toHaveBeenCalled();
  expect(ui.upsert).not.toHaveBeenCalled();
});
