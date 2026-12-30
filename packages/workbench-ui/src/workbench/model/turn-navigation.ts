import { degradeRamulusMarkup, type Item, type ItemOf, type Turn } from "@ramulus/core";
import { stripMarkdownLine } from "../../markdown-extensions.ts";

export interface TurnPreview {
  id: string;
  status: Turn["status"];
  automatic: boolean;
  question: string;
  answer: string;
  stream?: ItemOf<"agent_message">;
}

export function previewLines(text: string) {
  return degradeRamulusMarkup(text.slice(0, 2048), "plain")
    .split("\n")
    .map(stripMarkdownLine)
    .filter(Boolean)
    .slice(0, 3)
    .join("\n");
}

/** Only read the initiating message and the last public reply. Steers and tool steps share a tick. */
export function turnPreview(turn: Turn, items: readonly Item[]): TurnPreview {
  let question = "";
  let answer = "";
  let stream: ItemOf<"agent_message"> | undefined;
  for (const item of items) {
    if (item.turnId !== turn.id) continue;
    if (item.kind === "user_message" && !question) {
      question = item.text || item.attachments?.[0]?.name || "";
    } else if (item.kind === "agent_message" && !item.subagentId) {
      answer = item.text;
      stream = item.streaming ? item : undefined;
    } else if (item.kind === "agent_report") {
      answer = item.summary;
      stream = undefined;
    }
  }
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
