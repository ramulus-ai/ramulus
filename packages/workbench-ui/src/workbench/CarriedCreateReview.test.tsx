// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { CommandOf, Receipt } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { reviewCarriedCreate } from "./CarriedCreateReview.tsx";
import { useDraftSubmission } from "./use-draft-submission.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const stop of cleanups.splice(0)) stop();
  vi.restoreAllMocks();
});

function challenge(commandId = "review"): Receipt {
  return {
    commandId,
    status: "rejected",
    error: { code: "handoff_confirmation_required", message: "Review required" },
    result: { through: "3", billing: "subscription", targetReference: "profile", confirmCommandId: "once" },
    at: Date.now(),
  };
}

const workspaceId = "w-renderer";
const target = "new:w-renderer:current";
const material = {
  kind: "context_bundle" as const,
  id: "history",
  sourceAgentId: "origin",
  sourceTitle: "Source",
  upToTurnId: "end",
  upToTurnIndex: 3,
  turnCount: 3,
  preset: "standard" as const,
  estimatedTokens: 3,
  markdown: "SELECTED_HISTORY",
};

async function composer() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(client);
  cleanups.push(() => {
    host.stop();
    client.dispose();
  });
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  const accepted = vi.fn(() => undefined);
  const send = vi.spyOn(host, "command").mockImplementation(async (_type, _input, id) => {
    if (id === "once")
      return { commandId: id, status: "accepted", result: { agentId: "created" }, error: null, at: Date.now() };
    return challenge(id);
  });
  host.start();
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  ui.getState().set(() => ({ drafts: { [target]: "Keep this" }, draftMaterials: { [target]: [material] } }));
  const hook = renderHook(() => useDraftSubmission(target, accepted, workspaceId), {
    wrapper: ({ children }) => (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>{children}</UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    ),
  });
  const prepare = (commandId: string): CommandOf<"agent.create"> => ({
    type: "agent.create",
    commandId,
    workspaceId,
    executor: "codex",
    parentId: null,
    model: null,
    effort: null,
    text: "Keep this",
    mentions: [],
    carriedContext: { sourceAgentId: "origin", upToTurnId: "end", markdownOverride: material.markdown },
  });
  const submit = (review: (receipt: Receipt) => Promise<boolean>) =>
    act(async () => {
      await hook.result.current.submit(prepare, { materialIds: [material.id], reviewCarriedCreate: review });
    });
  return { ui, host, accepted, send, submit, hook };
}

describe("manual carried first message", () => {
  it("restores the draft while asking and uses the reviewed command ID once for exactly the same content", async () => {
    const { ui, submit, send, accepted } = await composer();
    const review = vi.fn(async () => {
      expect(ui.getState().drafts[target]).toBe("Keep this");
      expect(ui.getState().draftMaterials[target]).toEqual([material]);
      expect(send).toHaveBeenCalledTimes(1);
      return true;
    });
    await submit(review);
    expect(review).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls;
    expect(second).toEqual([
      "agent.create",
      { ...first?.[1], carriedContextConsent: { reviewCommandId: first?.[2] } },
      "once",
    ]);
    expect(accepted).toHaveBeenCalledOnce();
    expect(ui.getState().draftMaterials[target]).toBeUndefined();
  });

  it.each(["cancel", "text", "materials", "grant"] as const)(
    "leaves the draft available after %s and never sends again",
    async (change) => {
      const { ui, host, submit, send, accepted } = await composer();
      await submit(async () => {
        if (change === "text") ui.getState().set(() => ({ drafts: { [target]: "Edited" } }));
        if (change === "materials")
          ui.getState().set(() => ({ draftMaterials: { [target]: [{ ...material, markdown: "Edited" }] } }));
        if (change === "grant") host.scopeForResource = () => ({ hostId: "h", dataEpoch: "new", grantId: "different" });
        return change !== "cancel";
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(accepted).not.toHaveBeenCalled();
      expect(ui.getState().drafts[target]).toBe(change === "text" ? "Edited" : "Keep this");
      expect(ui.getState().draftMaterials[target]?.[0]).toMatchObject({
        markdown: change === "materials" ? "Edited" : material.markdown,
      });
    },
  );

  it("never opens confirmation again after an expired review", async () => {
    const { submit, send, accepted, ui, hook } = await composer();
    send.mockImplementation(async (_type, _input, id) => ({
      ...challenge(id),
      error: id === "once" ? { code: "account_changed", message: "Expired" } : challenge().error,
    }));
    const review = vi.fn(async () => true);
    await submit(review);
    expect(send).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    expect(hook.result.current.error?.message).toContain("draft or account changed");
    expect(ui.getState().drafts[target]).toBe("Keep this");
  });

  it.each(["en", "zh-CN"] as const)("requires an explicit action and opens a fresh empty tab on %s", async (locale) => {
    const openTab = vi.fn();
    const i18n = createI18n(locale);
    const api: Parameters<typeof reviewCarriedCreate>[0] = {
      t: (k, values) => translate(i18n, k, values),
      openTab,
      overlays: {
        dialog: (body, options) => {
          const close = () => options.onClose?.();
          render(
            <div>
              {body(close)}
              {options.foot?.(close)}
            </div>,
          );
          return close;
        },
      },
    };
    const ask = reviewCarriedCreate(api, workspaceId, challenge(), "Team B");
    expect(screen.getByText(/Team B/).textContent).toContain("3");
    fireEvent.click(screen.getByRole("button", { name: api.t("common.cancel") }));
    await expect(ask).resolves.toBe(false);
    expect(openTab).not.toHaveBeenCalled();
    cleanup();
    const confirmed = reviewCarriedCreate(api, workspaceId, challenge(), "Team B");
    fireEvent.click(screen.getByRole("button", { name: api.t("carriedCreate.sendOnce") }));
    await expect(confirmed).resolves.toBe(true);
    cleanup();
    const blocked = reviewCarriedCreate(api, workspaceId, challenge(), undefined);
    expect(screen.queryByRole("button", { name: api.t("carriedCreate.sendOnce") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: api.t("accountChoice.newChat") }));
    await expect(blocked).resolves.toBe(false);
    expect(openTab).toHaveBeenCalledWith(expect.stringMatching(/^new:w-renderer:/), {
      dest: "workbench",
      forceWorkspace: true,
    });
    expect(openTab.mock.calls[0]?.[0]).not.toBe(target);
  });
});
