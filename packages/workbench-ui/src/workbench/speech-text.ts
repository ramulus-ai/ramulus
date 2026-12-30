// A paragraph boundary, punctuation in Chinese and an existing space all
// provide their own separation. Never pad a replacement inside a word.
export function joinSpeech(left: string, right: string): string {
  const space = /[\p{Script=Latin}\d.,!?;:)\]]$/u.test(left) && /^[\p{Script=Latin}\d]/u.test(right);
  return left + (space ? " " : "") + right;
}

/** Match the spaces on both sides of a caret insertion. Preserve exact word replacements. */
export function speechAtCaret(left: string, text: string, right: string) {
  const prefix = joinSpeech(left, text).slice(left.length);
  return right ? joinSpeech(prefix, right).slice(0, -right.length) : prefix;
}
