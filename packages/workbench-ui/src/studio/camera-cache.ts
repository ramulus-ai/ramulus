import type { StudioCameraPart, StudioProject } from "@ramulus/core";

export interface CameraJournal {
  offsetMs: number;
  count: number;
  durationMs: number;
  sealed: boolean;
  pending: StudioCameraPart[];
}
export interface CameraCache {
  read(): Promise<CameraJournal | undefined>;
  data(seq: number): Promise<Blob | undefined>;
  write(journal: CameraJournal, put?: { seq: number; blob: Blob }, remove?: number[]): Promise<void>;
  clear(): Promise<void>;
}

const storeName = "fragments";

async function transaction<T>(action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("ramulus-studio-camera", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite", { durability: "strict" });
      tx.onabort = () => reject(tx.error ?? new Error("studio_camera_cache"));
      try {
        const result = action(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(result.result);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}

// The workspace includes the Host and authorization scope in a Host directory.
// The random, Host-issued upload ID also isolates different takes of one project.
export function cameraCache(workspace: string, id: string, session: string, upload: string): CameraCache {
  const scope = [workspace, id, session, upload];
  const key = (seq: number) => [...scope, seq];
  return {
    read: () => transaction<CameraJournal | undefined>((store) => store.get(key(-1))),
    data: (seq) => transaction<Blob | undefined>((store) => store.get(key(seq))),
    write: (journal, put, remove) =>
      transaction((store) => {
        if (put) store.add(put.blob, key(put.seq));
        for (const seq of remove ?? []) store.delete(key(seq));
        return store.put(journal, key(-1));
      }).then(() => {}),
    clear: () => transaction((store) => store.delete(IDBKeyRange.bound(key(-1), key(Number.MAX_SAFE_INTEGER)))),
  };
}

// The renderer can exit after the Host commits a terminal decision but
// before its reply clears IndexedDB. Read keys only, never other takes' data.
// Absence from the current project is not proof of cancellation.
export async function releaseConfirmedCameraCaches(project: StudioProject) {
  if (!globalThis.indexedDB) return;
  const completed = new Set<string>();
  for (const { cameraReceipt } of project.takes) {
    if (cameraReceipt && cameraReceipt.version <= project.version) completed.add(cameraReceipt.uploadId);
  }
  if (project.abandonedCamera && project.abandonedCamera.version <= project.version)
    completed.add(project.abandonedCamera.uploadId);
  if (project.cameraUpload) completed.delete(project.cameraUpload.uploadId);
  if (!completed.size) return;
  const scope = [project.workspaceId, project.id];
  const range = IDBKeyRange.bound(scope, [...scope, []]);
  const keys = await transaction((store) => store.getAllKeys(range));
  for (const key of keys) {
    if (!Array.isArray(key) || key.length !== 5 || key[4] !== -1) continue;
    const session = key[2],
      upload = key[3];
    if (typeof session === "string" && typeof upload === "string" && completed.has(upload))
      await cameraCache(project.workspaceId, project.id, session, upload).clear();
  }
}

export async function cameraCacheReady(required: number) {
  if (!globalThis.indexedDB || !globalThis.crypto?.subtle) return false;
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota && estimate.quota - (estimate.usage ?? 0) < required) return false;
    const key = ["probe", crypto.randomUUID()];
    await transaction((store) => {
      store.add(new Blob(["test"]), key);
      return store.delete(key);
    });
    return true;
  } catch {
    return false;
  }
}
