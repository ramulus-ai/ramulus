// Web Locks serialize callbacks, but independent renderers can still see
// different localStorage snapshots when the next callback starts. Publish a
// marker *after* writing all three keys. The next lock holder reads that same
// marker through IndexedDB, whose transaction completed before lock release.
// No draft text or attachments are copied into the handoff store.
type DraftHandoff = { token: string; at: number };
const HANDOFF_STORE = "latest";
const HANDOFF_TIMEOUT_MS = 2000;

function openHandoffs(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("ramulus-draft-handoffs", 1);
    // An open request cannot be aborted. Don't hold up a draft indefinitely
    // if another page is blocking the database or the backend is unavailable.
    const timer = setTimeout(() => {
      request.onsuccess = () => request.result.close();
      reject(new Error("Draft handoff database unavailable"));
    }, HANDOFF_TIMEOUT_MS);
    request.onupgradeneeded = () => request.result.createObjectStore(HANDOFF_STORE);
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve(request.result);
    };
  });
}

function handoffRecord(db: IDBDatabase, key: string, write?: DraftHandoff): Promise<DraftHandoff | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HANDOFF_STORE, write ? "readwrite" : "readonly");
    const store = tx.objectStore(HANDOFF_STORE);
    const request = write ? store.put(write, key) : store.get(key);
    tx.oncomplete = () => resolve(write ?? request.result);
    tx.onabort = () => reject(tx.error);
  });
}

function awaitStorageMarker(storage: Storage, key: string, marker: DraftHandoff): Promise<boolean> {
  if (storage.getItem(key) === marker.token) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("storage", check);
      resolve(ready);
    };
    const check = () => {
      try {
        if (storage.getItem(key) === marker.token) finish(true);
      } catch {
        finish(false);
      }
    };
    const timer = setTimeout(() => finish(false), HANDOFF_TIMEOUT_MS);
    window.addEventListener("storage", check);
    check();
  });
}

export async function saveSharedDraft(
  storage: Storage | null,
  key: string,
  save: (coordinated?: boolean) => boolean,
): Promise<void> {
  if (!storage) return;
  let attempted = false;
  let db: IDBDatabase | undefined;
  try {
    if (typeof indexedDB === "undefined") {
      attempted = true;
      save();
      return;
    }
    db = await openHandoffs();
    const marker = await handoffRecord(db, key);
    // Ignore stale receipts left by a previous browser session or a cleared
    // site. A lagging renderer keeps its edit pending instead of publishing
    // a stale snapshot when it can't confirm a recent handoff.
    if (marker && Date.now() - marker.at < HANDOFF_TIMEOUT_MS && !(await awaitStorageMarker(storage, key, marker)))
      return;
    attempted = true;
    if (!save(true)) return;
    const token = crypto.randomUUID();
    storage.setItem(key, token);
    await handoffRecord(db, key, { token, at: Date.now() });
  } catch {
    // Retain the Web Lock and normal readback checks in private browsing or
    // on storage failure. Never replay a completed save on a marker failure.
    if (!attempted) save();
  } finally {
    db?.close();
  }
}
