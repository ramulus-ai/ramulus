// Pure, zero-DOM formatting helpers for Agent Question items shared by Thread history and lazy QuestionDock.
import type { QuestionSpec } from "@ramulus/core";
import type { T } from "../../i18n.tsx";

const RECOMMENDED_PREFIX_RE =
  /^\s*(?:\(\s*(?:recommended|\u63a8\u8350)\s*\)|\[\s*(?:recommended|\u63a8\u8350)\s*\]|\uff08\s*\u63a8\u8350\s*\uff09)\s*/i;
const RECOMMENDED_SUFFIX_RE =
  /\s*(?:\(\s*(?:recommended|\u63a8\u8350)\s*\)|\[\s*(?:recommended|\u63a8\u8350)\s*\]|\uff08\s*\u63a8\u8350\s*\uff09)\s*$/i;

/** Extracts a leading/trailing "(Recommended)" / "（推荐）" tag into a structured badge without mutating wire values. */
export function parseOptionPresentation(
  question: QuestionSpec,
  opt: QuestionSpec["options"][number],
  t: T,
): { label: string; description: string | null; recommended: boolean } {
  if (question.fieldKind === "boolean") {
    const low = opt.label.trim().toLowerCase();
    if (low === "true") return { label: t("question.yes"), description: null, recommended: false };
    if (low === "false") return { label: t("question.no"), description: null, recommended: false };
  }
  if (question.fieldKind === "url") {
    const low = opt.label.trim().toLowerCase();
    if (low === "accept") {
      return { label: t("question.urlAccept"), description: opt.description, recommended: false };
    }
    if (low === "decline") {
      return { label: t("question.urlDecline"), description: opt.description, recommended: false };
    }
  }
  const raw = opt.label;
  let cleaned = raw;
  let recommended = false;
  if (RECOMMENDED_PREFIX_RE.test(cleaned)) {
    recommended = true;
    cleaned = cleaned.replace(RECOMMENDED_PREFIX_RE, "");
  } else if (RECOMMENDED_SUFFIX_RE.test(cleaned)) {
    recommended = true;
    cleaned = cleaned.replace(RECOMMENDED_SUFFIX_RE, "");
  }
  const finalLabel = cleaned.trim() || raw;
  return { label: finalLabel, description: opt.description, recommended };
}

/** Formats a stored answer string for human-readable thread history display (strips raw "(Recommended)" tags, localizes boolean/url values). */
export function formatQuestionAnswerValue(question: QuestionSpec, rawValue: string, t: T): string {
  return parseOptionPresentation(question, { label: rawValue, description: null }, t).label;
}
