export type TableCell = string | number | boolean | Date | null;
export interface PreviewSheet {
  name: string;
  rows: TableCell[][];
  columns: number;
  limited: boolean;
}

export const MAX_TABLE_ROWS = 10000;
export const MAX_TABLE_COLUMNS = 128;

export function previewSheet(name: string, rows: TableCell[][]): PreviewSheet {
  let columns = 0;
  let limited = rows.length > MAX_TABLE_ROWS;
  const output = rows.slice(0, MAX_TABLE_ROWS).map((row) => {
    columns = Math.max(columns, Math.min(row.length, MAX_TABLE_COLUMNS));
    limited ||= row.length > MAX_TABLE_COLUMNS;
    return row.length > MAX_TABLE_COLUMNS ? row.slice(0, MAX_TABLE_COLUMNS) : row;
  });
  return { name, rows: output, columns, limited };
}
