import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, CommandInput, CommandType } from "@ramulus/core";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createControlledAdapter, fullCaps } from "../testing/controlled-adapter.ts";
import {
  AttachmentStore,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  resolveAttachmentExtension,
} from "./attachments.ts";
import { openDb } from "./db.ts";
import {
  DocumentExtractionError,
  DocumentExtractor,
  EXTRACTOR_VERSION,
  MAX_ZIP_LIST_ENTRIES,
} from "./document-extractor.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds: number[] = [];

  for (const text of pages) {
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = text ? `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET` : "";
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

function makeDocx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</w:t></w:r></w:p>`)
    .join("");
  const zipped = zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        "</Types>",
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        "</Relationships>",
    ),
    "word/document.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    ),
  });
  return Buffer.from(zipped);
}

function makeXlsx(sheets: Array<{ name: string; rows: Array<Array<string | number>> }>): Buffer {
  const sheetXml = (rows: Array<Array<string | number>>) => {
    const colLetter = (idx: number) => String.fromCharCode(65 + idx);
    const body = rows
      .map((row, rIdx) => {
        const cells = row
          .map((val, cIdx) => {
            const ref = `${colLetter(cIdx)}${rIdx + 1}`;
            if (typeof val === "number") return `<c r="${ref}"><v>${val}</v></c>`;
            const esc = val.replace(/&/g, "&amp;").replace(/</g, "&lt;");
            return `<c r="${ref}" t="inlineStr"><is><t>${esc}</t></is></c>`;
          })
          .join("");
        return `<row r="${rIdx + 1}">${cells}</row>`;
      })
      .join("");
    return (
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`
    );
  };

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets
          .map(
            (_s, i) =>
              `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
          )
          .join("") +
        "</Types>",
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        "</Relationships>",
    ),
    "xl/workbook.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
        "</sheets></workbook>",
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets
          .map(
            (_s, i) =>
              `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
          )
          .join("") +
        "</Relationships>",
    ),
  };
  sheets.forEach((s, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s.rows));
  });
  return Buffer.from(zipSync(files));
}

function makePptx(slides: Array<{ num: number; lines: string[]; notes?: string }>): Buffer {
  const files: Record<string, Uint8Array> = {};
  for (const slide of slides) {
    const paragraphs = slide.lines.map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`).join("");
    files[`ppt/slides/slide${slide.num}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
    if (slide.notes) {
      files[`ppt/notesSlides/notesSlide${slide.num}.xml`] = strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${slide.notes}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      );
    }
  }
  return Buffer.from(zipSync(files));
}

describe("DocumentExtractor", () => {
  it("extracts PDF pages with page markers and detects scanned/image-only PDFs", async () => {
    const dir = makeTempDir("ramulus-doc-pdf-");
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    const extractor = new DocumentExtractor(db);

    const pdfBytes = makePdf(["First page overview", "Second page financials"]);
    const res = await extractor.extractBuffer({
      bytes: pdfBytes,
      name: "quarterly.pdf",
      mime: "application/pdf",
    });
    expect(res).not.toBeNull();
    if (!res) throw new Error("Expected PDF extraction result");
    expect(res.pageCount).toBe(2);
    expect(res.extractorVersion).toBe(EXTRACTOR_VERSION);
    expect(res.text).toContain("--- Page 1 ---");
    expect(res.text).toContain("First page overview");
    expect(res.text).toContain("--- Page 2 ---");
    expect(res.text).toContain("Second page financials");
    expect(res.summary).toContain("2 pages");

    const scannedBytes = makePdf([""]);
    const scanned = await extractor.extractBuffer({
      bytes: scannedBytes,
      name: "scan.pdf",
      mime: "application/pdf",
    });
    expect(scanned).not.toBeNull();
    if (!scanned) throw new Error("Expected scanned PDF extraction result");
    expect(scanned.pageCount).toBe(1);
    expect(scanned.text.toLowerCase()).toContain("scanned");
    expect(scanned.summary?.toLowerCase()).toContain("scanned");
  });

  it("extracts DOCX, XLSX, PPTX, CSV/TSV, HTML, and Audio metadata cleanly", async () => {
    const dir = makeTempDir("ramulus-doc-formats-");
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    const extractor = new DocumentExtractor(db);

    // DOCX
    const docx = await extractor.extractBuffer({
      bytes: makeDocx(["Project Charter", "Deliverables & Milestones"]),
      name: "charter.docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    expect(docx?.text).toContain("Project Charter");
    expect(docx?.text).toContain("Deliverables & Milestones");
    expect(docx?.summary).toContain("DOCX");

    // XLSX (multi-sheet)
    const xlsx = await extractor.extractBuffer({
      bytes: makeXlsx([
        {
          name: "Summary",
          rows: [
            ["Region", "Revenue"],
            ["APAC", 420],
            ["EMEA", 380],
          ],
        },
        {
          name: "Details",
          rows: [
            ["SKU", "Units"],
            ["Widget", 15],
          ],
        },
      ]),
      name: "sales.xlsx",
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    expect(xlsx?.sheetNames).toEqual(["Summary", "Details"]);
    expect(xlsx?.text).toContain("## Sheet: Summary (3 rows × 2 cols)");
    expect(xlsx?.text).toContain("| APAC | 420 |");
    expect(xlsx?.text).toContain("## Sheet: Details (2 rows × 2 cols)");

    // PPTX (numeric slide order 1, 2, 10 + speaker notes + entity unescaping)
    const pptx = await extractor.extractBuffer({
      bytes: makePptx([
        { num: 10, lines: ["Closing &amp; Next Steps"] },
        { num: 2, lines: ["Agenda &lt;Q3&gt;"], notes: "Remind team about deadline" },
        { num: 1, lines: ["Title Slide"] },
      ]),
      name: "deck.pptx",
      mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    expect(pptx?.pageCount).toBe(3);
    const pptxText = pptx?.text ?? "";
    const idx1 = pptxText.indexOf("--- Slide 1 ---");
    const idx2 = pptxText.indexOf("--- Slide 2 ---");
    const idx10 = pptxText.indexOf("--- Slide 10 ---");
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx2).toBeGreaterThan(idx1);
    expect(idx10).toBeGreaterThan(idx2);
    expect(pptxText).toContain("Agenda <Q3>");
    expect(pptxText).toContain("Notes:\nRemind team about deadline");
    expect(pptxText).toContain("Closing & Next Steps");

    // CSV & TSV
    const csv = await extractor.extractBuffer({
      bytes: Buffer.from('Name,Role,Note\n"Ada, L.",Engineer,Lead\nBob,Designer,Core\n', "utf8"),
      name: "team.csv",
      mime: "text/csv",
    });
    expect(csv?.summary).toContain("CSV (2 rows × 3 cols");
    expect(csv?.text).toContain("| Ada, L. | Engineer | Lead |");

    const tsv = await extractor.extractBuffer({
      bytes: Buffer.from("Key\tValue\nmode\tgeneral\n", "utf8"),
      name: "config.tsv",
      mime: "text/tab-separated-values",
    });
    expect(tsv?.summary).toContain("TSV (1 rows × 2 cols");
    expect(tsv?.text).toContain("| mode | general |");

    // HTML stripping
    const html = await extractor.extractBuffer({
      bytes: Buffer.from(
        "<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello &amp; Welcome</h1><p>Body text</p></body></html>",
        "utf8",
      ),
      name: "page.html",
      mime: "text/html",
    });
    expect(html?.text).toContain("Hello & Welcome");
    expect(html?.text).toContain("Body text");
    expect(html?.text).not.toContain("alert(1)");
    expect(html?.text).not.toContain("color:red");

    // Audio metadata + offline STT hook
    const audio = await extractor.extractBuffer({
      bytes: Buffer.from("ID3fake-mp3-bytes"),
      name: "memo.mp3",
      mime: "audio/mpeg",
    });
    expect(audio?.summary).toContain("local offline STT");
    expect(audio?.text).toContain("memo.mp3");

    const sttExtractor = new DocumentExtractor(db, {
      transcribeAudio: async () => "Offline transcript ready",
    });
    const transcribed = await sttExtractor.extractBuffer({
      bytes: Buffer.from("ID3different-mp3-bytes"),
      name: "meeting.mp3",
      mime: "audio/mpeg",
    });
    expect(transcribed?.text).toBe("Offline transcript ready");
    expect(transcribed?.summary).toContain("transcribed via local offline STT");
  });

  it("lists ZIP entries safely, caps at 500 entries, and rejects malformed/zip-bomb archives", async () => {
    const dir = makeTempDir("ramulus-doc-zip-");
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    const extractor = new DocumentExtractor(db);

    // Normal ZIP with > 500 entries -> capped at 500, truncated: true
    const manyEntries: Record<string, Uint8Array> = {};
    for (let i = 0; i < MAX_ZIP_LIST_ENTRIES + 20; i++) {
      manyEntries[`files/item-${String(i).padStart(3, "0")}.txt`] = strToU8("ok");
    }
    const bigZip = Buffer.from(zipSync(manyEntries));
    const listed = await extractor.extractBuffer({ bytes: bigZip, name: "bundle.zip", mime: "application/zip" });
    expect(listed).not.toBeNull();
    if (!listed) throw new Error("Expected ZIP extraction result");
    expect(listed.truncated).toBe(true);
    expect(listed.summary).toContain(`${MAX_ZIP_LIST_ENTRIES + 20} entries`);
    expect(listed.summary).toContain(`showing first ${MAX_ZIP_LIST_ENTRIES}`);
    expect(listed.text).toContain("files/item-000.txt");
    expect(listed.text).not.toContain(`files/item-${MAX_ZIP_LIST_ENTRIES}.txt`);

    // Malformed ZIP
    await expect(
      extractor.extractBuffer({ bytes: Buffer.from("not a valid zip file"), name: "bad.zip", mime: "application/zip" }),
    ).rejects.toThrow(DocumentExtractionError);

    // Zip bomb (15 MiB of zeroes compresses to ~15 KiB -> ratio ~1000x > 200x threshold)
    const bomb = Buffer.from(zipSync({ "bomb.txt": new Uint8Array(15 * 1024 * 1024) }));
    await expect(extractor.extractBuffer({ bytes: bomb, name: "bomb.zip", mime: "application/zip" })).rejects.toThrow(
      /ratio|limit/i,
    );
  });

  it("caches extractions in SQLite by (sha256, extractor_version) and trims text over maxChars", async () => {
    const dir = makeTempDir("ramulus-doc-cache-");
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    const extractor = new DocumentExtractor(db, { maxChars: 120 });

    const filePath = join(dir, "notes.md");
    writeFileSync(filePath, `# Heading\n${"x".repeat(300)}`, "utf8");

    const first = await extractor.extractFile({ filePath, name: "notes.md", mime: "text/markdown" });
    expect(first).not.toBeNull();
    if (!first) throw new Error("Expected markdown extraction result");
    expect(first.truncated).toBe(true);
    expect(first.text.length).toBe(120);

    // Remove source file on disk and re-extract with same sha256 -> served directly from SQLite cache!
    unlinkSync(filePath);
    const second = await extractor.extractFile({
      filePath,
      name: "notes.md",
      mime: "text/markdown",
      sha256: first.sha256,
    });
    expect(second).toEqual(first);
  });
});

describe("AttachmentStore upgrades & runtime extraction delivery", () => {
  it("enforces 50 MB file / 20 MB image limits and preserves sanitized allowlisted extensions on disk", async () => {
    expect(MAX_FILE_ATTACHMENT_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_IMAGE_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);

    // Extension resolution: MIME map first, then sanitized allowlisted filename ext, fallback bin
    expect(resolveAttachmentExtension("file", "application/pdf", "anything.exe", true)).toBe("pdf");
    expect(resolveAttachmentExtension("file", "application/octet-stream", "Report.PPTX", true)).toBe("pptx");
    expect(resolveAttachmentExtension("file", "text/plain", "script.py", true)).toBe("py");
    expect(resolveAttachmentExtension("file", "application/octet-stream", "../../malware.exe", true)).toBe("bin");
    expect(resolveAttachmentExtension("file", "application/octet-stream", "weird.p$df", true)).toBe("bin");

    const dir = makeTempDir("ramulus-att-store-");
    const db = openDb(join(dir, "host.db"));
    cleanup.push(() => db.close());
    db.exec(
      "INSERT INTO projects (id, name, personal, created_at) VALUES ('p1', 'P', 0, 1);" +
        "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES ('w1', 'p1', 'h1', 'W', '/tmp/w', 0, 1);",
    );

    const store = new AttachmentStore(db, dir);
    const pdfRef = store.create("w1", {
      kind: "file",
      name: "spec.pdf",
      mime: "application/pdf",
      bytes: makePdf(["Architecture Overview"]),
    });
    const storedPdf = store.get(pdfRef.id);
    expect(storedPdf?.filePath.endsWith(".pdf")).toBe(true);
    expect(storedPdf ? existsSync(storedPdf.filePath) : false).toBe(true);

    const unsafeRef = store.create("w1", {
      kind: "file",
      name: "payload.exe",
      mime: "application/octet-stream",
      bytes: Buffer.from("MZ-binary"),
    });
    expect(store.get(unsafeRef.id)?.filePath.endsWith(".bin")).toBe(true);

    // Sync resolveForWorkspace stays synchronous without running PDF extraction yet
    const syncResolved = store.resolveForWorkspace("w1", [pdfRef]);
    expect(syncResolved[0]?.extractedText).toBeUndefined();

    // Async resolveWithExtractionForWorkspace populates extraction and caches it in SQLite
    const asyncResolved = await store.resolveWithExtractionForWorkspace("w1", [pdfRef]);
    expect(asyncResolved[0]?.extractedText).toContain("Architecture Overview");
    expect(asyncResolved[0]?.pageCount).toBe(1);
    expect(asyncResolved[0]?.extractorVersion).toBe(EXTRACTOR_VERSION);
    expect(asyncResolved[0]?.extractedSummary).toContain("PDF");

    // Subsequent sync resolveForWorkspace now sees the cached extraction immediately
    const syncAfter = store.resolveForWorkspace("w1", [pdfRef]);
    expect(syncAfter[0]?.extractedText).toContain("Architecture Overview");
  });

  it("delivers extracted document content on ResolvedAttachment before session.send()", async () => {
    const dir = makeTempDir("ramulus-att-runtime-");
    const adapter = createControlledAdapter("codex", { ...fullCaps, imageInput: true, fileAttachment: true });
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "TestHost",
    };
    const host = createHost(config, {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { flushMs: 5, deltaCoalesceMs: 5 },
    });
    cleanup.push(() => host.close());
    await host.executors.refresh();

    let seq = 0;
    const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
      executeCommand(host, { ...input, type, commandId: `c-${++seq}` } as unknown as Command);

    const proj = await cmd("project.create", { name: "Docs" });
    const projectId = proj.result?.projectId;
    if (!projectId) throw new Error("Expected projectId");
    const wsDir = join(dir, "ws");
    mkdirSync(wsDir);
    const wsRes = await cmd("workspace.add", { projectId, path: wsDir, name: "WS" });
    const wsId = wsRes.result?.workspaceId;
    if (!wsId) throw new Error("Expected workspaceId");

    const csvRef = host.attachments.create(wsId, {
      kind: "file",
      name: "metrics.csv",
      mime: "text/csv",
      bytes: Buffer.from("Metric,Score\nLatency,99\nAccuracy,98\n", "utf8"),
    });

    const created = await cmd("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Analyze metrics",
      mentions: [],
      attachments: [csvRef],
    });
    expect(created.status).toBe("accepted");

    const session = await adapter.waitForSend(1);
    const deliveredAtt = session.sent[0]?.attachments?.[0];
    expect(deliveredAtt?.filePath?.endsWith(".csv")).toBe(true);
    expect(deliveredAtt?.extractedText).toContain("| Latency | 99 |");
    expect(deliveredAtt?.extractedSummary).toContain("CSV (2 rows × 2 cols");
    expect(deliveredAtt?.extractorVersion).toBe(EXTRACTOR_VERSION);
  });
});
