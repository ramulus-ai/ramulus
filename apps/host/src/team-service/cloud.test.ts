import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createCloudClient } from "@ramulus/client";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { cloudTeamAuthentication } from "./cloud.ts";
import { teamService } from "./service.ts";

it("distinguishes invalid sessions and denied accounts from unavailable account verification", async () => {
  const send = vi.fn<typeof fetch>();
  const cloud = createCloudClient({ controlPlaneUrl: "https://accounts.test", fetch: send });
  const db = new Database(":memory:");
  const service = teamService(
    db,
    "https://teams.test",
    generateKeyPairSync("ed25519").privateKey,
    cloudTeamAuthentication(cloud),
  );
  const headers = { authorization: `Bearer ${randomUUID()}` };
  const list = async (status: number, code: string) => {
    const response = await service.app.request("/v1/teams", { headers });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code });
  };
  try {
    send.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await list(401, "team_denied");
    send.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await list(403, "team_account_denied");
    send.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await list(503, "team_unavailable");
    send.mockRejectedValueOnce(new DOMException("Timeout", "TimeoutError"));
    await list(503, "team_unavailable");
    send.mockResolvedValueOnce(Response.json({}));
    await list(503, "team_unavailable");
  } finally {
    service.close();
    db.close();
  }
});
