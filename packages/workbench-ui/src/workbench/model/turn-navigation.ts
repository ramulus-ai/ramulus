import { degradeRamulusMarkup, type Item, type ItemOf, type Turn } from "@ramulus/core";
import { stripMarkdownLine } from "../../markdown-extensions.ts";
import { preservePreviewLinks } from "../../model/ramulus-entities.ts";

export interface TurnPreview {
  id: string;
  status: Turn["status"];
  automatic: boolean;
  question: string;
  answer: string;
  stream?: ItemOf<"agent_message">;
}

export function previewLines(text: string) {
  return preservePreviewLinks(text.slice(0, 2048), (raw) =>
    degradeRamulusMarkup(raw, "plain").split("\n").map(stripMarkdownLine).filter(Boolean).slice(0, 3).join("\n"),
  );
}

type PreviewSource = {
  question?: ItemOf<"user_message">;
  reply?: ItemOf<"agent_message"> | ItemOf<"agent_report">;
};

// The SDK replaces item arrays on structural changes. Index a snapshot only
// when a preview is actually requested, and never retain it after eviction.
const sources = new WeakMap<readonly Item[], Map<string, PreviewSource>>();
function previewSources(items: readonly Item[]) {
  const cached = sources.get(items);
  if (cached) return cached;
  const byTurn = new Map<string, PreviewSource>();
  for (const item of items) {
    if (
      item.kind !== "user_message" &&
      item.kind !== "agent_report" &&
      (item.kind !== "agent_message" || item.subagentId)
    )
      continue;
    let source = byTurn.get(item.turnId);
    if (!source) {
      source = {};
      byTurn.set(item.turnId, source);
    }
    if (item.kind === "user_message") {
      if (item.text || item.attachments?.[0]?.name) source.question ??= item;
    } else source.reply = item;
  }
  sources.set(items, byTurn);
  return byTurn;
}

/** Only read the initiating message and the last public reply. Steers and tool steps share a tick. */
export function turnPreview(turn: Turn, items: readonly Item[]): TurnPreview {
  const source = previewSources(items).get(turn.id);
  const question = source?.question?.text || source?.question?.attachments?.[0]?.name || "";
  const reply = source?.reply;
  const answer = reply?.kind === "agent_report" ? reply.summary : (reply?.text ?? "");
  const stream = reply?.kind === "agent_message" && reply.streaming ? reply : undefined;
  return {
    id: turn.id,
    status: turn.status,
    automatic: turn.origin === "auto_resume",
    question: previewLines(question).replaceAll("\n", " "),
    answer: previewLines(answer),
    ...(stream ? { stream } : {}),
  };
}

export function readTurnBookmarks(key: string): Map<number, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(stored)) {
      return new Map(
        stored.filter(
          (pair) => Array.isArray(pair) && Number.isSafeInteger(pair[0]) && pair[0] > 0 && typeof pair[1] === "string",
        ),
      );
    }
  } catch {
    // An unreadable preference must never block the transcript.
  }
  return new Map();
}
