// Lightweight cross-destination navigation signals:
// 1) Conversation jump requests (History / Command Palette -> open Agent tab at exact turn/item & highlight query)
// 2) History focus requests (Command Palette / ⇧⌘F shortcut -> jump to History, populate query/preview, focus input)

export interface ConversationJumpRequest {
  agentId: string;
  /** A fresh list selection, distinct from resuming an open tab or following a search hit. */
  latestInPane?: string;
  targetPane?: string;
  turnIndex?: number | null;
  itemId?: string | null;
  query?: string | null;
  seq: number;
}

export interface HistoryFocusRequest {
  query?: string | null;
  selectKey?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  seg?: "time" | "project" | "workspace" | "agent" | null;
  lifecycle?: "all" | "active" | "archived" | null;
  focusInput?: boolean;
  seq: number;
}

let jumpSeq = 0;
let historySeq = 0;
const pendingJumps = new Map<string, ConversationJumpRequest>();
const jumpListeners = new Map<string, Set<() => void>>();

let pendingHistoryFocus: HistoryFocusRequest | null = null;
const historyListeners = new Set<() => void>();

export function requestConversationJump(req: Omit<ConversationJumpRequest, "seq">): ConversationJumpRequest {
  const next: ConversationJumpRequest = { ...req, seq: ++jumpSeq };
  pendingJumps.set(req.agentId, next);
  const set = jumpListeners.get(req.agentId);
  if (set) {
    for (const fn of set) fn();
  }
  return next;
}

export function peekConversationJump(agentId: string): ConversationJumpRequest | null {
  return pendingJumps.get(agentId) ?? null;
}

export function consumeConversationJump(agentId: string): ConversationJumpRequest | null {
  const hit = pendingJumps.get(agentId) ?? null;
  if (hit) pendingJumps.delete(agentId);
  return hit;
}

export function subscribeConversationJump(agentId: string, listener: () => void): () => void {
  let set = jumpListeners.get(agentId);
  if (!set) {
    set = new Set();
    jumpListeners.set(agentId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) jumpListeners.delete(agentId);
  };
}

export function requestHistoryFocus(req: Omit<HistoryFocusRequest, "seq">): HistoryFocusRequest {
  const next: HistoryFocusRequest = { ...req, seq: ++historySeq };
  pendingHistoryFocus = next;
  for (const fn of historyListeners) fn();
  return next;
}

export function consumeHistoryFocus(): HistoryFocusRequest | null {
  const hit = pendingHistoryFocus;
  pendingHistoryFocus = null;
  return hit;
}

export function subscribeHistoryFocus(listener: () => void): () => void {
  historyListeners.add(listener);
  return () => {
    historyListeners.delete(listener);
  };
}
