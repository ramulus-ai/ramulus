import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { ComputerKeyboardSheet } from "./ComputerKeyboardSheet.tsx";

afterEach(cleanup);

it.each([
  ["darwin", "⌘", "Command"],
  ["win32", "Win", "Windows"],
  ["linux", "Super", "Super"],
  [null, "⌘", "Command"],
] as const)("uses the dock modifier labels for %s and exposes no inactive tabs", (remoteOs, glyph, label) => {
  const toggle = vi.fn();
  const send = vi.fn();
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ComputerKeyboardSheet
        open
        remoteOs={remoteOs}
        stickyModifiers={["meta"]}
        onSendKey={send}
        onToggleModifier={toggle}
        onClose={() => {}}
      />
    </I18nProvider>,
  );
  expect(screen.queryByRole("tab")).toBeNull();
  const meta = screen.getByRole("button", { name: `Sticky modifier ${label}`, pressed: true });
  expect(meta.textContent).toBe(glyph);
  fireEvent.click(meta);
  expect(toggle).toHaveBeenCalledWith("meta");
  fireEvent.click(screen.getByRole("button", { name: "C" }));
  expect(send).toHaveBeenCalledWith("c", undefined);
});
