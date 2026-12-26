import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { type AttachMenuAction, ComposerAttachMenu } from "./ComposerAttachMenu.tsx";

const i18nEn = createI18n("en");

afterEach(cleanup);

function renderMenu(props: { attachments: AttachMenuAction[]; insert: AttachMenuAction[]; close?: () => void }) {
  const close = props.close ?? vi.fn();
  const res = render(
    <I18nProvider i18n={i18nEn}>
      <ComposerAttachMenu attachments={props.attachments} insert={props.insert} close={close} />
    </I18nProvider>,
  );
  return { ...res, close };
}

describe("ComposerAttachMenu", () => {
  it("keeps attachments, capture and insertion in one keyboard order", () => {
    const onImage = vi.fn();
    const onFile = vi.fn();
    const onScreen = vi.fn();
    const onWindow = vi.fn();
    const onAt = vi.fn();
    const onHash = vi.fn();
    const onSlash = vi.fn();
    const close = vi.fn();

    renderMenu({
      attachments: [
        { id: "image", label: "Add image…", detail: "Preview after sending", icon: "camera", run: onImage },
        { id: "file", label: "File", icon: "clip", run: onFile },
        { id: "capture-screen", label: "Capture screen", icon: "monitor", run: onScreen },
        { id: "capture-window", label: "Capture active window", icon: "frame", run: onWindow },
      ],
      insert: [
        { id: "mention", label: "Mention file or Agent", icon: "at", kbd: "@", run: onAt },
        { id: "changes", label: "Reference Git changes", icon: "commit", kbd: "#", run: onHash },
        { id: "slash", label: "Run command or Skill", icon: "term", kbd: "/", run: onSlash },
      ],
      close,
    });

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(7);
    for (const item of items) {
      expect(item.querySelector(':scope > .mi-icon-slot[aria-hidden="true"] > svg.i')).not.toBeNull();
    }
    expect(items[0]?.querySelector("small")?.textContent).toBe("Preview after sending");
    const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
    press("ArrowUp");
    expect(document.activeElement).toBe(items.at(-1));
    press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    press("Enter");
    expect(close).toHaveBeenCalledTimes(1);
    expect(onScreen).toHaveBeenCalledTimes(1);
  });

  it("triggers insert rows directly via @ / # / / shortcut keys while open", () => {
    const onHash = vi.fn();
    const close = vi.fn();
    renderMenu({
      attachments: [
        { id: "image", label: "Image", icon: "image", run: vi.fn() },
        { id: "file", label: "File", icon: "clip", run: vi.fn() },
      ],
      insert: [
        { id: "mention", label: "Mention file or Agent", icon: "at", kbd: "@", run: vi.fn() },
        { id: "changes", label: "Reference Git changes", icon: "commit", kbd: "#", run: onHash },
        { id: "slash", label: "Run command or Skill", icon: "term", kbd: "/", run: vi.fn() },
      ],
      close,
    });

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "#" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(onHash).toHaveBeenCalledTimes(1);
  });

  it("skips unavailable touch actions and shows a single reason for repeated restrictions", () => {
    const onImage = vi.fn();
    const onFile = vi.fn();
    const close = vi.fn();
    renderMenu({
      attachments: [
        {
          id: "photos",
          label: "Photo library",
          icon: "image",
          disabled: "This executor does not support image input",
          run: onImage,
        },
        {
          id: "camera",
          label: "Take photo",
          icon: "camera",
          disabled: "This executor does not support image input",
          run: onImage,
        },
        { id: "file", label: "Choose file", icon: "clip", run: onFile },
      ],
      insert: [{ id: "mention", label: "Mention file or Agent", icon: "at", run: vi.fn() }],
      close,
    });

    expect(screen.getAllByRole("menuitem")).toHaveLength(4);
    const note = screen.getByRole("note");
    expect(note.textContent).toBe("This executor does not support image input");

    // Disabled actions are skipped by keyboard navigation.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Choose file" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Photo library" }));
    expect(onImage).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // Enabled actions still work.
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose file" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(onFile).toHaveBeenCalledTimes(1);
  });
});
