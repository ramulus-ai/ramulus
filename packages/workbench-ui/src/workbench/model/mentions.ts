import { type Agent, type FileEntry, type Mention, unscopeIdentifier, type Workspace } from "@ramulus/core";

/** Extracts the raw Host-local resource ID from a HostDirectory-scoped `source~encodedId` identifier. */
export function unscopeHostId(id: string): string {
  return unscopeIdentifier(id);
}

export function fileMentionToken(path: string): string {
  return `@${/[\s"@]/u.test(path) ? JSON.stringify(path) : path}`;
}

export function agentMentionToken(agentId: string): string {
  return fileMentionToken(unscopeHostId(agentId));
}

/** Strips the redundant trailing filename from a Workspace-relative path for compact secondary display. */
export function formatMentionSubPath(path: string, name: string): string {
  const norm = path.replace(/\\/g, "/");
  if (!norm || norm === name) return "";
  if (norm.endsWith(`/${name}`)) return norm.slice(0, -(name.length + 1));
  const slash = norm.lastIndexOf("/");
  return slash > 0 ? norm.slice(0, slash) : "";
}

export function sameMentionTokens(a: readonly Mention[], b: readonly Mention[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.kind !== y.kind ||
      x.ref !== y.ref ||
      x.label !== y.label ||
      x.invokeText !== y.invokeText ||
      x.gitStatus !== y.gitStatus
    )
      return false;
  }
  return true;
}

export function fileMentions(
  text: string,
  files: FileEntry[] | null,
  agents?: readonly Agent[],
  workspaces?: readonly Workspace[],
  skills?: readonly { name: string; title?: string; invokeText?: string; kind?: "skill" | "command" }[],
): Mention[] {
  const known = new Map((files ?? []).map((f) => [f.path, f]));
  const knownAgents = new Map<string, Agent>();
  for (const a of agents ?? []) {
    knownAgents.set(a.id, a);
    const raw = unscopeHostId(a.id);
    if (!knownAgents.has(raw)) knownAgents.set(raw, a);
  }
  const knownWsByPath = new Map((workspaces ?? []).map((w) => [w.path, w]));
  const knownWsById = new Map<string, Workspace>();
  for (const w of workspaces ?? []) {
    knownWsById.set(w.id, w);
    const raw = unscopeHostId(w.id);
    if (!knownWsById.has(raw)) knownWsById.set(raw, w);
  }
  const knownSlash = new Map<
    string,
    { name: string; title?: string; invokeText?: string; kind?: "skill" | "command" }
  >();
  for (const s of skills ?? []) {
    // Prefer the exact /goal command over a Pi /skill:goal alias in either order.
    if (!s.invokeText || !knownSlash.has(s.name)) knownSlash.set(s.name, s);
    if (s.invokeText) {
      const bare = s.invokeText.replace(/^\/+/, "");
      if (bare) knownSlash.set(bare, s);
    }
  }
  const found = new Map<string, Mention>();

  for (const match of text.matchAll(/(?:^|\s)@("(?:[^"\\]|\\.)*"|[^\s@"]+)/g)) {
    const token = match[1] as string;
    let ref = token;
    if (token.startsWith('"')) {
      try {
        ref = JSON.parse(token) as string;
      } catch {
        continue;
      }
    }
    const agent = knownAgents.get(ref);
    if (agent) {
      found.set(`agent:${agent.id}`, { kind: "agent", ref: agent.id, label: agent.title });
      continue;
    }
    const ws = knownWsById.get(ref) ?? knownWsByPath.get(ref);
    if (ws) {
      found.set(`worktree:${ws.id}`, {
        kind: "worktree",
        ref: ws.id,
        label: ws.branch ? `${ws.name} (${ws.branch})` : ws.name,
      });
      continue;
    }
    const file = known.get(ref);
    if (file || (!files && (token.startsWith('"') || /[./]/.test(ref)))) {
      found.set(`file:${ref}`, { kind: "file", ref, label: file?.name ?? ref.split("/").pop() ?? ref });
    }
  }

  for (const match of text.matchAll(/(?:^|\s)\/([a-zA-Z0-9._:-]{1,80})(?=\s|$)/g)) {
    const rawToken = match[1];
    if (!rawToken) continue;
    const entry = knownSlash.get(rawToken);
    if (entry) {
      const kind = entry.kind ?? "skill";
      found.set(`${kind}:${entry.name}`, {
        kind,
        ref: entry.name,
        label: entry.title ?? entry.name,
        ...(entry.invokeText ? { invokeText: entry.invokeText } : {}),
      });
    }
  }

  return [...found.values()];
}

/** Fast scorer operating on pre-lowercased query and target strings (zero per-call string allocations). */
export function fuzzyScoreLower(q: string, t: string): number {
  if (!q) return 1;
  if (t === q) return 200;
  const idx = t.indexOf(q);
  if (idx >= 0) {
    const boundary = idx === 0 || "/_- .".includes(t[idx - 1] ?? "") ? 40 : 0;
    return 120 + boundary - Math.min(60, idx);
  }
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      streak++;
      const boundary = ti === 0 || "/_- .".includes(t[ti - 1] ?? "") ? 12 : 0;
      score += 4 + streak * 3 + boundary;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

/**
 * Lightweight fuzzy subsequence scorer for `@`, `/`, and `#` composer completion.
 * Returns `-1` on mismatch, or a higher positive score for tighter / boundary matches.
 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  return fuzzyScoreLower(q, target.toLowerCase());
}
