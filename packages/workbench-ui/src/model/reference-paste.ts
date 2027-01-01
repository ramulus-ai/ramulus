import type { HostStore } from "@ramulus/client";
import {
  formatNativeSessionUri,
  formatRamulusUri,
  type Mention,
  parseRamulusUri,
  type RamulusUriTarget,
  unscopeIdentifier,
} from "@ramulus/core";
import type { HydrationCandidate } from "../workbench/model/composer-markdown.ts";
import { splitColonLocation } from "../workbench/rich/workspace-href.ts";
import { recentReference } from "./entity-copy.ts";
import { fileReferenceUri, referenceRoot, resolveReferenceWorkspace } from "./file-reference.ts";
import { lookupNativeSession } from "./native-sessions.ts";
import {
  entityIndexForState,
  previewLinks,
  resolveInlineRamulusIdentifier,
  resolveRamulusUriTarget,
} from "./ramulus-entities.ts";

function cachedPath(host: HostStore, workspaceId: string, text: string) {
  const { path, location } = splitColonLocation(text);
  const state = host.getState();
  const normalized = path.replaceAll("\\", "/");
  const paths = state.workspaces.filter((w) => w.path).map((w) => ({ id: w.id, root: w.path }));
  if (!paths.some((w) => w.id === workspaceId)) {
    const root = referenceRoot(state, workspaceId);
    if (root) paths.push({ id: workspaceId, root });
  }
  const candidates = paths
    .map((w) => ({ ...w, root: w.root.replaceAll("\\", "/").replace(/\/+$/, "") }))
    .filter((w) => w.root && normalized.startsWith(`${w.root}/`))
    .sort((a, b) => b.root.length - a.root.length);
  const match = candidates[0];
  if (match && candidates[1]?.root === match.root) return null;
  const ws = match?.id ?? workspaceId;
  const relative = match ? normalized.slice(match.root.length + 1) : normalized.replace(/^\.\//, "");
  if (!relative || relative.split("/").some((p) => !p || p === "." || p === "..")) return null;
  // Don't turn a folder, a command or prose starting with the workspace path into a file link.
  const cached = host.peekWorkspaceFiles?.(ws)?.files.find((f) => f.path === relative);
  if (cached ? cached.kind !== "file" : !match || !/\.[^./\s]+$/.test(relative)) return null;
  return fileReferenceUri({ kind: "file", workspaceId: ws, path: relative, ...location });
}

export const MARKDOWN_REFERENCE = /^\[((?:\\.|[^\]\\\n])+)\]\(((?:ramulus:\/\/|artifact:)[^\s)]+)\)$/i;

/** The editor shows the resolved label. The serialized draft and message always retain the destination. */
export function pastedReference(host: HostStore, workspaceId: string, input: string) {
  if (!input || input.length > 16_384 || input !== input.trim() || /[\r\n\t]/.test(input)) return null;
  const recent = recentReference(host, input);
  const mdLink = MARKDOWN_REFERENCE.exec(input);
  // A leading URI followed by prose must go through the mixed-text hydrator.
  if (!recent && !mdLink && /^(?:ramulus:\/\/|artifact:)/i.test(input)) {
    const first = previewLinks(input).next().value;
    if (!first || first.end !== input.length) return null;
  }
  const label = mdLink?.[1]?.replace(/\\([[\]\\`*_<>])/g, "$1");
  let uri = recent ?? mdLink?.[2] ?? input;
  let target = parseRamulusUri(uri);
  if (!target && !recent && /[./\\]/.test(input) && !input.includes("://")) {
    const pathUri = cachedPath(host, workspaceId, input);
    if (pathUri) {
      uri = pathUri;
      target = parseRamulusUri(uri);
    }
  }
  if (!target && (/\s/.test(input) || input.length > 320)) return null;
  if (target && (target.kind === "share" || target.kind === "invite" || target.kind === "pair")) return null;
  const index = entityIndexForState(host.getState());
  const pathLabel = target?.kind === "file" && !mdLink && input !== uri ? input : undefined;
  const entity = target
    ? resolveRamulusUriTarget(target, index, label ?? pathLabel)
    : resolveInlineRamulusIdentifier(input, index);
  if (!entity || (!target && !entity.found)) return null;
  const native = !target && lookupNativeSession(index.nativeSessions, input);
  if (native) {
    uri = formatNativeSessionUri(unscopeIdentifier(native.executor), input, native.hostId);
  } else {
    uri = target ? formatRamulusUri(target) : entity.uri;
  }
  const ref = entity.found ? mentionRef(entity.target, workspaceId, host, uri) : null;
  // Carry the chosen path alongside the URI, even for two files with the same basename.
  const display = label ?? pathLabel;
  const token = display ? `[${display.replace(/[[\]\\`*_<>]/g, "\\$&")}](${uri})` : uri;
  return { kind: ref?.kind ?? entity.icon, ref: ref?.ref ?? "", label: pathLabel ?? entity.label, token };
}

// Drafts persist the text, not a parallel reference list. The shared hydrator handles code spans and fences.
export function draftReferences(
  host: HostStore | null,
  workspaceId: string | undefined,
  text: string,
): HydrationCandidate[] {
  if (!host || !workspaceId || !/ramulus:\/\/|artifact:/i.test(text)) return [];
  const rows: HydrationCandidate[] = [];
  const seen = new Set<string>();
  for (const { start, end } of previewLinks(text)) {
    const token = text.slice(start, end);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    const mention = pastedReference(host, workspaceId, token);
    if (mention) rows.push({ token, mention });
    if (rows.length >= 64) break;
  }
  return rows;
}

function mentionRef(
  target: RamulusUriTarget,
  workspaceId: string,
  host: HostStore,
  uri: string,
): Pick<Mention, "kind" | "ref"> | null {
  const state = host.getState();
  switch (target.kind) {
    case "agent":
      return state.agents.some((a) => a.id === target.agentId) ? { kind: "agent", ref: target.agentId } : null;
    case "workspace":
      return state.workspaces.some((w) => w.id === target.workspaceId)
        ? { kind: "worktree", ref: target.workspaceId }
        : null;
    case "file":
      return workspaceId &&
        resolveReferenceWorkspace(state, target.workspaceId ?? workspaceId, target.hostId) === workspaceId
        ? { kind: "file", ref: target.path }
        : null;
    case "browser":
    case "terminal":
    case "computer":
      return { kind: target.kind, ref: uri };
    default:
      return null;
  }
}
