// Minimal type declarations for untyped document parsing libraries used in Host storage.
declare module "mammoth" {
  export interface MammothResult {
    value: string;
    messages: Array<{ type: string; message: string }>;
  }
  export function extractRawText(input: { buffer: Buffer } | { path: string }): Promise<MammothResult>;
  const mammoth: {
    extractRawText: typeof extractRawText;
  };
  export default mammoth;
}

declare module "papaparse" {
  export interface PapaParseConfig {
    delimiter?: string;
    skipEmptyLines?: boolean | "greedy";
    preview?: number;
  }
  export interface PapaParseResult<T = string[]> {
    data: T[];
    errors: Array<{ type: string; code: string; message: string; row?: number }>;
    meta: { delimiter: string; linebreak: string; aborted: boolean; truncated: boolean };
  }
  export function parse<T = string[]>(input: string, config?: PapaParseConfig): PapaParseResult<T>;
  const Papa: {
    parse: typeof parse;
  };
  export default Papa;
}

declare module "pdfjs-dist/legacy/build/pdf.worker.min.mjs" {
  export const WorkerMessageHandler: unknown;
}
