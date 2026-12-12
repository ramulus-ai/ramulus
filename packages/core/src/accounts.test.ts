import { describe, expect, it } from "vitest";
import {
  AgentProfileCreateInput,
  AgentSoftwareRequest,
  AuthSessionStartRequest,
  DeviceCapability,
  HostCredentialInput,
  ReadinessStatus,
  TurnInput,
} from "./index.ts";

describe("core agent auth, software, vault & profile contracts", () => {
  it("supports probing and partial readiness statuses", () => {
    expect(ReadinessStatus.parse("probing")).toBe("probing");
    expect(ReadinessStatus.parse("partial")).toBe("partial");
  });

  it("exposes the converged 5-item DeviceCapability enum", () => {
    expect(DeviceCapability.options).toEqual(["read", "operate", "computer", "admin", "dispatch"]);
    expect(DeviceCapability.parse("admin")).toBe("admin");
    expect(DeviceCapability.parse("dispatch")).toBe("dispatch");
  });

  it("rejects embedded credentials in HostCredentialInput baseUrl", () => {
    const bad = HostCredentialInput.safeParse({
      label: "Bad",
      kind: "custom_gateway",
      provider: "openai-compatible",
      secrets: { apiKey: "sk-test-1234567890" },
      baseUrl: "https://user:pass@example.com/v1",
    });
    expect(bad.success).toBe(false);

    const good = HostCredentialInput.safeParse({
      label: "Magpie",
      kind: "custom_gateway",
      provider: "openai-compatible",
      secrets: { apiKey: "sk-test-1234567890" },
      baseUrl: "http://127.0.0.1:3425/v1",
    });
    expect(good.success).toBe(true);
  });

  it("parses one-step software install and update actions without mandatory version", () => {
    const install = AgentSoftwareRequest.parse({ action: "install" });
    expect(install).toEqual({ action: "install" });
    const update = AgentSoftwareRequest.parse({ action: "update", whenIdle: true });
    expect(update).toEqual({ action: "update", whenIdle: true });
    const uninstall = AgentSoftwareRequest.parse({ action: "uninstall" });
    expect(uninstall).toEqual({ action: "uninstall" });
  });

  it("defaults managed profiles to cloneBaseConfig=true and validates external mode", () => {
    const managed = AgentProfileCreateInput.parse({ mode: "managed", executor: "claude", name: "Work" });
    expect(managed.mode === "managed" && managed.cloneBaseConfig).toBe(true);
    const ext = AgentProfileCreateInput.parse({
      mode: "external",
      executor: "codex",
      name: "Custom",
      directory: "/tmp/codex-custom",
    });
    expect(ext.mode).toBe("external");
  });

  it("parses AuthSessionStartRequest and multimodal TurnInput", () => {
    const req = AuthSessionStartRequest.parse({ executor: "codex", methodId: "codex.device_code" });
    expect(req.saveToVault).toBe(true);
    expect(req.profileId).toBeNull();
    const input = TurnInput.parse({
      text: "Inspect screenshot",
      mentions: [{ kind: "file", ref: "src/index.ts", label: "index.ts" }],
      attachments: [
        {
          id: "att_1",
          kind: "image",
          name: "screen.png",
          mime: "image/png",
          size: 1024,
          sha256: "a".repeat(64),
          filePath: "/tmp/screen.png",
        },
      ],
    });
    expect(input.attachments).toHaveLength(1);
  });
});
