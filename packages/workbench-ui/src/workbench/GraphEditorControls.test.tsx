import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { GraphNodeInlineEditor, type UpdateGraphNodeInput } from "./GraphEditorControls.tsx";
import type { EnrichedGraphNode } from "./model/delegation-graph.ts";

afterEach(cleanup);

function editor(gate: NonNullable<UpdateGraphNodeInput["gate"]>, graphConfirmGate = false, pendingDeps = false) {
  const launch = vi.fn();
  const onSave = vi.fn(async (update: UpdateGraphNodeInput) => {
    if (!pendingDeps && !graphConfirmGate && (update.gate ?? gate) === "auto") launch();
    return true;
  });
  const item = {
    node: { assignmentId: "a1" },
    assignment: {
      title: "First",
      context: { objective: "Review" },
      status: pendingDeps ? "pending_deps" : "pending_gate",
      gate,
      graphConfirmGate,
    },
  } as unknown as EnrichedGraphNode;
  render(
    <I18nProvider i18n={createI18n("en")}>
      <GraphNodeInlineEditor item={item} rootWorkspaceId="w1" executors={[]} onSave={onSave} onCancel={() => {}} />
    </I18nProvider>,
  );
  return { onSave, launch };
}

it.each([
  ["coordinator", false, false],
  ["human", false, false],
  ["human", true, false],
  ["auto", false, true],
  ["coordinator", false, true],
] as const)("leaves %s unchanged on rename (graph hold %s, pending dependencies %s)", async (gate, hold, deps) => {
  const { onSave, launch } = editor(gate, hold, deps);
  if (hold) expect(screen.queryByRole("group", { name: "Gate" })).toBeNull();
  fireEvent.change(screen.getByPlaceholderText("What should this node do?"), { target: { value: "Renamed" } });
  await act(async () => screen.getByRole("button", { name: "Save" }).click());
  expect(onSave).toHaveBeenCalledWith({ assignmentId: "a1", title: "Renamed", objective: "Review" });
  expect(launch).not.toHaveBeenCalled();
});

it("only sends an approval change after an explicit choice", async () => {
  const { onSave, launch } = editor("coordinator");
  expect(screen.getByRole("button", { name: "Coordinator", pressed: true })).toBeTruthy();
  fireEvent.click(within(screen.getByRole("group", { name: "Gate" })).getByRole("button", { name: "Auto" }));
  await act(async () => screen.getByRole("button", { name: "Save" }).click());
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ gate: "auto" }));
  expect(launch).toHaveBeenCalledTimes(1);
});
