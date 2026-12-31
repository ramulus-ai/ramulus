import { generateTeamDevice, type TeamDeviceKey } from "@ramulus/client";
import { type TeamDirectory, TeamHostEntry, TeamKey } from "@ramulus/core";

export type LocalTeam = {
  id: string;
  name: string;
  issuer: string;
  memberId: string;
  memberName: string;
  deviceId: string;
  key: TeamDeviceKey;
  hosts: TeamHostEntry[];
};
export function deviceScope(issuer: string, directory: TeamDirectory) {
  return JSON.stringify([issuer, directory.teamId, directory.me.memberId]);
}
// Store non-exportable CryptoKeys by structured clone. Never persist the account key or Host session.
async function store<T>(write: boolean, operation: (devices: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("ramulus.teams.v1", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("devices", { keyPath: "id" });
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("devices", write ? "readwrite" : "readonly");
      const result = operation(tx.objectStore("devices"));
      tx.oncomplete = () => {
        if (write) {
          try {
            localStorage.setItem("ramulus.teams.changed", crypto.randomUUID());
          } catch {
            /* Cross-window notifications are optional. */
          }
        }
        resolve(result.result);
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
export async function savedTeams(): Promise<LocalTeam[]> {
  const entries: LocalTeam[] = await store(false, (s) => s.getAll());
  return entries.filter(
    (item) =>
      !!item.deviceId &&
      item.key.privateKey instanceof CryptoKey &&
      !item.key.privateKey.extractable &&
      TeamKey.safeParse(item.key.publicKey).success &&
      TeamHostEntry.array().safeParse(item.hosts).success,
  );
}
async function findDevice(id: string): Promise<LocalTeam | undefined> {
  return store(false, (s) => s.get(id));
}
export async function syncDevice(issuer: string, team: TeamDirectory) {
  const entry = await findDevice(deviceScope(issuer, team));
  if (!entry) return false;
  await saveDirectory(issuer, team, entry.key);
  return true;
}
export async function localDevice(
  issuer: string,
  team: TeamDirectory,
  register: (key: TeamDeviceKey) => Promise<TeamDirectory>,
) {
  const id = deviceScope(issuer, team);
  const existing = await findDevice(id);
  const key = existing?.key ?? (await generateTeamDevice());
  // Verify durable key storage before asking the directory to register a device.
  // A lost response can then be reconciled by refreshing the directory.
  if (!existing)
    await store(true, (s) =>
      s.add({
        id,
        issuer,
        name: team.name,
        memberId: team.me.memberId,
        memberName: team.me.name,
        key,
        deviceId: "",
        hosts: [],
      } satisfies LocalTeam),
    );
  if (team.devices.some((d) => d.memberId === team.me.memberId && d.publicKey.x === key.publicKey.x))
    return saveDirectory(issuer, team, key);
  const directory = await register(key);
  return saveDirectory(issuer, directory, key);
}
export async function saveDirectory(issuer: string, team: TeamDirectory, key: TeamDeviceKey) {
  const id = deviceScope(issuer, team);
  const device = team.devices.find((d) => d.memberId === team.me.memberId && d.publicKey.x === key.publicKey.x);
  if (!device) {
    await forgetDevice(id);
    return;
  }
  await store(true, (s) =>
    s.put({
      id,
      name: team.name,
      issuer,
      memberId: team.me.memberId,
      memberName: team.me.name,
      deviceId: device.deviceId,
      key,
      hosts: team.hosts.filter(
        (h) => h.confirmed && h.level !== "none" && h.issuer === issuer && h.teamId === team.teamId,
      ),
    } satisfies LocalTeam),
  );
}
export const forgetDevice = (id: string) => store(true, (s) => s.delete(id));
