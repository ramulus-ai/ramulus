// Show control characters literally when printing Host-supplied text.
// The visible escapes preserve the value a device owner is reviewing.
export function terminalText(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const directional =
      [0x061c, 0x200e, 0x200f].includes(code) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    return control || directional ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }).join("");
}
