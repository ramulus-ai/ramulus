import { readFileSync } from "node:fs";
import { HostRequestError } from "@ramulus/client/errors";
import { PreferenceOperation, preferenceFields } from "@ramulus/core";
import { expect, it } from "vitest";
import { createCliRegistry, runCli } from "../cli.ts";
import { formatErrorEnvelope } from "../framework/envelope.ts";
import { settingLinks } from "./settings-directory.ts";

it("distinguishes a pre-feature Host from a lost window without falling back to preferences", () => {
  const old = formatErrorEnvelope("settings targets", new HostRequestError(404, "not_found", "Endpoint not found"));
  expect(old.envelope.error.code).toBe("unsupported");
  const missing = formatErrorEnvelope(
    "settings get",
    new HostRequestError(404, "not_found", "Open the target workbench"),
  );
  expect(missing.envelope.error.code).toBe("not_found");
});
it("covers every static settings entry and keeps the discovery catalog serializable", async () => {
  const src = readFileSync(
    new URL("../../../../packages/workbench-ui/src/settings/registry.ts", import.meta.url),
    "utf8",
  )
    .split("export const SETTING_ITEMS")[1]!
    .split("export interface")[0]!;
  const rows = [...src.matchAll(/\bid: "([^"]+)"/g)].map((m) => m[1]!);
  expect(rows.length).toBeGreaterThan(100);
  const entries = new Set([...preferenceFields, ...settingLinks].map((f) => f.item));
  expect(rows.filter((id) => !entries.has(id))).toEqual([]);
  expect([...entries].filter((id) => !rows.includes(id))).toEqual([]);
  const keys = [...preferenceFields, ...settingLinks].map((f) => f.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(preferenceFields.map((f) => f.key)).size).toBe(preferenceFields.length);
  const commands = await createCliRegistry().exportCatalog({ includeSchema: true });
  const names = new Set(commands.map((c) => c.fullCommand));
  expect(settingLinks.filter((row) => !names.has(row.command.split(" --")[0]!)).map((row) => row.key)).toEqual([]);
  const directory = JSON.parse((await runCli(["settings", "list", "--json"], {})).stdout).data as {
    command: string;
    key: string;
    domain: string;
  }[];
  const discoverable = new Set(directory.map((row) => row.command));
  const families = new Set(["agent", "library", "executors", "vault", "profile", "suite", "skills"]);
  expect(commands.filter((c) => families.has(c.family) && !discoverable.has(c.fullCommand))).toEqual([]);
  expect(new Set(directory.map((row) => row.key)).size).toBe(directory.length);
  expect(commands.map((c) => c.fullCommand)).toEqual(
    expect.arrayContaining(["agent configure", "settings set", "library restore", "executors bindings set"]),
  );
});
it("exposes typed management actions offline and keeps local control opt-in in the window", async () => {
  const env = { RAMULUS_AGENT_TOKEN: "fixture", RAMULUS_HOST_URL: "http://127.0.0.1:1" };
  const about = await runCli(["settings", "about", "--json"], env);
  expect(about.exitCode).toBe(0);
  expect(JSON.parse(about.stdout).data.privacy).toMatch(/^https:/);
  const directory = await runCli(["settings", "actions", "--json"], env);
  const actions = JSON.parse(directory.stdout).data;
  expect(actions.find((a: { kind: string }) => a.kind === "permission").access).toBe("human_only");
  expect(actions.find((a: { kind: string }) => a.kind === "activate").access).toBe("check_target");
  expect(settingLinks.filter((row) => row.support === "workbench").map((row) => row.key)).toEqual([
    "data.settingsControl",
  ]);
});
it("links every typed management action to the settings directory with the same access as the Host", async () => {
  for (const agent of [false, true]) {
    const env = agent ? { RAMULUS_AGENT_TOKEN: "fixture" } : {};
    const list = async (sub: string) => JSON.parse((await runCli(["settings", sub, "--json"], env)).stdout).data;
    const rows = (await list("list")) as { key: string; operations?: string[]; access: string; command: string }[];
    const kinds = PreferenceOperation.options.map((op) => op.shape.kind.value);
    expect(new Set(rows.flatMap((row) => row.operations ?? []))).toEqual(new Set(kinds));
    for (const action of await list("actions")) {
      expect(action.targetRequired).toBe(!agent);
      expect(action.access).toBe(action.operatorOnly ? (agent ? "human_only" : "operator") : "check_target");
    }
    const get = (key: string) => rows.find((row) => row.key === key);
    expect(get("typo.presets")?.access).toBe("check_target");
    expect(get("appearance.customThemes")?.access).toBe("check_target");
    expect(get("keys.preset")?.operations).toContain("bind");
    expect(get("general.sidebarGroup")?.operations).toContain("sidebar");
    expect(get("appearance.rail.visible")?.operations).toContain("rail");
    expect(get("host.computer.blocklist")?.command).toBe("settings computer --group safety");
  }
});
it("validates inline input before opening a Host without echoing fragments or accepting inline credentials", async () => {
  for (const [command, code] of [
    ["library connector connect", "invalid_json_input"],
    ["library connector key", "invalid_argument"],
    ["settings plan", "invalid_json_input"],
    ["settings manage", "invalid_json_input"],
  ] as const) {
    const result = await runCli([...command.split(" "), "--input", '  {"label":secret-example}', "--json"], {
      RAMULUS_HOME: "/nonexistent/ramulus-test",
      RAMULUS_HOST_URL: "http://127.0.0.1:1",
    });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout).error.code).toBe(code);
    expect(result.stdout + result.stderr).not.toContain("secret-example");
  }
});
it("finds cross-domain settings regardless of the CLI display language", async () => {
  for (const locale of ["en", "zh-CN"]) {
    for (const [query, expected] of [
      ["账号池", "executors pools"],
      ["订阅", "settings manage"],
      ["推理强度", "agent configure"],
      ["default model", "agent defaults"],
      ["原生规则", "library assets"],
      ["身份继承", "executors bindings resolve"],
      ["设备码", "executors login-start"],
      ["消费者", "library consumers"],
    ] as const) {
      const out = await runCli(["settings", "list", "--search", query, "--json"], { RAMULUS_LOCALE: locale });
      expect(
        JSON.parse(out.stdout).data.some((x: { command: string }) => x.command.startsWith(expected)),
        query,
      ).toBe(true);
    }
  }
});
it("finds appearance without a live Host and refuses privileged commands in Agent mode", async () => {
  const env = { RAMULUS_AGENT_TOKEN: "fake", RAMULUS_HOST_URL: "http://127.0.0.1:1" };
  const nested = await runCli(
    ["executors", "bindings", "resolve", "--executor", "codex", "--workspace", "current", "--json"],
    env,
  );
  expect(JSON.parse(nested.stdout).command).toBe("executors bindings resolve");
  const blank = await runCli(["settings", "get", "--json"], env);
  expect(blank.exitCode).toBe(2);
  expect(JSON.parse(blank.stdout).error.hint).toContain("settings list");
  const out = await runCli(["settings", "list", "--search", "植物", "--json"], env);
  expect(JSON.parse(out.stdout).data.map((e: { key: string }) => e.key)).toContain("appearance.backdrop");
  for (const args of [
    ["executors", "pools"],
    ["executors", "login-start", "codex", "--method", "chatgpt_device_code"],
    ["executors", "bindings", "resolve", "--executor", "codex", "--workspace", "w1"],
    ["agent", "defaults"],
    ["library", "revisions", "test"],
    ["library", "consumers", "test"],
    ["library", "mcp", "tools", "test"],
    ["library", "mcp", "local", "test"],
    ["library", "mcp", "here", "test", "--clear"],
    ["library", "plugin", "update", "test", "--dry-run"],
    ["library", "connector", "login-status", "test", "--flow-id", "flow"],
    ["agent", "identity", "test"],
    ["settings", "targets"],
  ]) {
    expect((await runCli([...args, "--json"], env)).exitCode).toBe(3);
  }
});
