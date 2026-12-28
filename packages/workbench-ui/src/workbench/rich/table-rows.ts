import type { Tokens } from "marked";

type Rows = Tokens.Table["rows"];

// Keep Marked's flat, immutable row list for copy and token traversal. Only
// the continuation lexer can prove which complete pages are still valid.
const PAGE_SIZE = 128;
const pages = new WeakMap<Rows, Rows[]>();

function splitPages(rows: Rows, complete: Rows[]) {
  for (let start = complete.length * PAGE_SIZE; start < rows.length; start += PAGE_SIZE) {
    complete.push(rows.slice(start, start + PAGE_SIZE));
  }
  pages.set(rows, complete);
  return complete;
}

export function tablePages(rows: Rows): readonly Rows[] {
  if (rows.length <= PAGE_SIZE) return [rows];
  return pages.get(rows) ?? splitPages(rows, []);
}

export function continueTableRows(previous: Rows, closed: number, added: Rows): Rows {
  const rows = (closed === previous.length ? previous : previous.slice(0, closed)).concat(added);
  if (rows.length > PAGE_SIZE && closed >= PAGE_SIZE) {
    // A partially streamed row can be the last row on a page. Never reuse
    // that page until its terminating newline has actually arrived.
    splitPages(rows, tablePages(previous).slice(0, Math.floor(closed / PAGE_SIZE)));
  }
  return rows;
}
