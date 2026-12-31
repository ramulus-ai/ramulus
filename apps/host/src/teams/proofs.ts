import { createHash, randomBytes } from "node:crypto";
import { TeamKey } from "@ramulus/core";
import { importJWK, jwtVerify } from "jose";
export const nonce = () => randomBytes(32).toString("base64url");
export const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
export class TeamFault extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503;
  constructor(status: TeamFault["status"], code = "team_denied") {
    super(code);
    this.status = status;
  }
}
export function requireTeam(value: unknown, status: TeamFault["status"] = 403, code?: string): asserts value {
  if (!value) throw new TeamFault(status, code);
}
export class Proofs {
  private readonly used = new Map<string, number>();
  consume(id: string, until: number) {
    const now = Date.now();
    for (const [key, end] of this.used) if (end <= now) this.used.delete(key);
    requireTeam(!this.used.has(id), 401);
    requireTeam(this.used.size < 20000, 429);
    this.used.set(id, until);
  }
  async check(
    key: TeamKey,
    proof: string | undefined,
    htu: string,
    expected: { nonce?: string; token?: string; body: string },
  ) {
    requireTeam(proof && proof.length < 4096, 401);
    const publicKey = await importJWK(key, "EdDSA").catch(() => null);
    requireTeam(publicKey, 401);
    const result = await jwtVerify(proof, publicKey, {
      algorithms: ["EdDSA"],
      typ: "dpop+jwt",
      maxTokenAge: 60,
      clockTolerance: 3,
      requiredClaims: ["iat", "jti"],
    }).catch(() => null);
    requireTeam(result, 401);
    const { payload: p, protectedHeader: h } = result;
    const header = TeamKey.safeParse(h.jwk);
    requireTeam(
      header.success &&
        key.x === header.data.x &&
        p.htm === "POST" &&
        p.htu === htu &&
        p.nonce === expected.nonce &&
        p.ath === (expected.token ? digest(expected.token) : undefined) &&
        p.bodyHash === digest(expected.body) &&
        typeof p.jti === "string" &&
        p.jti.length >= 16,
      401,
    );
    this.consume(`${key.x}.${p.jti}`, Date.now() + 70000);
  }
}
