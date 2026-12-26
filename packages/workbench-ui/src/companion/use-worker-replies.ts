import { newCommandId } from "@ramulus/client";
import { useRef, useState } from "react";
import type { CommandOutcome } from "../host.tsx";

interface WorkerReply {
  draft: string;
  revision: number;
  sending: boolean;
  error: string | null;
  pending: { text: string; commandId: string } | null;
}

const empty: WorkerReply = { draft: "", revision: 0, sending: false, error: null, pending: null };

export function useWorkerReplies(
  onSend: (workerId: string, text: string, commandId: string) => Promise<CommandOutcome>,
) {
  const [replies, setReplies] = useState<Record<string, WorkerReply>>({});
  const inFlight = useRef(new Set<string>());
  const get = (id: string) => replies[id] ?? empty;
  const update = (id: string, change: (reply: WorkerReply) => WorkerReply) =>
    setReplies((prev) => ({ ...prev, [id]: change(prev[id] ?? empty) }));

  function edit(id: string, draft: string) {
    update(id, (r) => ({ ...r, draft, revision: r.revision + 1, error: r.pending ? r.error : null }));
  }

  async function send(id: string, retry = false) {
    const { draft, revision, pending } = get(id);
    const text = retry ? pending?.text : draft.trim();
    if (!text || inFlight.current.has(id)) return false;
    inFlight.current.add(id);
    const commandId = pending?.text === text ? pending.commandId : newCommandId();
    update(id, (r) => ({ ...r, sending: true, error: null }));
    try {
      const result = await onSend(id, text, commandId);
      update(id, (r) => ({
        ...r,
        sending: false,
        error: result.error,
        pending: result.transportUnknown ? { text, commandId } : null,
        draft: !result.error && r.revision === revision && draft.trim() === text ? "" : r.draft,
      }));
      return !result.error;
    } finally {
      inFlight.current.delete(id);
    }
  }

  return { get, edit, send };
}
