// Shared lazy preview renderers for FileView & speculative preloading.
// Keeping one module-level `recoverableLazy` instance per renderer guarantees that preloading
// any previewer resolves its cache synchronously on frame 0 without React 19's 300ms Suspense stall.
import { recoverableLazy } from "../../ui/lazy-chunk.tsx";

export const SourcePreview = recoverableLazy(() => import("./SourcePreview.tsx"));
export const DocumentPreview = recoverableLazy(() => import("./DocumentPreview.tsx"));
export const HtmlPreview = recoverableLazy(() => import("./HtmlPreview.tsx"));
export const JsonPreview = recoverableLazy(() => import("./JsonPreview.tsx"));
export const MediaPreview = recoverableLazy(() => import("./MediaPreview.tsx"));
export const OfficePreview = recoverableLazy(() => import("./OfficePreview.tsx"));
export const PdfPreview = recoverableLazy(() => import("./PdfPreview.tsx"));
export const CsvPreview = recoverableLazy(() =>
  import("./TablePreview.tsx").then(({ CsvPreview }) => ({ default: CsvPreview })),
);
