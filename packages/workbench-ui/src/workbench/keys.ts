// Workbench tab keys: agent:<id> · new:<ws>:<draft> · file:<ws>:<path> · diff:<ws>:<area>:<path>
// · wtdiff:<baseWs>|<targetWs>[:<path>] · term:<localId> · browser:<id> · computer:<sessionId>
// · context:<agentId> · goal:<agentId> · graph:<coordinationId> · project:<projectId>
import type { HostState } from "@ramulus/client";
import type { ChangeArea } from "@ramulus/core";
import { keyArg, keyType } from "../shell/api.ts";
import type { UiState } from "../state/ui-store.ts";

export const agentKey = (id: string) => `agent:${id}`;
export const contextKey = (id: string) => `context:${id}`;
export const goalKey = (id: string) => `goal:${id}`;
export const termKey = (terminalId: string) => `term:${terminalId}`;
export const browserKey = (sessionId: string) => `browser:${sessionId}`;
export const computerKey = (sessionId: string) => `computer:${sessionId}`;
export const graphKey = (coordinationId: string) => `graph:${coordinationId}`;
export const fileKey = (ws: string, path: string) => `file:${ws}:${path}`;
export const diffKey = (ws: string, area: ChangeArea, path: string) => `diff:${ws}:${area}:${path}`;
export const commitDiffKey = (ws: string, commit: string, path: string) => `diff:${ws}:commit:${commit}:${path}`;
export const wtDiffKey = (baseWs: string, targetWs: string, path?: string) =>
  path ? `wtdiff:${baseWs}|${targetWs}:${path}` : `wtdiff:${baseWs}|${targetWs}`;

export function wtDiffTarget(key: string): { baseWs: string; targetWs: string; path: string | null } {
  const arg = keyArg(key);
  const colon = arg.indexOf(":");
  const pair = colon < 0 ? arg : arg.slice(0, colon);
  const path = colon < 0 ? null : arg.slice(colon + 1) || null;
  const bar = pair.indexOf("|");
  if (bar < 0) return { baseWs: pair, targetWs: "", path };
  return { baseWs: pair.slice(0, bar), targetWs: pair.slice(bar + 1), path };
}

export function diffTarget(key: string): { ws: string; area: ChangeArea; path: string; commit?: string } {
  const { ws, rest } = wsAndRest(key);
  if (rest.startsWith("commit:")) {
    const after = rest.slice(7);
    const sep = after.indexOf(":");
    if (sep > 0) {
      return { ws, area: "staged", commit: after.slice(0, sep), path: after.slice(sep + 1) };
    }
  }
  if (rest.startsWith("staged:")) return { ws, area: "staged", path: rest.slice(7) };
  return { ws, area: "unstaged", path: rest.startsWith("unstaged:") ? rest.slice(9) : rest };
}

/** Splits `<ws>:<rest>` (the rest may contain colons). */
export function wsAndRest(key: string): { ws: string; rest: string } {
  const arg = keyArg(key);
  const i = arg.indexOf(":");
  return i < 0 ? { ws: arg, rest: "" } : { ws: arg.slice(0, i), rest: arg.slice(i + 1) };
}

export { keyArg, keyType };

export const FLEX_TYPES = new Set([
  "agent",
  "new",
  "file",
  "diff",
  "wtdiff",
  "term",
  "context",
  "goal",
  "browser",
  "computer",
  "graph",
]);

export function wsOfKey(key: string, host: HostState, ui?: UiState): string | null {
  const type = keyType(key);
  const arg = keyArg(key);
  if (type === "agent" || type === "goal") return host.agents.find((a) => a.id === arg)?.workspaceId ?? null;
  if (type === "context") {
    return host.agents.find((a) => a.id === arg)?.workspaceId ?? host.workspaces.find((w) => w.id === arg)?.id ?? null;
  }
  if (type === "graph") {
    const asgn = host.assignments?.find((a) => a.coordinationId === arg);
    return asgn?.rootAgent.workspaceId ?? asgn?.targetWorkspaceId ?? null;
  }
  if (type === "new") return ui?.comp[key]?.workspaceId ?? wsAndRest(key).ws;
  if (type === "file" || type === "diff") return wsAndRest(key).ws;
  if (type === "wtdiff") return wtDiffTarget(key).targetWs || wtDiffTarget(key).baseWs || null;
  if (type === "browser")
    return (
      host.browserSessions?.find((b) => b.id === arg)?.workspaceId ??
      (arg.includes(":") ? wsAndRest(key).ws || null : null)
    );
  if (type === "computer") return host.computerSessions?.find((s) => s.id === arg)?.workspaceId ?? null;
  if (type === "term")
    return ui?.terms[arg]?.workspaceId ?? host.terminals?.find((t) => t.id === arg)?.workspaceId ?? null;
  return null;
}
