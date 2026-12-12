import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { type HostIdentity, type HostProof, hostProofPayload } from "@ramulus/core";
import type { Db } from "../storage/db.ts";

type IdentityRecord = { id: string; data_epoch: string; private_key: string };

export function createHostIdentity(db: Db, instanceId: string = randomUUID()) {
  const record = db
    .transaction((): IdentityRecord => {
      const stored = db.prepare("SELECT id, data_epoch, private_key FROM host_identity WHERE slot = 1").get() as
        | IdentityRecord
        | undefined;
      if (stored) return stored;
      const key = generateKeyPairSync("ed25519").privateKey;
      const created = {
        id: randomUUID(),
        data_epoch: randomUUID(),
        private_key: key.export({ type: "pkcs8", format: "der" }).toString("base64url"),
      };
      db.prepare("INSERT INTO host_identity VALUES (1, ?, ?, ?)").run(
        created.id,
        created.data_epoch,
        created.private_key,
      );
      return created;
    })
    .immediate();
  const privateKey = createPrivateKey({
    key: Buffer.from(record.private_key, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const identity: HostIdentity = {
    hostId: record.id,
    dataEpoch: record.data_epoch,
    instanceId,
    publicKey: createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64url"),
  };
  return {
    identity,
    prove(nonce: string): HostProof {
      return {
        ...identity,
        nonce,
        signature: sign(null, hostProofPayload(identity, nonce), privateKey).toString("base64url"),
      };
    },
    signRaw(payload: Uint8Array): string {
      return sign(null, payload, privateKey).toString("base64url");
    },
  };
}
