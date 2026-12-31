import { generateKeyPairSync } from "node:crypto";
import { TEAM_POLICY_SECONDS, TEAM_PROTOCOL, TeamKey, type TeamPolicyV1, type TeamRegistration } from "@ramulus/core";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
import { verifyTeamPolicy } from "./policy.ts";
import { digest, nonce, Proofs } from "./proofs.ts";

it("binds policy to the pinned issuer, exact enrollment and Host generation, and refuses rollback", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signer = TeamKey.parse(publicKey.export({ format: "jwk" }));
  const reg: TeamRegistration = {
    issuer: "https://teams.test",
    teamId: "team",
    teamName: "Team",
    hostId: "host",
    name: "Home",
    signer,
    publicKey: nonce(),
    dataEpoch: "epoch",
    enrollmentId: "enrollment",
    origin: "https://host.test",
  };
  const iat = Math.floor(Date.now() / 1000);
  const now = iat * 1000;
  const state: TeamPolicyV1 = {
    protocol: TEAM_PROTOCOL,
    iss: reg.issuer,
    aud: reg.hostId,
    teamId: reg.teamId,
    enrollmentId: reg.enrollmentId,
    dataEpoch: reg.dataEpoch,
    hostKeyId: digest(reg.publicKey),
    iat,
    exp: iat + TEAM_POLICY_SECONDS,
    revision: 8,
    status: "active",
    members: [{ memberId: "me", name: "Member", level: "read", accessId: "grant", devices: [] }],
  };
  const sign = (changes: Partial<TeamPolicyV1> = {}, key = privateKey) =>
    new SignJWT({ ...state, ...changes })
      .setProtectedHeader({ typ: "ramulus-team-policy+jwt", alg: "EdDSA", kid: signer.x })
      .sign(key);
  const token = await sign();
  expect(await verifyTeamPolicy(reg, token, null, 8, now)).toEqual(state);
  for (const difference of [
    { iss: "https://other.test" },
    { aud: "another" },
    { teamId: "other" },
    { dataEpoch: "other" },
    { hostKeyId: "other" },
    { enrollmentId: "other" },
    { iat: iat + 4 },
    { exp: state.exp + 1 },
    { revision: 7 },
    { members: [] },
    { members: state.members.concat(state.members), revision: 9 },
  ]) {
    await expect(verifyTeamPolicy(reg, await sign(difference), state, 8, now)).rejects.toBeDefined();
  }
  await expect(verifyTeamPolicy(reg, token, null, 9, now)).rejects.toBeDefined();
  await expect(
    verifyTeamPolicy(reg, await sign({ revision: 9 }), { ...state, status: "revoked", members: [] }, 8, now),
  ).rejects.toBeDefined();
  await expect(verifyTeamPolicy(reg, token, null, 8, state.exp * 1000)).rejects.toBeDefined();
  await expect(
    verifyTeamPolicy(reg, await sign({}, generateKeyPairSync("ed25519").privateKey), null, 8, now),
  ).rejects.toBeDefined();
  expect(
    (await verifyTeamPolicy(reg, await sign({ iat: iat + 30, exp: state.exp + 30 }), state, 8, now + 30000)).revision,
  ).toBe(8);
});

it("accepts a device proof only once for the exact endpoint, request bytes and session", async () => {
  const pair = generateKeyPairSync("ed25519");
  const key = TeamKey.parse(pair.publicKey.export({ format: "jwk" }));
  const proofs = new Proofs();
  const request = { token: nonce(), body: JSON.stringify({ type: "snapshot" }) };
  const htu = "https://host.test/api/team/request";
  const signed = await new SignJWT({ htm: "POST", htu, ath: digest(request.token), bodyHash: digest(request.body) })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk: key })
    .setJti(nonce())
    .setIssuedAt()
    .sign(pair.privateKey);
  await expect(proofs.check(key, signed, `${htu}/other`, request)).rejects.toMatchObject({ status: 401 });
  await expect(proofs.check(key, signed, htu, { ...request, token: nonce() })).rejects.toMatchObject({ status: 401 });
  await expect(proofs.check(key, signed, htu, { ...request, body: `${request.body} ` })).rejects.toMatchObject({
    status: 401,
  });
  await proofs.check(key, signed, htu, request);
  await expect(proofs.check(key, signed, htu, request)).rejects.toMatchObject({ status: 401 });
});
