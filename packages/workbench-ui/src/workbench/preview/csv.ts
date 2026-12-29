import Papa from "papaparse";
import { MAX_TABLE_ROWS, type PreviewSheet, previewSheet, type TableCell } from "./table.ts";

export interface ParsedCsvResult {
  sheet: PreviewSheet;
  delimiter: string;
  newline: string;
  records: { start: number; end: number }[];
  hasQuoteWarning: boolean;
  searchCorpus: string[];
  colWidths: number[];
}

function cellToText(value: TableCell | undefined): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export function buildSearchCorpus(rows: TableCell[][]): string[] {
  const corpus = new Array<string>(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r];
    if (!cells) continue;
    let joined = "";
    for (let c = 0; c < cells.length; c++) {
      if (c > 0) joined += "\0";
      joined += cellToText(cells[c]);
    }
    corpus[r] = joined.toLowerCase();
  }
  return corpus;
}

export function estimateColumnWidths(rows: TableCell[][], columns: number): number[] {
  const sampleCount = Math.min(rows.length, 64);
  const widths = new Array<number>(columns).fill(104);
  for (let c = 0; c < columns; c++) {
    let maxChars = 6;
    for (let r = 0; r < sampleCount; r++) {
      const len = cellToText(rows[r]?.[c]).length;
      if (len > maxChars) maxChars = len;
    }
    widths[c] = Math.max(96, Math.min(280, Math.round(maxChars * 7.6 + 34)));
  }
  return widths;
}

// Keep source ranges for grid edits. Papa's preview limit counts physical blank
// lines in fast mode, so stop on the first extra visible record instead.
export function parseCsvSync(text: string, path: string, isTsv: boolean): ParsedCsvResult {
  const rows: string[][] = [];
  const records: ParsedCsvResult["records"] = [];
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  let start = bom;
  let hasQuoteWarning = false;
  // Ignore blank lines for delimiter detection, but consume them in step so
  // they are never part of another record's editable source range.
  const delimiter = isTsv ? "\t" : Papa.parse(text, { preview: 10, skipEmptyLines: true }).meta.delimiter || ",";
  let newline = "\n";
  const parsed = Papa.parse<string[]>(text, {
    delimiter,
    step({ data, errors, meta }, parser) {
      const end = bom + meta.cursor;
      hasQuoteWarning ||= errors.some((error) => error.type === "Quotes");
      newline = meta.linebreak;
      if (data.length > 1 || data[0] !== "" || text[start] === '"') {
        rows.push(data);
        records.push({ start, end });
        if (rows.length > MAX_TABLE_ROWS) parser.abort();
      }
      start = end;
    },
  });
  const sheet = previewSheet(path.split("/").at(-1) ?? "", rows);
  // Papa may return undefined when step aborts, including in fast mode.
  sheet.limited ||= !parsed || parsed.meta.aborted || parsed.meta.truncated || start !== text.length;
  return {
    sheet,
    records,
    delimiter,
    newline,
    hasQuoteWarning,
    searchCorpus: buildSearchCorpus(sheet.rows),
    colWidths: estimateColumnWidths(sheet.rows, sheet.columns),
  };
}

export type SheetEdit =
  { kind: "add" } | { kind: "delete"; row: number } | { kind: "cell"; row: number; col: number; value: string };

export function editCsv(text: string, parsed: ParsedCsvResult, edit: SheetEdit): string {
  const { sheet, records, newline, delimiter, hasQuoteWarning } = parsed;
  if (sheet.limited || hasQuoteWarning) return text;
  if (edit.kind === "add") {
    if (sheet.rows.length >= MAX_TABLE_ROWS || !sheet.columns) return text;
    const blank = sheet.columns === 1 ? '""' : delimiter.repeat(sheet.columns - 1);
    const trailing = text.endsWith(newline);
    return text + (trailing ? "" : newline) + blank + (trailing ? newline : "");
  }
  const span = records[edit.row];
  const row = sheet.rows[edit.row];
  if (!span || !row) return text;
  const { start, end } = span;
  if (edit.kind === "delete") return text.slice(0, start) + text.slice(end);
  if (cellToText(row[edit.col]) === edit.value) return text;
  const tail = text.endsWith(newline, end) ? end - newline.length : end;
  const encoded = Papa.unparse([[edit.value]], { delimiter, quotes: row.length === 1 && edit.value === "" });
  if (edit.col >= row.length) {
    return text.slice(0, tail) + delimiter.repeat(edit.col - row.length + 1) + encoded + text.slice(tail);
  }
  // Skip each decoded field's full width, including any doubled quotes.
  // This keeps quoting, blank lines and line endings outside the edit intact.
  let from = start;
  for (let i = 0; i <= edit.col; i++) {
    const value = cellToText(row[i]);
    const width = text[from] === '"' ? value.replaceAll('"', '""').length + 2 : value.length;
    const to = i === row.length - 1 ? tail : text.indexOf(delimiter, from + width);
    if (to < from + width || to > tail) return text;
    if (i === edit.col) return text.slice(0, from) + encoded + text.slice(to);
    from = to + delimiter.length;
  }
  return text;
}
