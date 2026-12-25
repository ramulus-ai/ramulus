import type { ItemOf } from "@ramulus/core";
import type { T } from "../../i18n.tsx";

type ToolCallItem = ItemOf<"tool_call">;

export function commandField(input: Record<string, unknown>) {
  for (const key of ["command", "cmd", "script"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return { key, command: value.trim() };
  }
  return null;
}

// Some adapters classify a shell command as a read or search and provide the
// original command separately. Leave ordinary tool inputs and paths alone.
export function shellCommand({ toolKind, input, title }: Pick<ToolCallItem, "toolKind" | "input" | "title">) {
  if (toolKind !== "execute" && toolKind !== "read" && toolKind !== "search") return null;
  if (input && typeof input === "object") {
    const field = commandField(input as Record<string, unknown>);
    if (field) return field.command;
  }
  if (toolKind !== "execute") return null;
  return typeof input === "string" && input.trim() ? input.trim() : title.trim();
}

// These are display hints only. Do not interpret scripts or use these labels
// for approvals. Keep compound commands visibly abbreviated.
export function commandSummary(
  t: T,
  command: string,
  { toolKind, title }: Pick<ToolCallItem, "toolKind" | "title">,
): string {
  if (toolKind === "read" && title === "List files") return t("tool.summary.list");
  if (toolKind === "read" && title.startsWith("Read ")) return t("tool.summary.read", { name: title.slice(5) });
  if (toolKind === "search" && title.startsWith("Search ")) return `${t("tool.verb.search")} ${title.slice(7)}`;
  if (command === "Run command") return t("tool.summary.command");
  const body = command
    .slice(0, 1024)
    .replace(/^(?:\S*\/)?(?:bash|zsh|sh|fish)\s+-[il]*c\s+['"]?/u, "")
    .replace(/\\\r?\n/g, " ")
    .replace(/^cd\s+[\w./-]+\s*&&\s*/u, "");
  const boundary = body.search(/[;&|<>\n'"\x60$()]/u);
  const first = boundary < 0 ? body : body.slice(0, boundary);
  const step = first
    .trim()
    .replace(/^pnpm\s+(?:--filter|-F)\s+\S+\s+/u, "pnpm ")
    .replace(/^(?:pnpm exec|npx|bunx|uv run|python[\d.]* -m)\s+/u, "");
  const [exe = "", action = "", subcommand = ""] = step.split(/\s+/u, 3);
  const name = exe.split("/").at(-1) ?? "";
  const task = action === "run" && /^(?:pnpm|npm|yarn|bun)$/u.test(name) ? subcommand : action;
  const runner = /^(?:pnpm|npm|yarn|bun|cargo|go|make|docker|vite|gradle|mvn)$/u.test(name);
  const more = command.length > 1024 || (boundary >= 0 && /[;&|<>\n\x60$()]/u.test(body.slice(boundary)));
  const label = (text: string) => (more ? `${text}…` : text);
  if (!/^[\w.+-]{1,32}$/u.test(name)) return t("tool.summary.command");
  if (name === "ls") return label(t("tool.summary.list"));
  if (name === "git" && action === "status") return label(t("tool.summary.check"));
  if (name === "git" && action === "diff") return label(t("tool.summary.diff"));
  if (/^(?:rg|grep|find|fd|ag)$/u.test(name)) return label(t("tool.summary.search", { name }));
  if (/^(?:vitest|jest|pytest|mocha)$/u.test(name) || (runner && /^test(?::[\w-]+)?$/u.test(task))) {
    return label(t("tool.summary.test", { name: runner ? `${name} ${task}` : name }));
  }
  if (runner && /^build(?::[\w-]+)?$/u.test(task)) {
    return label(t("tool.summary.build", { name: `${name} ${task}` }));
  }
  if (
    /^(?:cat|head|tail|less|bat)$/u.test(name) &&
    /^[\p{L}\p{N}_./@-]+$/u.test(action) &&
    !action.startsWith("-") &&
    !subcommand &&
    !more
  ) {
    const file = action.split("/").at(-1);
    if (file && file.length <= 64) return t("tool.summary.read", { name: file });
  }
  if ((runner || name === "ramulus" || name === "git") && /^\w[\w:-]{0,33}$/u.test(task)) {
    return label(t("tool.summary.run", { name: `${name} ${task}` }));
  }
  return label(t("tool.summary.run", { name }));
}
