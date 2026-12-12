import { fetchData } from "pdfjs-dist";

// Keep PDF.js resources in the app bundle, and load only the maps and fonts used by the document.
const assets = import.meta.glob<string>(
  [
    "../../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../../node_modules/pdfjs-dist/wasm/{openjpeg,jbig2,qcms_bg}.wasm",
  ],
  { eager: true, import: "default", query: "?url&no-inline" },
);

const byName = new Map(Object.entries(assets).map(([path, url]) => [path.split("/").at(-1), url]));

export class PdfAssets {
  async fetch({ filename }: { filename: string }) {
    const url = byName.get(filename);
    if (!url) throw new Error(`PDF resource unavailable: ${filename}`);
    const value = await fetchData(url, "bytes");
    if (value instanceof Uint8Array) return value;
    throw new Error(`Invalid PDF resource: ${filename}`);
  }
}
