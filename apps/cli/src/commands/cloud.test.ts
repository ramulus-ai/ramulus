import { describe, expect, it } from "vitest";
import { createCliRegistry, runCli } from "../cli.ts";

describe("ramulus cloud CLI command family", () => {
  it("registers cloud family subcommands (status, login, hosts, sync, logout) in the CLI registry", async () => {
    const registry = createCliRegistry();
    const res = await runCli(["cloud", "--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("status");
    expect(res.stdout).toContain("login");
    expect(res.stdout).toContain("hosts");
    expect(res.stdout).toContain("sync");
    expect(res.stdout).toContain("logout");
    expect(registry).toBeTruthy();
  });

  it("blocks ramulus cloud login and logout in Pinned Agent Mode (operator required)", async () => {
    const agentEnv = { ...process.env, RAMULUS_AGENT_TOKEN: "agt_fake_token_for_test" };
    const loginRes = await runCli(["cloud", "login", "--json"], agentEnv);
    expect(loginRes.exitCode).toBe(3);
    expect(loginRes.stdout).toContain("operator_required");

    const logoutRes = await runCli(["cloud", "logout", "--json"], agentEnv);
    expect(logoutRes.exitCode).toBe(3);
    expect(logoutRes.stdout).toContain("operator_required");
  });
});
