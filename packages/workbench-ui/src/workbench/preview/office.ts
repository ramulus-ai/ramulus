import type { PreviewSheet } from "./table.ts";

export type OfficeKind = "docx" | "xlsx" | "pptx";

export interface PptxMediaAsset {
  mime: string;
  blob: Blob;
}

/** Keep a name, but no bytes, for images excluded by the extraction limits. */
export type PptxMedia = Record<string, PptxMediaAsset | null>;

export type OfficeResult =
  | { kind: "docx"; html: string }
  | { kind: "xlsx"; sheets: PreviewSheet[] }
  | { kind: "pptx"; parts: Record<string, string>; media: PptxMedia; limited: boolean }
  | { kind: "error"; tooLarge: boolean };

export interface OfficeWorkerRequest {
  id: number;
  kind: OfficeKind;
  file: Blob;
}

export interface OfficeWorkerResponse {
  id: number;
  result: OfficeResult;
}
