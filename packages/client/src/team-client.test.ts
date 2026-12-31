import { TeamCommand, TeamOrigin, TeamRoute, TeamSync, teamSyncPayload } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createTeamConnection, createTeamServiceClient, generateTeamDevice } from "./team-client.ts";

it("preserves a Host's expired policy during automatic route selection", async () => {
  const device = await generateTeamDevice();
  const send = vi.fn(async () => Response.json({ code: "team_policy_expired" }, { status: 503 }));
  const connection = createTeamConnection(
    {
      hostId: "host",
      dataEpoch: "epoch",
      name: "Studio",
      publicKey: "host-key",
      origin: "https://studio.test",
      routes: [{ kind: "tailscale", origin: "https://private.test" }],
      teamId: "team",
      teamName: "Team",
      enrollmentId: "registration",
      issuer: "https://teams.test",
      signer: device.publicKey,
      confirmed: true,
      revision: 1,
      applied: 1,
      level: "read",
    },
    "device",
    device,
    send,
  );
  await expect(connection.connect()).rejects.toMatchObject({ status: 503, code: "team_policy_expired" });
  expect(send).toHaveBeenCalledTimes(1);
  connection.close();
});

it("accepts only exact HTTPS and local loopback origins before using account credentials", async () => {
  const send = vi.fn(async () => Response.json({ account: "user", teams: [] }));
  for (const origin of [
    "http://host.test",
    "https://user@host.test",
    "https://host.test/path",
    "https://host.test?key=x",
    "https://host.test#key",
    "file:///",
    "http://localhost.example",
  ]) {
    expect(() => createTeamServiceClient(origin, "account-key", send)).toThrow();
  }
  expect(send).not.toHaveBeenCalled();
  for (const origin of ["https://host.test", "http://127.0.0.1:3000", "http://[::1]", "http://localhost"])
    expect(TeamOrigin.parse(origin)).toBe(origin);
  await createTeamServiceClient("https://teams.test", "account-key", send).list();
  expect(send).toHaveBeenCalledWith(
    "https://teams.test/v1/teams",
    expect.objectContaining({ credentials: "omit", redirect: "error", cache: "no-store" }),
  );
});
it("keeps team signing keys non-exportable and rejects caller-selected identity or execution settings", async () => {
  const device = await generateTeamDevice();
  expect(device.privateKey.extractable).toBe(false);
  await expect(crypto.subtle.exportKey("jwk", device.privateKey)).rejects.toBeDefined();
  const create = { type: "agent.create", workspaceId: "one", text: "test" };
  expect(TeamCommand.parse(create)).toEqual(create);
  for (const field of [
    "authorMemberId",
    "startedByMemberId",
    "deviceId",
    "permissionMode",
    "executor",
    "model",
    "cwd",
    "ref",
    "attachments",
  ]) {
    expect(TeamCommand.safeParse({ ...create, [field]: "other" }).success).toBe(false);
  }
  expect(TeamCommand.safeParse({ type: "agent.stop", threadId: "one" }).success).toBe(false);
});

it("binds every confirmed address to the Host signature and excludes personal route material", () => {
  for (const route of [
    { kind: "relay", origin: "https://example.test" },
    { kind: "lan", origin: "http://192.168.1.1" },
    { kind: "tailscale", origin: "https://example.test", accessToken: "private" },
    { kind: "lan", origin: "https://example.test/path" },
  ])
    expect(TeamRoute.safeParse(route).success).toBe(false);
  const offer = TeamSync.parse({ type: "confirm", nonce: "nonce", time: 1, applied: 0, wait: false });
  const sign = (origin?: string) =>
    teamSyncPayload("https://teams.test", "one", "two", {
      ...offer,
      ...(origin && { connection: { origin: "https://studio.test", routes: [{ kind: "lan", origin }] } }),
    });
  expect(sign("https://first.test")).not.toEqual(sign("https://second.test"));
  expect(new TextDecoder().decode(sign())).toBe(
    '["ramulus-team-host-v1","https://teams.test","one","two","confirm","nonce",1,0,false]',
  );
});

it("uses one fresh credential per request and stops before sending if it is unavailable", async () => {
  const keys = ["first", "second"];
  const credential = vi.fn(async () => {
    const value = keys.shift();
    if (!value) throw new Error("signed out");
    return value;
  });
  const sent: string[] = [];
  const client = createTeamServiceClient("https://team.example", credential, async (_url, options) => {
    sent.push(new Headers(options?.headers).get("authorization") ?? "");
    return Response.json({ account: "alex", teams: [] });
  });
  await client.list();
  await client.list();
  await expect(client.list()).rejects.toThrow("signed out");
  expect(sent).toEqual(["Bearer first", "Bearer second"]);
  expect(credential).toHaveBeenCalledTimes(3);
});
