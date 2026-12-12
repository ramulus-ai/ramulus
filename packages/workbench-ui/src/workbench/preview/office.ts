import type { PreviewSheet } from "./table.ts";

export type OfficeKind = "docx" | "xlsx" | "pptx";

export interface PptxMediaAsset {
  mime: string;
  blob: Blob;
}

export type OfficeResult =
  | { kind: "docx"; html: string }
  | { kind: "xlsx"; sheets: PreviewSheet[] }
  | { kind: "pptx"; parts: Record<string, string>; media: Record<string, PptxMediaAsset>; limited: boolean }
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
