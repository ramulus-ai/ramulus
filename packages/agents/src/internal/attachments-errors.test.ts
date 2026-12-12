import type { ResolvedAttachment } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { composeTurnText, formatAttachmentContext, MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS } from "./attachments.ts";
import { buildAgentError, classifyFailure } from "./errors.ts";

function makeAttachment(overrides: Partial<ResolvedAttachment> = {}): ResolvedAttachment {
  return {
    id: "att_1",
    kind: "file",
    name: "report.pdf",
    mime: "application/pdf",
    size: 4096,
    sha256: "a".repeat(64),
    filePath: "/data/attachments/aa/aaaa.pdf",
    ...overrides,
  };
}

describe("formatAttachmentContext", () => {
  it("formats extracted document text with real-extension path and summary", () => {
    const out = formatAttachmentContext(
      makeAttachment({
        extractedSummary: "PDF (2 pages, 35 chars)",
        extractedText: "--- Page 1 ---\nQuarterly Revenue: $1.2M",
        pageCount: 2,
        extractorVersion: 1,
      }),
    );
    expect(out).toBe(
      "[Attached file: report.pdf (/data/attachments/aa/aaaa.pdf) — PDF (2 pages, 35 chars)]\n--- Page 1 ---\nQuarterly Revenue: $1.2M",
    );
  });

  it("bounds long extracted text excerpts to MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS", () => {
    const huge = "A".repeat(MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS + 500);
    const out = formatAttachmentContext(
      makeAttachment({
        name: "huge.txt",
        mime: "text/plain",
        filePath: "/data/attachments/bb/bbbb.txt",
        extractedSummary: "TXT (1 line, 8500 chars)",
        extractedText: huge,
      }),
    );
    expect(out).toContain("[Attached file: huge.txt (/data/attachments/bb/bbbb.txt) — TXT (1 line, 8500 chars)]");
    expect(out).toContain(`Excerpt truncated to ${MAX_EXTERNAL_ATTACHMENT_EXCERPT_CHARS} chars`);
    expect(out).toContain("/data/attachments/bb/bbbb.txt");
    expect(out.length).toBeLessThan(huge.length);
  });

  it("prefers inlineText over extractedText when inlineText is provided", () => {
    const out = formatAttachmentContext(
      makeAttachment({
        kind: "snippet",
        name: "snippet.ts",
        mime: "text/plain",
        language: "ts",
        inlineText: "export const ok = true;",
        extractedText: "should not be used",
      }),
    );
    expect(out).toContain("```ts\nexport const ok = true;\n```");
    expect(out).not.toContain("should not be used");
  });

  it("falls back cleanly to path + optional summary when no extractedText exists", () => {
    const plain = formatAttachmentContext(makeAttachment());
    expect(plain).toBe("[Attached file: report.pdf (/data/attachments/aa/aaaa.pdf)]");

    const withSummary = formatAttachmentContext(
      makeAttachment({ extractedSummary: "Extraction unavailable: invalid archive" }),
    );
    expect(withSummary).toBe(
      "[Attached file: report.pdf (/data/attachments/aa/aaaa.pdf) — Extraction unavailable: invalid archive]",
    );
  });

  it("composes turn prompt with extracted attachment context", () => {
    const composed = composeTurnText("Summarize this deck", [
      makeAttachment({
        name: "deck.pptx",
        mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        filePath: "/data/attachments/cc/cccc.pptx",
        extractedSummary: "PPTX (3 slides)",
        extractedText: "--- Slide 1 ---\nRoadmap",
      }),
    ]);
    expect(composed).toContain("Summarize this deck");
    expect(composed).toContain("[Attached file: deck.pptx (/data/attachments/cc/cccc.pptx) — PPTX (3 slides)]");
    expect(composed).toContain("Roadmap");
  });
});

describe("classifyFailure", () => {
  it("classifies rate limit, billing, overload, context overflow, safety, and network errors distinctly", () => {
    expect(classifyFailure("HTTP 429 Too Many Requests")).toBe("rate_limited");
    expect(classifyFailure("Rate limit reached for gpt-5")).toBe("rate_limited");
    expect(classifyFailure("API rate-limited; retry-after: 30s")).toBe("rate_limited");
    expect(classifyFailure("RESOURCE_EXHAUSTED: tokens per minute exceeded")).toBe("rate_limited");
    expect(classifyFailure("触发速率限制，请稍后重试")).toBe("rate_limited");

    expect(classifyFailure("You exceeded your current quota, please check billing")).toBe("billing_required");
    expect(classifyFailure("HTTP 402 Payment Required: insufficient credits")).toBe("billing_required");

    expect(classifyFailure("overloaded_error: Anthropic servers are overloaded")).toBe("overloaded");
    expect(classifyFailure("Error 529: Service overloaded")).toBe("overloaded");

    expect(classifyFailure("maximum context length exceeded (131072 tokens)")).toBe("context_overflow");
    expect(classifyFailure("Output blocked by content moderation policy")).toBe("content_filtered");
    expect(classifyFailure("fetch failed: ETIMEDOUT")).toBe("network_error");
  });

  it("preserves auth_required, model_unavailable, and fallback classification", () => {
    expect(classifyFailure("401 Unauthorized: invalid api key")).toBe("auth_required");
    expect(classifyFailure("Authentication required, please log in")).toBe("auth_required");
    expect(classifyFailure("Model gpt-99 not found")).toBe("model_unavailable");
    expect(classifyFailure("Unexpected socket hang up", "transport_lost")).toBe("transport_lost");
  });

  it("unwraps payloads, strips ANSI, and redacts secrets in buildAgentError", () => {
    const err = buildAgentError(
      '\x1b[31mError 401:\x1b[0m {"error":{"code":"invalid_api_key","message":"Invalid key sk-1234567890abcdefghijklmnop"}}',
    );
    expect(err.code).toBe("auth_required");
    expect(err.retryable).toBe(false);
    expect(err.nativeCode).toBe("invalid_api_key");
    expect(err.message).not.toContain("\x1b[");
    expect(err.message).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(err.detail).not.toContain("sk-1234567890abcdefghijklmnop");
  });
});
