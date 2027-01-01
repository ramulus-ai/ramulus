import type { HostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { PluginTarget } from "./connection.ts";
import { WorkspaceWatch } from "./WorkspaceWatch.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const release = vi.fn(),
    unsubscribe = vi.fn(),
    refresh = vi.fn();
  const controller = new AbortController();
  const target = {
    online: true,
    operator: true,
    address: "host/workspace",
    session: controller.signal,
  } as PluginTarget;
  let notify: (id: string) => void = () => {};
  const watch = vi.fn(() => release);
  const host = {
    watchWorkspaceChanges: watch,
    subscribeWorkspaceFilesInvalidated(fn: typeof notify) {
      notify = fn;
      return unsubscribe;
    },
  } as unknown as HostStore;
  const i18n = createI18n("en");
  const display = (ready: boolean, failed = false) => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <WorkspaceWatch target={target} ready={ready} failed={failed} refresh={refresh} />
      </HostProvider>
    </I18nProvider>
  );
  const view = render(display(true));
  const toggle = () => fireEvent.click(view.getByRole("switch"));
  const advance = () =>
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  return {
    toggle,
    release,
    unsubscribe,
    refresh,
    watch,
    advance,
    view,
    display,
    controller,
    dirty: (id = target.address) => act(() => notify(id)),
  };
}

it("coalesces only the visible workspace and waits for the previous run to finish", () => {
  const f = fixture();
  expect(f.watch).not.toHaveBeenCalled();
  f.toggle();
  expect(f.watch).toHaveBeenCalledWith("host/workspace");
  f.advance();
  expect(f.refresh).toHaveBeenCalledOnce();
  f.dirty("other/workspace");
  f.advance();
  expect(f.refresh).toHaveBeenCalledOnce();
  f.view.rerender(f.display(false));
  for (let n = 0; n < 40; n++) f.dirty();
  f.advance();
  expect(f.refresh).toHaveBeenCalledOnce();
  f.view.rerender(f.display(true));
  f.advance();
  expect(f.refresh).toHaveBeenCalledTimes(2);
  f.dirty();
  f.toggle();
  f.advance();
  expect(f.refresh).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.unsubscribe).toHaveBeenCalledOnce();
});

it.each(["session", "failure", "unmount"])("retires pending work on %s", (reason) => {
  const f = fixture();
  f.toggle();
  if (reason === "session") act(() => f.controller.abort());
  else if (reason === "failure") f.view.rerender(f.display(false, true));
  else f.view.unmount();
  f.advance();
  expect(f.refresh).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.unsubscribe).toHaveBeenCalledOnce();
});
