import { isGoalCommand, type NativeGoal, type NativeGoalAction, type SlashCommand } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useRef, useState } from "react";
import { runCommand } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { formDialog } from "../ui/form-dialog.tsx";
import "./goal-dock.css";

/** Keep prompt commands on their original wire protocol, including argument case. */
export function matchGoalDraft(text: string, commands: readonly SlashCommand[]) {
  const match = /^\/(goal|autopilot)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const command = commands.find((c) => c.name === match[1] && isGoalCommand(c));
  if (!command) return null;
  return { command, args: match[2] ?? "" };
}

export function shouldConfirmGoalStop(text: string, commands: readonly SlashCommand[]): boolean {
  const match = /^\/goal\s+(clear|off|stop|done)$/i.exec(text.trim());
  if (!match) return false;
  const command = commands.find((c) => c.name === "goal" && (!c.invokeText || c.invokeText === "/goal"));
  // A pasted command may arrive before discovery or while offline. Keep the
  // confirmation in that case, but leave known skills and Host actions alone.
  if (!command) return true;
  if (command.execution !== "prompt" || !isGoalCommand(command)) return false;
  return !command.goalActions || command.goalActions.some((a) => a === match[1]?.toLowerCase());
}

export function GoalCommandPreview({
  command,
  args,
  hasSession,
  mode = false,
  readOnly = false,
  stage,
}: {
  command: SlashCommand;
  args: string;
  hasSession: boolean;
  mode?: boolean;
  readOnly?: boolean;
  stage: (arg: string) => void;
}) {
  const t = useT();
  const structured = command.hostAction === "goal";
  const actions = structured ? (["status", "pause", "resume", "clear"] as const) : command.goalActions;
  const restricted = readOnly && command.goalRequiresTools;
  const hint = restricted
    ? t("goal.readOnly")
    : structured
      ? t("goal.enter")
      : command.argumentHint || command.description;
  const shortcuts = !args && !!actions?.length && (hasSession || !structured);
  const compact = mode && !restricted;
  if (compact && (structured || !hasSession || !shortcuts)) return null;
  return (
    <section className={compact ? "goal-shortcuts" : "goal-dock goal-preview"} aria-label={t("goal.nativeCommand")}>
      {!compact ? (
        <div className="goal-row">
          <span className="goal-mark">
            <Icon name="goal" />
          </span>
          <div className="goal-guide">
            <strong>{t("goal.nativeCommand")}</strong> <code dir="ltr">/{command.name}</code>
            {hint && (!args || (restricted && !actions?.some((a) => a === args))) ? (
              <div className="goal-hint" dir="auto">
                {hint}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {shortcuts ? (
        <div className="goal-actions">
          {actions
            .filter(
              (a) =>
                !(restricted && a === "resume") &&
                ((a !== "stop" && a !== "done") || !command.goalActions?.includes("clear")),
            )
            .map((a) => (
              <button
                type="button"
                className="btn sm ghost"
                key={a}
                dir="auto"
                data-goal-argument={a}
                title={`/${command.name} ${a}`}
                onClick={() => stage(a)}
              >
                {t(
                  a === "pause"
                    ? "goal.pause"
                    : a === "resume"
                      ? "goal.resume"
                      : a === "status"
                        ? "goal.show"
                        : "common.clear",
                )}
                {a === "off" ? <code dir="ltr">off</code> : null}
              </button>
            ))}
        </div>
      ) : null}
    </section>
  );
}

export function parseGoalAction(input: string): NativeGoalAction {
  const text = input.trim();
  switch (text.toLowerCase()) {
    case "":
    case "show":
    case "status":
      return { kind: "refresh" };
    case "pause":
      return { kind: "pause" };
    case "resume":
      return { kind: "resume" };
    case "clear":
      return { kind: "clear" };
    default:
      return { kind: "set", objective: text.replace(/^--\s+/, "") };
  }
}

export function useGoalActions(
  agentId: string | undefined,
  nativeId: string | null | undefined,
  goal: NativeGoal | null | undefined,
) {
  const api = useShell();
  const t = useT();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [expandedThread, setExpandedThread] = useState<string | null>(null);
  const open = Boolean(nativeId && expandedThread === nativeId);
  const setOpen = (value: boolean) => setExpandedThread(value ? (nativeId ?? null) : null);

  async function run(action: NativeGoalAction): Promise<boolean> {
    if (!agentId || lock.current) return false;
    lock.current = true;
    try {
      if (
        action.kind === "clear" &&
        !(await api.overlays.confirm({
          title: t("goal.clear"),
          body: goal?.objective ?? t("goal.title"),
          ok: t("common.clear"),
          danger: true,
        }))
      )
        return false;
      setBusy(true);
      const result = await runCommand(api.host, "agent.goal", { agentId, nativeId: nativeId ?? null, action });
      if (result.error) {
        api.overlays.toast(result.error, { kind: "err" });
        return false;
      }
      if (action.kind === "refresh") {
        setOpen(true);
        if (result.receipt?.result?.hasGoal === "false") api.overlays.toast(t("goal.empty"), { kind: "info" });
      }
      if (action.kind === "clear") setOpen(false);
      return true;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function editBudget() {
    if (!goal) return;
    formDialog(api.overlays, {
      title: t("goal.budget"),
      ok: goal.status === "budgetLimited" ? t("goal.resume") : t("common.save"),
      fields: [
        {
          id: "budget",
          label: t("usage.metric.tokens"),
          optional: true,
          value: goal.tokenBudget?.toString() ?? "",
          placeholder: t("goal.unlimited"),
        },
      ],
      submit: async (values) => {
        const raw = values.budget?.trim() ?? "";
        const tokenBudget = raw ? Number(raw) : null;
        if (
          tokenBudget !== null &&
          (!/^\d+$/.test(raw) || !Number.isSafeInteger(tokenBudget) || tokenBudget <= goal.tokensUsed)
        )
          return { field: "budget", message: t("goal.more") };
        return (await run({ kind: "budget", tokenBudget, resume: goal.status === "budgetLimited" }))
          ? null
          : { field: "_", message: t("common.retry") };
      },
    });
  }
  return { busy, open, setOpen, run, editBudget };
}

export function GoalDock({
  goal,
  actions,
  disabled,
  readOnly = false,
}: {
  goal: NativeGoal;
  actions: ReturnType<typeof useGoalActions>;
  disabled: boolean;
  readOnly?: boolean;
}) {
  const { busy, open, setOpen, run, editBudget } = actions;
  const t = useT();
  const locale = useLocale();
  const active = goal.status === "active";
  const completed = goal.status === "complete";
  const limited = goal.status === "budgetLimited";
  const status = t(`goal.${goal.status}`);
  const n = (v: number) => formatNumber(v, locale);
  const elapsed = formatNumber(goal.timeUsedSeconds, locale, { style: "unit", unit: "second", unitDisplay: "short" });
  const usage = goal.tokenBudget ? `${n(goal.tokensUsed)} / ${n(goal.tokenBudget)}` : n(goal.tokensUsed);
  return (
    <section className="goal-dock" data-state={goal.status} aria-label={t("goal.title")} aria-busy={busy}>
      <div className="goal-row">
        <button type="button" className="goal-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="goal-mark">
            <Icon name={completed ? "check" : "goal"} />
          </span>
          {open ? <span className="goal-label">{t("goal.title")}</span> : null}
          <span className="goal-status" role="status">
            {status}
          </span>
          <span className="goal-title" dir="auto">
            {open ? null : goal.objective}
          </span>
          {!open && goal.tokenBudget ? <span className="goal-count num">{usage}</span> : null}
          <Icon name="chev" cls="xs" />
        </button>
        {busy ? (
          <span className="spin" />
        ) : !completed && !readOnly ? (
          <button
            type="button"
            className="btn sm goal-toggle"
            disabled={disabled}
            onClick={() => (limited ? editBudget() : void run({ kind: active ? "pause" : "resume" }))}
          >
            <Icon name={active ? "pause" : limited ? "edit" : "play"} cls="xs" />
            {t(active ? "goal.pause" : limited ? "goal.budget" : "goal.resume")}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="goal-info">
          <div className="goal-text" dir="auto">
            {goal.objective}
          </div>
          <div className="goal-details">
            <span className="num">
              {t("usage.metric.tokens")} {usage}
            </span>
            <span className="num">
              <Icon name="clock" cls="xs" />
              {elapsed}
            </span>
            {!readOnly ? (
              <div className="goal-actions">
                {!completed && !limited ? (
                  <button type="button" disabled={disabled || busy} className="btn sm ghost" onClick={editBudget}>
                    {t("goal.budget")}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={disabled || busy}
                  className="btn sm ghost"
                  onClick={() => void run({ kind: "refresh" })}
                >
                  {t("usage.refresh")}
                </button>
                <button
                  type="button"
                  disabled={disabled || busy}
                  className="btn sm ghost"
                  onClick={() => void run({ kind: "clear" })}
                >
                  {t("common.clear")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
