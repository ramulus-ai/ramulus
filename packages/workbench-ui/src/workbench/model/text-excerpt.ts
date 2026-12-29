// LF-delimited text. Find just the requested lines without allocating one string per
// newline in a large file. Callers use one-based inclusive line numbers.
export function countLines(text: string): number {
  let count = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

export function lineRange(text: string, first: number, last: number): string {
  if (last < first) return "";
  let start = 0;
  for (let n = 1; n < first; n++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return "";
    start = next + 1;
  }
  let end = start - 1;
  for (let n = first; n <= last; n++) {
    end = text.indexOf("\n", end + 1);
    if (end < 0) return text.slice(start);
  }
  return text.slice(start, end);
}

export function utf8Prefix(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text;
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return text.slice(0, read);
}
