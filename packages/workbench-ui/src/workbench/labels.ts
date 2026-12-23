// User-language labels for Agent state, attention and executors.
import type { Agent, AgentState, AttentionKind, ToolKind } from "@ramulus/core";
import { joinLocalizedClauses, type MessageKey } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import type { ToolCallItem, WorkStats } from "./model/entries.ts";

function brief(text: string) {
  return text.length > 64 ? `${text.slice(0, 61).trimEnd()}…` : text;
}

// Split simple command chains only. Quoted snippets and heredoc bodies are data.
function commandSteps(command: string) {
  if (command.includes("<<")) return [command];
  const steps: string[] = [];
  let start = 0;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === "\\" && quote !== "\x27") i++;
    else if (quote) {
      if (char === quote) quote = "";
    } else if (char === "\x22" || char === "\x27" || char === "\x60") quote = char;
    else if (char === ";" || char === "\n" || command.startsWith("&&", i)) {
      const step = command.slice(start, i).trim();
      if (step) steps.push(step);
      if (char === "&") i++;
      start = i + 1;
    }
  }
  const last = command.slice(start).trim();
  if (last) steps.push(last);
  return steps;
}

export function operationTitle(
  t: ReturnType<typeof useT>,
  item: Pick<ToolCallItem, "title" | "toolKind"> & { input?: unknown },
) {
  const input = item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : {};
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (description && !/[|;&<>\n]/u.test(description) && description !== input.command) return brief(description);
  const raw = item.title.trim();
  if (item.toolKind === "read" && raw === "List files") return t("assist.toolList");
  if (item.toolKind === "read" && /^Read /u.test(raw)) return brief(raw.slice(5));
  if (item.toolKind === "search" && /^Search /u.test(raw)) return brief(raw.slice(7));
  if (item.toolKind !== "execute" && !/[|;&<>\n]|\s-[a-z]*c\s/u.test(raw))
    return brief(raw || t(verbKey(item.toolKind)));
  const command =
    [input.command, input.cmd, input.script, item.input, raw].find(
      (v): v is string => typeof v === "string" && !!v.trim(),
    ) ?? raw;
  const clean = command
    .trim()
    .replace(/^(?:\S*\/)?(?:ba|z|fi)?sh\s+-[il]*c\s+/u, "")
    .replace(/^([\x27\x22])([\s\S]*)\1$/u, "$2");
  const steps = commandSteps(clean).filter((step) => !/^cd\s/u.test(step));
  if (
    steps.length &&
    steps.every(
      (step) => /^(?:cat|head|tail|sed|less|bat)\s/u.test(step) && !/\s-(?:[a-z]*i|-in-place)|[|&<>\n]/u.test(step),
    )
  ) {
    const files = new Set(steps.flatMap(fileArgs));
    const firstFile = files.values().next().value?.split("/").at(-1);
    if (firstFile) {
      const target = brief(firstFile);
      return files.size === 1
        ? t("assist.toolRead", { name: target })
        : t("approval.summary.readFiles", { count: files.size, target });
    }
  }
  if (!steps.length) return t("assist.toolCommand");
  const labels = new Set(steps.slice(0, 3).map((step) => commandTitle(t, step)));
  return brief([...labels].join(" · ") + (steps.length > 3 ? "…" : ""));
}

function fileArgs(step: string) {
  const files: string[] = [];
  for (const match of step.matchAll(/\s[\x27\x22]?([\p{L}\p{N}_./@-]+\.[\w-]+)[\x27\x22]?(?=\s|$)/gu)) {
    if (match[1]) files.push(match[1]);
  }
  return files;
}

function commandTitle(t: ReturnType<typeof useT>, step: string) {
  const clean = step
    .replace(/^[\x27\x22]?\$RAMULUS_CLI_BIN[\x27\x22]?\s+/u, "ramulus ")
    .replace(/^pnpm\s+(?:--filter|-F)\s+\S+\s+/u, "pnpm ")
    .replace(/^(?:pnpm exec|npx|bunx|uv run|python[\d.]* -m)\s+/u, "");
  const [first = "", action = "", subcommand = ""] = clean.split(/\s+/u, 3);
  const name = first.split("/").at(-1) ?? "";
  if (!/^[\w.+-]{1,32}$/u.test(name)) return t("assist.toolCommand");
  if (name === "ls") return t("assist.toolList");
  if (name === "git" && action === "status") return t("assist.toolCheck");
  if (name === "git" && action === "diff") return t("assist.toolDiff");
  if (name === "ramulus" && action === "browser" && subcommand === "viewport") return t("browser.viewport");
  const task = action === "run" ? subcommand : action;
  const runner = /^(?:pnpm|npm|yarn|bun|cargo|go|make|docker|vite|gradle|mvn)$/u.test(name);
  if (/^(?:vitest|jest|pytest|mocha|playwright)$/u.test(name) || (runner && /^test(?::[\w-]+)?$/u.test(task))) {
    const tests = fileArgs(clean).filter((path) => /(?:\.(?:test|spec)\.|\.py$|_test\.go$)/u.test(path));
    const file = tests.length === 1 ? tests[0]?.split("/").at(-1) : null;
    return t("assist.toolTest", { name: file ?? (runner ? `${name} ${task}` : name) });
  }
  if (runner && /^build(?::[\w-]+)?$/u.test(task)) return t("assist.toolBuild", { name: `${name} ${task}` });
  if (name === "apply_patch" || (/^(?:sed|perl)$/u.test(name) && /\s-(?:[a-z]*i|-in-place)/u.test(clean))) {
    const file =
      name === "apply_patch" ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/mu.exec(clean)?.[1] : fileArgs(clean).at(-1);
    const target = file?.split("/").at(-1);
    return target ? `${t("tool.verb.edit")} ${target}` : t("approval.summary.editGeneric");
  }
  const redirect = clean
    .match(/(?:^|\s)>>?\s*[\x27\x22]?([\p{L}\p{N}_./@-]+)/u)?.[1]
    ?.split("/")
    .at(-1);
  if (redirect && redirect !== "null") return t("assist.toolWrite", { name: brief(redirect) });
  if (/^(?:rg|grep|find|fd|ag)$/u.test(name)) return t("assist.toolSearch", { name });
  if (/^(?:python[\d.]*|node|ruby|bash|sh|zsh|osascript|perl)$/u.test(name))
    return t("assist.toolScript", {
      name: /^[\w./-]+\.(py|js|mjs|sh|ts|rb)$/u.test(action) ? brief(action.split("/").at(-1) ?? name) : name,
    });
  if (/^(?:git|pnpm|npm|yarn|cargo|go|ramulus|docker)$/u.test(name) && /^\w[\w:-]{0,33}$/u.test(task))
    return t("assist.toolRun", { name: `${name} ${task}` });
  return t("assist.toolRun", { name });
}

export const stateKey = (s: AgentState) => `state.${s}` as MessageKey;
export const attentionKey = (a: AttentionKind) => `attn.${a}` as MessageKey;
export const verbKey = (k: ToolKind) => `tool.verb.${k}` as MessageKey;
export const countKey = (k: ToolKind) => `tool.n.${k}` as MessageKey;

/** Formats concise single-line execution summary text (e.g. `Read 1 file · Edited 1 file · Ran 1 command`). */
export function formatWorkCounts(t: ReturnType<typeof useT>, stats: Pick<WorkStats, "counts">): string {
  return stats.counts.map((c) => t(countKey(c.kind), { n: c.n })).join(" · ");
}

/** Compact tabular clock for live running timers: `0s`, `42s`, `1m 05s`, `15m 29s`, `1h 04m`. */
export function formatCompactDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${String(remS).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${String(remM).padStart(2, "0")}m`;
}

/** Localized human duration for completed summaries (`12s`, `15m 29s`, `12 秒`, `15 分 29 秒`). */
export function formatHumanDuration(t: ReturnType<typeof useT>, seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return t("duration.s", { s });
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS === 0 ? t("duration.m", { m }) : t("duration.ms", { m, s: remS });
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return t("duration.hm", { h, m: remM });
}

export function useAgentLabel() {
  const t = useT();
  const locale = useLocale();
  const executors = useHostTree((s) => s.executors);
  return useMemo(() => {
    const execName = (id: string) => executors.find((e) => e.id === id)?.name ?? id;
    const state = (a: Pick<Agent, "state" | "attention">) =>
      a.attention ? t(attentionKey(a.attention)) : t(stateKey(a.state));
    return {
      execName,
      state,
      mark: (a: Agent) => `${execName(a.executor)} · ${t(stateKey(a.state))}`,
      row: (a: Agent, n: number) =>
        joinLocalizedClauses(
          [a.title, execName(a.executor), state(a), n ? t("tree.childAttention", { n }) : null],
          locale,
        ),
    };
  }, [t, locale, executors]);
}
