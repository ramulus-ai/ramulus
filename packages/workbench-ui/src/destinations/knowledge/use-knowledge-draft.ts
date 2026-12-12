import { useState } from "react";

interface Draft {
  text: string;
  digest: string;
}

// Keep only unsaved edits, scoped by the resource identity (authority, source,
// file and working copy). Switching tabs must never adopt another file's digest.
export function useKnowledgeDraft(identity: string | null, doc: { content: string; digest: string } | null) {
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const active = identity ? drafts.get(identity) : undefined;
  return {
    text: active?.text ?? doc?.content ?? "",
    dirty: !!active,
    digest: active?.digest ?? doc?.digest,
    hasDraft: (key: string) => drafts.has(key),
    edit(text: string) {
      if (!identity || !doc) return;
      setDrafts((current) => {
        const next = new Map(current);
        if (text === doc.content) next.delete(identity);
        else next.set(identity, { text, digest: current.get(identity)?.digest ?? doc.digest });
        return next;
      });
    },
    saved() {
      if (!identity || !active) return;
      setDrafts((current) => {
        if (current.get(identity) !== active) return current;
        const next = new Map(current);
        next.delete(identity);
        return next;
      });
    },
  };
}
