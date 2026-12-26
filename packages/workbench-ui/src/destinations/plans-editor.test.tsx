import { createHostStore, type HostClient } from "@ramulus/client";
import type { Schedule, ScheduleForecast } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { PlanEditor } from "./plans-editor.tsx";

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  while (disposers.length) disposers.pop()?.();
});

async function mountPlanEditor(opts: { locale?: "zh-CN" | "en"; close?: () => void; remote?: Partial<Schedule> } = {}) {
  const locale = opts.locale ?? "zh-CN";
  const i18n = createI18n(locale);
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  let existing: Schedule | undefined;
  let reject = !!opts.remote;
  if (opts.remote) {
    const snapshot = await fixture.snapshot();
    existing = snapshot.schedules!.find((s) => s.id === "sched-wb-nightly")!;
    vi.spyOn(fixture, "snapshot").mockResolvedValue({
      ...snapshot,
      schedules: [{ ...existing, ...opts.remote, revision: existing.revision + 1 }],
    });
  }
  const commandSpy = vi.fn(async (type: string, payload: unknown, commandId?: string) => {
    if (type === "schedule.update" && reject) {
      reject = false;
      return {
        commandId,
        at: Date.now(),
        status: "rejected",
        error: { code: "revision_conflict", message: "Changed" },
      };
    }
    if (type === "schedule.create" || type === "schedule.update") {
      return {
        commandId: commandId ?? "cmd-1",
        status: "accepted" as const,
        at: Date.now(),
        result: { scheduleId: "sched-new-1" },
        error: null,
      };
    }
    return fixture.command(type as never, payload as never, commandId);
  }) as unknown as HostClient["command"];
  const forecastSpy = vi.fn(
    async (_workspaceId: string, input: { timeZone: string }): Promise<ScheduleForecast> => ({
      computedAt: Date.UTC(2026, 11, 5, 4, 0, 0),
      timeZone: input.timeZone,
      upcoming: [Date.UTC(2026, 11, 7, 2, 0, 0), Date.UTC(2026, 11, 14, 2, 0, 0), Date.UTC(2026, 11, 21, 2, 0, 0)],
    }),
  );
  const client: HostClient = {
    ...fixture,
    command: commandSpy,
    scheduleForecast: forecastSpy,
  };
  const host = createHostStore(client);
  host.start();
  disposers.push(() => {
    host.stop();
    fixture.dispose();
  });
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  await waitFor(() => expect(host.getState().workspaces.length).toBeGreaterThan(0));

  const ui = createUiStore(null);
  const openTab = vi.fn();
  const openSettings = vi.fn();
  const close = opts.close ?? vi.fn();

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      openTab,
      openSettings,
      t: (key: never, values?: never) => translate(i18n, key, values),
    } as unknown as ShellApi;

    return (
      <ShellContext.Provider value={api}>
        <div className="dlg wiz wide plans-dialog">
          <div className="dlg-b">
            <PlanEditor close={close} {...(existing ? { existing } : {})} />
          </div>
        </div>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  return { host, ui, commandSpy, forecastSpy, openTab, close };
}

describe("<PlanEditor>", () => {
  it("reuses ExecChip (AgentPicker) and ModelChip (ModelPopover) with zero naked <select> and submits a schedule", async () => {
    const { commandSpy, forecastSpy, openTab, close } = await mountPlanEditor({ locale: "zh-CN" });

    // Zero naked <select> dropdowns anywhere in the wizard
    expect(document.querySelectorAll("select").length).toBe(0);

    // Reused ExecChip & ModelChip triggers are rendered in the execution settings card
    const execBtn = document.querySelector<HTMLButtonElement>(".plans-exec-trigger");
    const modelBtn = document.querySelector<HTMLButtonElement>(".plans-model-trigger");
    expect(execBtn).not.toBeNull();
    expect(modelBtn).not.toBeNull();

    // Open shared AgentPickerPopover via ExecChip
    fireEvent.click(execBtn as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.agent-picker")).not.toBeNull());

    // Switch executor to Claude Code inside the shared AgentPickerPopover
    const agentRows = [...document.querySelectorAll<HTMLButtonElement>(".pop.agent-picker .ap-row")];
    const claudeRow = agentRows.find(
      (btn) => btn.textContent?.includes("Claude") && btn.getAttribute("aria-disabled") !== "true",
    );
    expect(claudeRow).toBeTruthy();
    fireEvent.click(claudeRow as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.agent-picker")).toBeNull());
    expect(document.querySelector(".plans-exec-trigger")?.textContent).toContain("Claude");

    // Open shared ModelPopover via ModelChip and adjust reasoning effort on the kinetic slider
    const refreshedModelBtn = document.querySelector<HTMLButtonElement>(".plans-model-trigger");
    expect(refreshedModelBtn).not.toBeNull();
    fireEvent.click(refreshedModelBtn as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.model-pop")).not.toBeNull());

    const effortStops = [...document.querySelectorAll<HTMLButtonElement>(".pop.model-pop .effort-stop")];
    if (effortStops.length >= 2) {
      const lastStop = effortStops[effortStops.length - 1] as HTMLButtonElement;
      fireEvent.click(lastStop);
      expect(lastStop.getAttribute("aria-pressed")).toBe("true");
    }

    // Close ModelPopover with Escape and confirm dialog remains mounted
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".pop.model-pop")).toBeNull());
    expect(document.querySelector(".plans-editor")).not.toBeNull();

    // Select Auto permission in the single-row segmented control and verify description updates
    const autoPerm = document.querySelector<HTMLButtonElement>('.plans-perm-seg button[data-perm="auto"]');
    expect(autoPerm).not.toBeNull();
    fireEvent.click(autoPerm as HTMLButtonElement);
    expect(autoPerm?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".plans-perm-hint")?.textContent).toContain("自动继续");

    // Fill name & instructions, then advance to Step 2
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "每日巡检" } });
    fireEvent.change(screen.getByLabelText("运行说明"), { target: { value: "检查 CI 与最近提交状态" } });
    fireEvent.click(screen.getByRole("button", { name: /继续/ }));

    // Step 2: test Weekly 7-day radio bar + Timezone popover + Forecast card
    await waitFor(() => expect(document.querySelector(".plans-cadence-seg")).not.toBeNull());
    expect(document.querySelector(".plans-step-badge")?.textContent).toContain("Claude");
    fireEvent.click(screen.getByRole("button", { name: "每周" }));
    const weekdayBtns = document.querySelectorAll(".plans-weekday-btn");
    expect(weekdayBtns.length).toBe(7);
    fireEvent.click(weekdayBtns[1] as HTMLButtonElement);
    expect(weekdayBtns[1]?.getAttribute("aria-pressed")).toBe("true");

    // Open searchable Timezone popover
    const tzTrigger = document.querySelector<HTMLButtonElement>(".plans-tz-pick");
    expect(tzTrigger).not.toBeNull();
    fireEvent.click(tzTrigger as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.plans-pop")).not.toBeNull());
    const utcRow = [...document.querySelectorAll<HTMLButtonElement>(".pop.plans-pop .plans-pop-row")].find(
      (btn) => btn.querySelector("b")?.textContent === "UTC",
    );
    expect(utcRow).toBeTruthy();
    fireEvent.click(utcRow as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.plans-pop")).toBeNull());

    // Wait for Host schedule forecast preview card to render 3 upcoming items
    await waitFor(() => expect(document.querySelectorAll(".plans-forecast-item").length).toBe(3));
    expect(forecastSpy).toHaveBeenCalled();

    // Submit and verify schedule.create command payload
    const submitBtn = screen.getByRole("button", { name: "创建" });
    await waitFor(() => expect(submitBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(submitBtn);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "schedule.create",
        expect.objectContaining({
          spec: expect.objectContaining({
            title: "每日巡检",
            timeZone: "UTC",
            cadence: expect.objectContaining({ kind: "weekly", weekday: 1 }),
            target: expect.objectContaining({
              kind: "new",
              executor: "claude",
              effort: "high",
              permissionMode: "auto",
              text: "检查 CI 与最近提交状态",
            }),
          }),
        }),
        expect.any(String),
      ),
    );
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(openTab).toHaveBeenCalledWith("schedule:sched-new-1", { dest: "plans" });
  });

  it("keeps the draft when navigating back through the step rail", async () => {
    await mountPlanEditor();
    expect(document.querySelectorAll(".wiz-rail button")).toHaveLength(2);
    expect(document.querySelector(".wiz-count")).toBeNull();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "每日巡检" } });
    fireEvent.change(screen.getByLabelText("运行说明"), { target: { value: "检查 CI" } });
    fireEvent.click(screen.getByRole("button", { name: /继续/ }));
    await waitFor(() => expect(document.querySelector(".plans-cadence-seg")).toBeTruthy());
    fireEvent.click(document.querySelector(".wiz-rail button")!);
    expect((screen.getByLabelText("名称") as HTMLInputElement).value).toBe("每日巡检");
    expect((screen.getByLabelText("运行说明") as HTMLTextAreaElement).value).toBe("检查 CI");
  });

  it("merges independent edits after conflict and waits for the new forecast before saving", async () => {
    const cadence = { kind: "daily" as const, hour: 9, minute: 15 };
    const { commandSpy } = await mountPlanEditor({ locale: "en", remote: { cadence } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local title" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    const save = () => screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    fireEvent.click(save());
    fireEvent.click(await screen.findByRole("button", { name: "Use current revision" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Local title");
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    expect((screen.getByLabelText("Time") as HTMLInputElement).value).toBe("09:15");
    fireEvent.change(screen.getByLabelText("Time"), { target: { value: "09:16" } });
    expect(save().hasAttribute("disabled")).toBe(true);
    fireEvent.submit(document.querySelector(".plans-editor")!);
    expect(commandSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    fireEvent.click(save());
    await waitFor(() =>
      expect(commandSpy).toHaveBeenLastCalledWith(
        "schedule.update",
        expect.objectContaining({
          revision: 2,
          spec: expect.objectContaining({ title: "Local title", cadence: { ...cadence, minute: 16 } }),
        }),
        expect.any(String),
      ),
    );
  });

  it("requires a choice on overlapping changes and restores all remote fields on discard", async () => {
    await mountPlanEditor({ locale: "en", remote: { title: "Other title" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My title" } });
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    fireEvent.click(save);
    expect(await screen.findByRole("button", { name: "Apply my edits after review" })).toBeTruthy();
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Other title");
  });

  it("supports switching workspaces and waking an existing Agent via rich popovers", async () => {
    await mountPlanEditor({ locale: "en" });

    // Open rich Workspace popover
    const wsBtn = document.querySelector<HTMLButtonElement>(".plans-ws-trigger");
    expect(wsBtn).not.toBeNull();
    fireEvent.click(wsBtn as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector(".pop.plans-pop")).not.toBeNull());
    const wsRows = [...document.querySelectorAll<HTMLButtonElement>(".pop.plans-pop .plans-pop-row")];
    expect(wsRows.length).toBeGreaterThan(0);
    const row = wsRows.at(-1)!;
    fireEvent.focus(row);
    expect(fireEvent.keyDown(row, { key: "Enter" })).toBe(true);
    expect(document.querySelector(".pop.plans-pop")).toBeTruthy();
    fireEvent.click(row);
    await waitFor(() => expect(document.querySelector(".pop.plans-pop")).toBeNull());

    // Switch target mode to Wake an existing Agent
    const wakeRadio = screen.getByRole("radio", { name: /Wake an existing Agent/i });
    fireEvent.click(wakeRadio);
    expect(wakeRadio.getAttribute("aria-checked")).toBe("true");

    const agentTrigger = document.querySelector<HTMLButtonElement>(".plans-agent-trigger");
    if (agentTrigger) {
      fireEvent.click(agentTrigger);
      await waitFor(() => expect(document.querySelector(".pop.plans-pop")).not.toBeNull());
      const rows = document.querySelectorAll(".pop.plans-pop .plans-pop-row");
      expect(rows.length).toBeGreaterThan(0);
    } else {
      const switchBtn = screen.getByRole("button", { name: /Switch to New Agent/i });
      fireEvent.click(switchBtn);
      expect(document.querySelector(".plans-exec-trigger")).not.toBeNull();
    }
  });
});
