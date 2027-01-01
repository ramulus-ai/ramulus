import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildZipArchive,
  collectDiagnosticsEntries,
  crc32,
  exportDiagnosticsBundle,
  redactDiagnosticsText,
} from "./diagnostics.ts";

vi.mock("electron", () => ({ app: {}, dialog: {} }));

/** Minimal ZIP reader validating EOCD, Central Directory, Local File Headers, and CRC-32 integrity. */
function parseAndVerifyZip(buf: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (no comment -> last 22 bytes)
  expect(buf.length).toBeGreaterThanOrEqual(22);
  const eocdOffset = buf.length - 22;
  expect(buf.readUInt32LE(eocdOffset)).toBe(0x06054b50);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const files = new Map<string, Buffer>();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(buf.readUInt32LE(cursor)).toBe(0x02014b50);
    const method = buf.readUInt16LE(cursor + 10);
    expect(method).toBe(0); // STORE
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    expect(compSize).toBe(uncompSize);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const cdName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // Validate matching Local File Header
    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");
    expect(localName).toBe(cdName);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(dataStart, dataStart + uncompSize);
    expect(crc32(data)).toBe(expectedCrc);
    files.set(cdName, data);
  }
  expect(cursor).toBe(eocdOffset);
  return files;
}

describe("Desktop diagnostics redaction and ZIP export", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("redacts Bearer tokens, provider keys, RAMULUS_*_TOKEN, vault secrets, cookies, and 48+ char hex/base64url secrets", () => {
    const hexSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const b64UrlSecret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOp";
    const sample = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890.signature1234567890",
      "Header: Ramulus-Host superSecretHostToken123",
      "Anthropic key: sk-ant-api03-secretKeyValue1234567890",
      "OpenAI key: sk-proj-9876543210abcdef123456",
      "Google key: AIzaSyD-1234567890abcdefghijklmno",
      "GitHub PAT: ghp_1234567890abcdef1234567890abcdef1234",
      "GitHub OAuth: gho_abcdef1234567890abcdef1234567890abcd",
      "RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN=bridge-secret-999",
      "RAMULUS_HOST_TOKEN=host-secret-888",
      "vault_key=myVaultMasterSecret",
      "ref=vault:openai-prod-key",
      "Cookie: session=abc123; csrf=xyz789",
      '{"cookies": "sid=topsecret", "apiKey": "my-json-api-key"}',
      `raw_hex=${hexSecret}`,
      `raw_b64url=${b64UrlSecret}`,
      "Normal log line: Desktop started in 142ms at 2026-12-03T09:25:15.123Z",
    ].join("\n");

    const redacted = redactDiagnosticsText(sample);
    expect(redacted).not.toContain("payload1234567890");
    expect(redacted).not.toContain("superSecretHostToken123");
    expect(redacted).not.toContain("sk-ant-api03");
    expect(redacted).not.toContain("sk-proj-9876543210");
    expect(redacted).not.toContain("AIzaSyD-");
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("gho_abcdef123456");
    expect(redacted).not.toContain("bridge-secret-999");
    expect(redacted).not.toContain("host-secret-888");
    expect(redacted).not.toContain("myVaultMasterSecret");
    expect(redacted).not.toContain("openai-prod-key");
    expect(redacted).not.toContain("session=abc123");
    expect(redacted).not.toContain("sid=topsecret");
    expect(redacted).not.toContain("my-json-api-key");
    expect(redacted).not.toContain(hexSecret);
    expect(redacted).not.toContain(b64UrlSecret);
    expect(redacted).toContain("Normal log line: Desktop started in 142ms at 2026-12-03T09:25:15.123Z");
  });

  it("preserves routing outcomes but removes structured conversation and tool data", () => {
    const trace = {
      attempt: 2,
      status: "rate_limited",
      messages: [{ role: "user", content: [{ text: "private-message" }] }],
      toolOutput: { result: "private-output" },
      attachments: [{ name: "private-name", bytes: [42, 100] }],
      previous: JSON.stringify({ prompt: "private-prompt", workspace_account_id: "private-id" }),
    };
    const doctor = redactDiagnosticsText(JSON.stringify({ trace }, null, 2));
    expect(doctor).not.toContain("private-");
    expect(JSON.parse(doctor).trace).toMatchObject({ status: "rate_limited", attempt: 2 });
    const log = redactDiagnosticsText(`[runtime] ${JSON.stringify(trace)}\nconnected`);
    expect(log).not.toContain("private-");
    expect(log).toContain("rate_limited");
    expect(log).toContain("connected");
  });

  it("builds a spec-compliant ZIP archive with verified CRC-32 checksums", () => {
    const zip = buildZipArchive([
      { name: "metadata.json", data: '{"ok":true}\n', mtime: new Date("2026-12-03T10:00:00Z") },
      { name: "logs/host.log", data: "line 1\nline 2\n", mtime: new Date("2026-12-03T10:00:00Z") },
      { name: "notes/中文.txt", data: "你好 Ramulus", mtime: new Date("2026-12-03T10:00:00Z") },
    ]);

    const files = parseAndVerifyZip(zip);
    expect([...files.keys()]).toEqual(["metadata.json", "logs/host.log", "notes/中文.txt"]);
    expect(files.get("metadata.json")?.toString("utf8")).toBe('{"ok":true}\n');
    expect(files.get("logs/host.log")?.toString("utf8")).toBe("line 1\nline 2\n");
    expect(files.get("notes/中文.txt")?.toString("utf8")).toBe("你好 Ramulus");
  });

  it("keeps only the cause of a late account error or a failed diagnostic read", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-diag-test-"));
    tempDirs.push(root);
    const marker = "diagnostic-raw private@example.invalid";
    const entries = await collectDiagnosticsEntries({
      desktopData: root,
      ramulusHome: root,
      crashDumpsDir: join(root, "Crashpad"),
      getLocalHostDoctor: async () => {
        throw new Error(marker);
      },
    });
    const error = entries.find((row) => row.name === "doctor-error.json");
    expect(JSON.parse(String(error?.data))).toEqual({ error: "doctor_unavailable" });
    const line = "[runtime] agent-a: rate_limited";
    expect(redactDiagnosticsText(`${line}: ${marker}\nready`)).toBe(`${line}\nready`);
    expect(redactDiagnosticsText(JSON.stringify({ triedIdentities: [marker], triedMemberIds: ["member-a"] }))).toBe(
      JSON.stringify({ triedIdentities: "[REDACTED]", triedMemberIds: ["member-a"] }),
    );
  });

  it("collects redacted logs, crash dump inventory, and doctor snapshot, then writes an atomic ZIP", async () => {
    const root = await mkdtemp(join(tmpdir(), "ramulus-diag-test-"));
    tempDirs.push(root);
    const desktopData = join(root, "desktop");
    const hostServiceDir = join(root, "host-service");
    const crashDir = join(desktopData, "Crashpad");
    await Promise.all([
      mkdir(desktopData, { recursive: true }),
      mkdir(hostServiceDir, { recursive: true }),
      mkdir(crashDir, { recursive: true }),
    ]);

    await writeFile(
      join(hostServiceDir, "supervisor.log"),
      `{"prompt":"${"x".repeat(1024 * 1024)}private-tail"}\nsupervisor ready RAMULUS_HOST_TOKEN=supersecret123\n`,
      "utf8",
    );
    const accountTrace = {
      event: "account_switch",
      status: "rate_limited",
      accountId: "private-account",
      email: "member@example.invalid",
      displayName: 'Name "private-label"',
      organizationId: "private-organization",
      prompt: 'Summarize "private-conversation"',
      fileContent: "Private file\nprivate-source",
      accessToken: 'escaped "private-token"',
      messages: [{ role: "user", content: "private-message" }],
      attachments: [{ name: "private-name", text: "private-body" }],
      toolOutput: { body: "private-output" },
    };
    await writeFile(
      join(hostServiceDir, "host.log"),
      `host auth Bearer secretBearerToken999\n${JSON.stringify(accountTrace)}\nlogin member@example.invalid token=private-auth\n`,
      "utf8",
    );
    await writeFile(join(desktopData, "renderer.log"), "desktop ok sk-ant-secretkey123456789\n", "utf8");
    await writeFile(join(crashDir, "dump-001.dmp"), Buffer.alloc(64, 0xaa));

    const entries = await collectDiagnosticsEntries({
      desktopData,
      ramulusHome: root,
      crashDumpsDir: crashDir,
      getLocalHostDoctor: async () => ({
        status: "healthy",
        token: "should-be-redacted",
      }),
    });
    expect(entries.map((e) => e.name)).toEqual([
      "metadata.json",
      "logs/supervisor.log",
      "logs/host.log",
      "logs/desktop/renderer.log",
      "crashes/crash-dumps.json",
      "doctor.json",
    ]);

    const outZipPath = join(root, "bundle.zip");
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: outZipPath }));
    const res = await exportDiagnosticsBundle({} as BrowserWindow, {
      desktopData,
      ramulusHome: root,
      crashDumpsDir: crashDir,
      getLocalHostDoctor: async () => ({ status: "healthy", token: "should-be-redacted", accountTrace }),
      showSaveDialog,
    });

    expect(res).toEqual({ savedPath: outZipPath, filesIncluded: 6 });
    const rawZip = await readFile(outZipPath);
    const extracted = parseAndVerifyZip(rawZip);
    expect(extracted.get("logs/supervisor.log")?.toString("utf8")).not.toContain("supersecret123");
    expect(extracted.get("logs/supervisor.log")?.toString("utf8")).not.toContain("private-tail");
    expect(extracted.get("logs/supervisor.log")?.toString("utf8")).toContain("supervisor ready");
    expect(extracted.get("logs/host.log")?.toString("utf8")).not.toContain("secretBearerToken999");
    expect(extracted.get("logs/desktop/renderer.log")?.toString("utf8")).not.toContain("sk-ant-secretkey");
    expect(extracted.get("doctor.json")?.toString("utf8")).not.toContain("should-be-redacted");
    for (const file of ["doctor.json", "logs/host.log"]) {
      const content = extracted.get(file)!.toString("utf8");
      expect(content).not.toMatch(/member@example.invalid|private-|Private file/);
      expect(content).toContain("account_switch");
      expect(content).toContain("rate_limited");
    }
    expect(JSON.parse(extracted.get("doctor.json")!.toString("utf8")).status).toBe("healthy");
    expect(extracted.get("crashes/crash-dumps.json")?.toString("utf8")).toContain("dump-001.dmp");

    // Canceled dialog writes nothing and reports savedPath: null
    const cancelRes = await exportDiagnosticsBundle({} as BrowserWindow, {
      desktopData,
      ramulusHome: root,
      crashDumpsDir: crashDir,
      showSaveDialog: async () => ({ canceled: true, filePath: "" }),
    });
    expect(cancelRes).toEqual({ savedPath: null, filesIncluded: 0 });
  });
});
