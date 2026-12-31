import { createPublicKey, randomBytes, verify } from "node:crypto";
import { get } from "node:https";
import { isIPv4 } from "node:net";
import {
  HostAccessRoutes,
  type HostIdentity,
  HostProof,
  hostProofPayload,
  isTailscaleIpv4Hostname,
} from "@ramulus/core";

/** Only probe the local node IP from Self. No DNS lookup, redirect, cookie or operator credential. */
function readProof(url: URL, selfIp: string, nonce: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = get(
      {
        hostname: selfIp,
        port: Number(url.port || 443),
        servername: url.hostname,
        headers: { host: url.host },
        rejectUnauthorized: true,
        path: `${HostAccessRoutes.proof}?nonce=${nonce}`,
        agent: false,
        signal: AbortSignal.timeout(2500),
      },
      (res) => {
        res.on("error", reject);
        if (res.statusCode !== 200) {
          res.destroy();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16_384) {
            res.destroy();
            resolve(null);
          } else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("error", reject);
  });
}

export async function verifyServeIdentity(
  origin: string,
  selfIp: string,
  identity: HostIdentity,
  read = readProof,
): Promise<boolean> {
  const url = URL.parse(origin);
  if (
    !url ||
    url.origin !== origin ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".ts.net") ||
    !isIPv4(selfIp) ||
    !isTailscaleIpv4Hostname(selfIp)
  )
    return false;
  try {
    const nonce = randomBytes(32).toString("base64url");
    const proof = HostProof.parse(await read(url, selfIp, nonce));
    if (
      proof.nonce !== nonce ||
      proof.hostId !== identity.hostId ||
      proof.instanceId !== identity.instanceId ||
      proof.dataEpoch !== identity.dataEpoch ||
      proof.publicKey !== identity.publicKey
    )
      return false;
    const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from(identity.publicKey, "base64url") });
    return verify(null, hostProofPayload(identity, nonce), key, Buffer.from(proof.signature, "base64url"));
  } catch {
    return false;
  }
}
