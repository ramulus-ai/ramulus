import { expect, it } from "vitest";
import { portableMcpServer } from "./portable-mcp.ts";

it("accepts Python MCP modules with underscores and rejects empty components and long invalid suffixes", () => {
  const server = (name: string) => ({
    transport: "stdio" as const,
    command: "python3",
    args: ["-m", name],
    env: [],
  });
  for (const module of ["mcp", "mcp.server.tools", "mcp_demo_v1.io__v2", "mcp._helpers"]) {
    expect(portableMcpServer(server(module))).toEqual(server(module));
  }
  for (const module of ["mcp_", "mcp..server", "mcp_.tool", `mcp.${"a_".repeat(20_000)}-`]) {
    expect(portableMcpServer(server(module))).toBeNull();
  }
});
