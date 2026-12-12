import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BottomSheet } from "./ui/BottomSheet.tsx";
import { computeDraftFingerprint, getContinuityDeviceId } from "./workbench/model/draft-continuity.ts";

describe("Workbench UI performance optimizations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves the continuity device ID and hashes draft fingerprints without JSON.stringify allocations", () => {
    localStorage.clear();
    const first = getContinuityDeviceId();
    expect(first).toBeTruthy();
    expect(getContinuityDeviceId()).toBe(first);
    expect(getContinuityDeviceId()).toBe(first);

    const largeText = "a".repeat(20_000);
    const fp1 = computeDraftFingerprint({ text: largeText, attachments: [], snippets: [], captures: [] });
    const fp2 = computeDraftFingerprint({ text: `${largeText}!`, attachments: [], snippets: [], captures: [] });
    expect(fp1.length).toBeLessThan(64);
    expect(fp1).not.toBe(fp2);
    expect(fp1).toBe(computeDraftFingerprint({ text: largeText, attachments: [], snippets: [], captures: [] }));
  });

  it("toggles BottomSheet data-dragging via DOM ref without re-rendering children during drag", () => {
    let childRenders = 0;
    function HeavyBody() {
      childRenders++;
      return <div>Sheet body</div>;
    }
    const onClose = vi.fn();
    render(
      <BottomSheet open ariaLabel="Inspector" onClose={onClose}>
        <HeavyBody />
      </BottomSheet>,
    );
    const rendersAtOpen = childRenders;
    const sheet = document.querySelector<HTMLElement>(".rsheet");
    const handle = document.querySelector<HTMLElement>(".rsheet-grab");
    expect(sheet).toBeTruthy();
    expect(handle).toBeTruthy();

    fireEvent.pointerDown(handle!, { pointerId: 1, button: 0, clientY: 100 });
    fireEvent.pointerMove(handle!, { pointerId: 1, clientY: 140 });
    expect(sheet?.dataset.dragging).toBe("true");
    expect(childRenders).toBe(rendersAtOpen);

    fireEvent.pointerUp(handle!, { pointerId: 1, clientY: 140 });
    expect(sheet?.dataset.dragging).toBeUndefined();
    expect(childRenders).toBe(rendersAtOpen);
  });
});
