import { z } from "zod";
import type { Item } from "./items.ts";

/** A user selection is a request, not proof that a runtime opened the guide. */
export const SkillActivity = z.object({
  name: z.string(),
  kind: z.enum(["requested", "read", "invoked"]),
  turn: z.number().int(),
  count: z.number().int().positive(),
});
export type SkillActivity = z.infer<typeof SkillActivity>;

type Signal = Pick<SkillActivity, "name" | "kind">;
type Tool = Extract<Item, { kind: "tool_call" }>;
export type SkillActivityItem =
  | Pick<Extract<Item, { kind: "user_message" }>, "kind" | "mentions">
  | Pick<Tool, "kind" | "title" | "input" | "toolKind" | "locations" | "status" | "exitCode" | "nestedCalls">;

const namePattern = /^[\p{L}\p{N}_][\p{L}\p{N}_.:@-]{0,159}$/u;
const invokePattern = /^(?:skill|load[_-]?skill|activate[_-]?skill|use[_-]?skill)(?:(?:\s*:\s*|\s+)(\S+))?$/i;

function invocation(title: string, input: Record<string, unknown>): string | undefined {
  const match = title.trim().match(invokePattern);
  if (!match) return;
  const name = input.skill ?? input.name ?? input.skill_name ?? match[1];
  return typeof name === "string" && namePattern.test(name) ? name : undefined;
}

function guideName(path: string): string | undefined {
  const parts = path.trim().replaceAll("\\", "/").split("/");
  if (parts.pop()?.toLowerCase() !== "skill.md") return;
  const name = parts.pop();
  if (name && namePattern.test(name)) return name;
}

/** Only recognize direct file readers. A search, edit or echo of a path is not a read. */
function readArguments(command: unknown): string[] {
  if (Array.isArray(command) && command.every((v) => typeof v === "string")) {
    const flag = command.findIndex((part) => /^-(?:lc|c|command)$/i.test(part));
    command =
      flag === 1 && /(?:^|[/\\])(?:ba|z|fi)?sh$|(?:powershell|pwsh)(?:\.exe)?$/i.test(command[0] ?? "")
        ? command[2]
        : command.join(" ");
  }
  if (typeof command !== "string" || !/skill\.md/i.test(command)) return [];
  const shell = command.match(/^(?:\/[\w./-]+\/)?(?:bash|sh|zsh) -l?c (['"])(.*)\1$/s);
  const line = shell?.[2] ?? command;
  if (/[;|<>\n`]/.test(line) || line.includes("$(")) return [];
  const paths: string[] = [];
  for (const segment of line.split(/\s+&&\s+/)) {
    const args = segment.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    const reader = args
      .shift()
      ?.replace(/^\/(?:usr\/)?bin\//, "")
      .toLowerCase();
    if (reader === "sed") {
      if (args.shift() !== "-n" || !/^['"]?\d+(?:,(?:\d+|\$))?p['"]?$/.test(args.shift() ?? "")) continue;
    } else if (!reader || !["cat", "head", "tail", "bat", "get-content"].includes(reader)) continue;
    for (const arg of args) paths.push(arg.replace(/["']/g, ""));
  }
  return paths;
}

/** Consume only the common Agent protocol. Never inspect assistant prose or tool output. */
export function skillSignals(item: Item | SkillActivityItem): Signal[] {
  if (item.kind === "user_message") {
    const names = item.mentions.filter((m) => m.kind === "skill" && namePattern.test(m.ref)).map((m) => m.ref);
    return [...new Set(names)].map((name) => ({ name, kind: "requested" }));
  }
  if (item.kind !== "tool_call" || item.status !== "completed" || (item.exitCode ?? 0) !== 0) return [];
  const signals: Signal[] = [];
  const input = item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : {};
  const called = invocation(item.title, input);
  if (called) signals.push({ name: called, kind: "invoked" });
  const reads = new Set<string>();
  const add = (path: unknown) => {
    if (typeof path !== "string") return;
    const name = guideName(path);
    if (name) reads.add(name);
  };
  if (item.toolKind === "read") {
    for (const location of item.locations) add(location.path);
    if (!item.locations.length && !item.input) add(item.title.replace(/^read(?:_file)?[:\s]+/i, ""));
    add(input.path ?? input.file_path ?? input.filePath ?? input.filename ?? item.input);
  }
  if (item.toolKind === "read" || item.toolKind === "execute" || item.toolKind === "other") {
    for (const path of readArguments(input.command ?? input.cmd ?? input.argv ?? item.input)) add(path);
  }
  for (const child of item.nestedCalls ?? []) {
    if (child.status !== "completed") continue;
    if (child.toolKind === "read") {
      for (const location of child.locations ?? []) add(location.path);
      add(child.summary);
    }
    const nested = invocation(child.name, { skill: child.summary ?? undefined });
    if (nested) signals.push({ name: nested, kind: "invoked" });
  }
  for (const name of reads) signals.push({ name, kind: "read" });
  return signals;
}
