import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "vitest";
import { geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { createAgentAdapters } from "./index.ts";
import { AGENT_MANIFESTS, type AgentManifestEntry } from "./registry.ts";
import { EventLog, startOptions } from "./testing/harness.ts";

// Resolve a fixture launcher through the real PATH lookup. Only the vendor process is a fixture.
// The test never reads a user's account or passes provider credentials to a child.
async function exerciseCliSession(manifest: AgentManifestEntry, fixtures: string) {
  const { id, command } = manifest;
  assert(command);
  const root = mkdtempSync(join(tmpdir(), "CLI 中文 (test) "));
  const bin = join(root, "100% !bin!");
  const log = join(root, "log.jsonl");
  const windows = process.platform === "win32";
  const config = [geminiConfig, opencodeConfig, ...additionalAcpAgents].find((entry) => entry.id === id);
  const ask = config?.modes.ask;
  const mode = typeof ask === "string" ? ask : (ask?.[0] ?? "default");
  const fixture = pathToFileURL(join(fixtures, `fake-${config ? "acp" : id}.mjs`));
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: [bin, dirname(process.execPath)].join(delimiter),
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    APPDATA: join(root, "Roaming"),
    LOCALAPPDATA: join(root, "Local"),
    FAKE_LOG: log,
    FAKE_VERSION: "9.9.9",
    FAKE_ACP_RESUME: "1",
    FAKE_ACP_CLOSE: "1",
    FAKE_ACP_MODES_JSON: JSON.stringify({ currentModeId: mode, availableModes: [{ id: mode, name: mode }] }),
    FAKE_ACP_COPILOT_PERMS: id === "copilot" ? "1" : "",
    FAKE_ACP_CLINE_PERMS: id === "cline" ? "1" : "",
    FAKE_MINIMAX: id === "minimax-code" ? "1" : "",
    RAMULUS_HOST_TOKEN: "fixture-host-only",
    RAMULUS_MAGPIE_API_KEY: "fixture-gateway-only",
  };
  try {
    mkdirSync(bin);
    const script = join(bin, windows ? "entry.mjs" : command);
    writeFileSync(
      script,
      `#!/usr/bin/env node
if (process.env.RAMULUS_HOST_TOKEN || process.env.RAMULUS_MAGPIE_API_KEY) process.exit(74);
await import(${JSON.stringify(fixture.href)});
`,
      { mode: 0o700 },
    );
    if (windows) {
      writeFileSync(join(bin, command), "#!/bin/sh\nexit 75\n");
      writeFileSync(join(bin, `${command}.cmd`), '@echo off\r\nnode "%~dp0entry.mjs" %*\r\n');
    }
    const adapter = createAgentAdapters({ env }).find((a) => a.id === id);
    assert(adapter);
    const readiness = await adapter.probe();
    assert.equal(readiness.version, "9.9.9", `${id} probe: ${readiness.status} ${readiness.message ?? ""}`);
    const session = await adapter.start(startOptions(root, { permissionMode: id === "pi" ? "auto" : "ask" }));
    try {
      const events = new EventLog(session);
      const text = "Windows 测试 💡 & %PATH%";
      await session.send({ text, mentions: [] });
      const result = await events.waitFor("turn.done", 15_000);
      assert.equal(result.status, "completed");
      assert.equal(events.of("error").length, 0);
      assert.equal(events.of("turn.done").length, 1);
      assert(readFileSync(log, "utf8").includes(text));
      assert.equal(session.nativeRef()?.executor, id);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

it.each(AGENT_MANIFESTS)(
  "discovers $id on PATH, probes, sends a Unicode turn and closes",
  async (manifest) => {
    await exerciseCliSession(manifest, resolve(import.meta.dirname, "../fixtures"));
  },
  60_000,
);
