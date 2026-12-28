import type {
  CompanionDelegation,
  CompanionInstanceConfig,
  CompanionMatter,
  CompanionMemoryTopicFile,
  CompanionPublicMessage,
  CompanionStreamPhase,
  CompanionSummary,
  CompanionTurn,
  HostCompanionDefaults,
  HostEvent,
  RemoteHostBinding,
  Snapshot,
} from "@ramulus/core";
import {
  CompanionRoutes,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  HostAccessRoutes,
  hostProofPayload,
  RELAY_CHUNK_BYTES,
  RELAY_UPLOAD_BYTES,
  tailscaleRoutePayload,
  toCompanionSummary,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient, HostRequestError, SILENT_RECONNECT_GRACE_MS } from "./host-client.ts";
import { createHostDirectoryStore, relayDeliveryKey } from "./host-directory.ts";
import { type CompanionOutboxItem, cacheScopeKey, createClientCacheStorage } from "./local-cache.ts";
import { createHostStore } from "./store.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createFakeIndexedDb(abortMove?: () => boolean, beforeStage?: () => void) {
  const dbs = new Map<
    string,
    {
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, Record<string, unknown>>;
          indexes: Map<string, string>;
        }
      >;
    }
  >();

  const makeReq = <T>(run: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const makeDbObject = (dbState: {
    stores: Map<
      string,
      { keyPath: string; records: Map<string, Record<string, unknown>>; indexes: Map<string, string> }
    >;
  }) => ({
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    objectStoreNames: {
      contains: (name: string) => dbState.stores.has(name),
    },
    createObjectStore(name: string, opts: { keyPath: string }) {
      const st = {
        keyPath: opts.keyPath,
        records: new Map<string, Record<string, unknown>>(),
        indexes: new Map<string, string>(),
      };
      dbState.stores.set(name, st);
      return {
        createIndex(idxName: string, keyPath: string) {
          st.indexes.set(idxName, keyPath);
        },
      };
    },
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const abort = names.includes("drafts") && names.includes("outbox") && names.length === 3 && abortMove?.();
      const originals = abort
        ? names.map((name) => {
            const store = dbState.stores.get(name)!;
            return { store, records: new Map(store.records) };
          })
        : null;
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        error: null as DOMException | null,
        objectStore(name: string) {
          if (!names.includes(name)) throw new Error(`Store ${name} not in transaction`);
          const st = dbState.stores.get(name)!;
          const makeCursorReq = (
            list: [string, Record<string, unknown>][],
            keyField: string | null,
            keysOnly: boolean,
          ) => {
            const req = {
              result: null as unknown,
              error: null as DOMException | null,
              onsuccess: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
            };
            let idx = 0;
            const emit = () => {
              queueMicrotask(() => {
                if (idx >= list.length) {
                  req.result = null;
                  req.onsuccess?.(new Event("success"));
                  return;
                }
                const [primaryKey, value] = list[idx]!;
                req.result = {
                  primaryKey,
                  key: keyField ? value[keyField] : primaryKey,
                  ...(keysOnly ? {} : { value }),
                  delete: () => {
                    st.records.delete(primaryKey);
                  },
                  continue: () => {
                    idx++;
                    emit();
                  },
                };
                req.onsuccess?.(new Event("success"));
              });
            };
            emit();
            return req;
          };
          return {
            count: () => makeReq(() => st.records.size),
            get: (key: string) => makeReq(() => st.records.get(key)),
            put: (val: Record<string, unknown>) => {
              if (name === "summaries" && "proof" in val) beforeStage?.();
              return makeReq(() => {
                const k = String(val[st.keyPath]);
                st.records.set(k, val);
                return k;
              });
            },
            delete: (key: string) =>
              makeReq(() => {
                st.records.delete(key);
              }),
            clear: () =>
              makeReq(() => {
                st.records.clear();
              }),
            openCursor: () => makeCursorReq([...st.records.entries()], null, false),
            index(idxName: string) {
              const field = st.indexes.get(idxName)!;
              const sorted = (dir?: string) => {
                const arr = [...st.records.entries()];
                arr.sort((a, b) => {
                  const av = a[1][field] as number | string;
                  const bv = b[1][field] as number | string;
                  const cmp = av < bv ? -1 : av > bv ? 1 : 0;
                  return dir === "prev" ? -cmp : cmp;
                });
                return arr;
              };
              return {
                getAll: (query: unknown) =>
                  makeReq(() => [...st.records.values()].filter((value) => value[field] === query)),
                getAllKeys: (query: unknown) =>
                  makeReq(() => [...st.records.entries()].filter(([, v]) => v[field] === query).map(([k]) => k)),
                openCursor: (_range?: unknown, dir?: string) => makeCursorReq(sorted(dir), field, false),
                openKeyCursor: (_range?: unknown, dir?: string) => makeCursorReq(sorted(dir), field, true),
              };
            },
          };
        },
      };
      setTimeout(() => {
        if (!originals) return tx.oncomplete?.();
        for (const { store, records } of originals) store.records = records;
        tx.onabort?.();
      }, 5);
      return tx;
    },
    close() {},
  });

  const indexedDB = {
    open(name: string) {
      const req = {
        result: null as unknown,
        error: null as DOMException | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        let dbState = dbs.get(name);
        const created = !dbState;
        if (!dbState) {
          dbState = { stores: new Map() };
          dbs.set(name, dbState);
        }
        req.result = makeDbObject(dbState);
        if (created) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { indexedDB, dbs };
}

function makeCompanionConfig(
  hostId: string,
  companionId: string,
  opts?: { dataEpoch?: string; isPrimary?: boolean },
): CompanionInstanceConfig {
  return createDefaultCompanionInstanceConfig({
    companionId,
    hostId,
    dataEpoch: opts?.dataEpoch ?? "ep-1",
    workspacePath: `/tmp/${companionId}`,
    slug: companionId,
    isPrimary: opts?.isPrimary ?? true,
    now: 1_000,
  });
}

function makeCompanionSummary(
  hostId: string,
  companionId: string,
  opts?: { dataEpoch?: string; isPrimary?: boolean; name?: string },
): CompanionSummary {
  const cfg = makeCompanionConfig(hostId, companionId, opts);
  if (opts?.name) cfg.persona.name = opts.name;
  return toCompanionSummary(cfg);
}

function makeCompanionMessage(
  companionId: string,
  hostId: string,
  seq: number,
  opts?: Partial<CompanionPublicMessage>,
): CompanionPublicMessage {
  return {
    messageId: `pm-${companionId}-${seq}`,
    seq,
    companionId,
    hostId,
    turnId: `pt-${seq}`,
    role: seq % 2 === 1 ? "user" : "companion",
    intent: seq % 2 === 1 ? null : "answer",
    mood: null,
    text: `message ${seq}`,
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    urgency: "normal",
    choices: [],
    refs: [],
    artifacts: [],
    execSummary: null,
    clientCommandId: null,
    createdAt: 1_000 + seq,
    ...opts,
  };
}

function makeCompanionMatter(
  companionId: string,
  matterId: string,
  status: CompanionMatter["status"] = "active",
): CompanionMatter {
  return {
    matterId,
    companionId,
    slug: `slug-${matterId}`,
    title: `Matter ${matterId}`,
    status,
    coordinationId: null,
    linkedWorkerIds: [],
    linkedAgentRefs: [],
    linkedDelegationIds: [],
    fileRelPath: `matters/slug-${matterId}/MATTER.md`,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

function makeSnapshot(
  hostId: string,
  opts?: {
    dataEpoch?: string;
    companions?: CompanionSummary[];
    companionDefaults?: HostCompanionDefaults;
    seq?: number;
  },
): Snapshot {
  const dataEpoch = opts?.dataEpoch ?? "ep-1";
  const companions = opts?.companions ?? [makeCompanionSummary(hostId, `companion-${hostId}`, { dataEpoch })];
  return {
    seq: opts?.seq ?? 10,
    host: { id: hostId, dataEpoch, name: `Host ${hostId}`, kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
    companions,
    primaryCompanionId: companions[0]?.companionId ?? null,
    companionDefaults: opts?.companionDefaults ?? {
      ...createDefaultHostCompanionDefaults(hostId, 1_000),
      allowCrossHostDelegation: true,
    },
  };
}

function b64u(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeOutboxItem(
  commandId: string,
  companionId: string,
  status: CompanionOutboxItem["status"],
  text = "hello",
): CompanionOutboxItem {
  return {
    commandId,
    companionId,
    commandType: "companion.send",
    payload: { companionId, text, mode: "queue" },
    status,
    createdAt: 1_000,
    updatedAt: 1_000,
    attemptCount: status === "queued_offline" ? 0 : 1,
    errorCode: null,
    errorMessage: null,
    receipt: null,
    reconciledAt: null,
    canExplicitRetry: false,
  };
}

describe("Gate 2 Regression: ramulus-companion-v1 IDB isolation across (hostId, dataEpoch, grantId)", () => {
  it("isolates summaries, messages, matters, hot memory, drafts, and outbox across dataEpoch and grantId changes, and sweeps/purges completely", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const scopeEpoch1Grant1 = { hostId: "h-iso", dataEpoch: "ep-1", grantId: "g-1" };
    const scopeEpoch2Grant1 = { hostId: "h-iso", dataEpoch: "ep-2", grantId: "g-1" };
    const scopeEpoch1Grant2 = { hostId: "h-iso", dataEpoch: "ep-1", grantId: "g-2" };
    const scopeEpoch1Local = { hostId: "h-iso", dataEpoch: "ep-1", grantId: null };

    const cache = createClientCacheStorage();
    const memFile = (relPath: string, summary: string): CompanionMemoryTopicFile => ({
      relPath,
      tier: "hot",
      topic: "core",
      title: "Memory",
      summary,
      sizeBytes: summary.length,
      updated: "2026-12-03",
      pinned: true,
      expires: null,
      accessCount: 1,
      lastAccessedAt: 100,
      secretWarning: null,
    });

    // Populate all 6 stores for scopeEpoch1Grant1
    await cache.putCompanionSummaries!(scopeEpoch1Grant1, {
      companions: [makeCompanionSummary("h-iso", "companion-1", { dataEpoch: "ep-1", name: "Epoch1 Grant1" })],
      primaryCompanionId: "companion-1",
      companionDefaults: null,
    });
    await cache.putCompanionMessages!(scopeEpoch1Grant1, {
      companionId: "companion-1",
      messages: [makeCompanionMessage("companion-1", "h-iso", 1, { text: "secret-ep1-g1" })],
      hasMore: false,
      oldestSeq: 1,
      newestSeq: 1,
    });
    await cache.putCompanionMatters!(scopeEpoch1Grant1, "companion-1", [
      makeCompanionMatter("companion-1", "mat-ep1-g1"),
    ]);
    await cache.putCompanionHotMemory!(scopeEpoch1Grant1, {
      companionId: "companion-1",
      markdown: "- secret-ep1-g1\n",
      overview: {
        companionId: "companion-1",
        hotPath: "MEMORY.md",
        hotBytes: 16,
        hotLimitBytes: 4096,
        hotContent: "- secret-ep1-g1\n",
        hotSecretWarning: null,
        memoryRevision: "sha256:ep1",
        files: [memFile("MEMORY.md", "secret-ep1-g1")],
        recentRuns: [],
        pendingConflicts: [],
      },
      updatedAt: 100,
    });
    await cache.putCompanionDraft!(scopeEpoch1Grant1, {
      companionId: "companion-1",
      text: "draft-ep1-g1",
      matterId: null,
      mode: "queue",
      updatedAt: 100,
    });
    await cache.putCompanionOutboxItem!(
      scopeEpoch1Grant1,
      makeOutboxItem("cmd-ep1-g1", "companion-1", "queued_offline", "outbox-ep1-g1"),
    );

    // Populate distinct data for scopeEpoch2Grant1 and scopeEpoch1Grant2
    await cache.putCompanionMessages!(scopeEpoch2Grant1, {
      companionId: "companion-1",
      messages: [makeCompanionMessage("companion-1", "h-iso", 1, { text: "secret-ep2-g1" })],
      hasMore: false,
      oldestSeq: 1,
      newestSeq: 1,
    });
    await cache.putCompanionDraft!(scopeEpoch2Grant1, {
      companionId: "companion-1",
      text: "draft-ep2-g1",
      matterId: null,
      mode: "queue",
      updatedAt: 200,
    });
    await cache.putCompanionOutboxItem!(
      scopeEpoch1Grant2,
      makeOutboxItem("cmd-ep1-g2", "companion-1", "unconfirmed", "outbox-ep1-g2"),
    );

    // Memory-tier peeks MUST NOT leak across dataEpoch or grantId
    expect(cache.peekCompanionMessages!(scopeEpoch2Grant1, "companion-1")?.messages[0]?.text).toBe("secret-ep2-g1");
    expect(cache.peekCompanionMessages!(scopeEpoch1Grant2, "companion-1")).toBeNull();
    expect(cache.peekCompanionMessages!(scopeEpoch1Local, "companion-1")).toBeNull();
    expect(cache.peekCompanionDraft!(scopeEpoch1Grant2, "companion-1")).toBeNull();
    expect(cache.peekCompanionDraft!(scopeEpoch1Local, "companion-1")).toBeNull();
    expect(cache.peekCompanionOutbox!(scopeEpoch2Grant1, "companion-1")).toEqual([]);
    expect(cache.peekCompanionOutbox!(scopeEpoch1Grant2, "companion-1").map((i) => i.commandId)).toEqual([
      "cmd-ep1-g2",
    ]);

    // Cold IDB reload MUST NOT leak across dataEpoch or grantId
    const cold = createClientCacheStorage();
    expect((await cold.getCompanionMessages!(scopeEpoch1Grant1, "companion-1"))?.messages[0]?.text).toBe(
      "secret-ep1-g1",
    );
    expect((await cold.getCompanionMessages!(scopeEpoch2Grant1, "companion-1"))?.messages[0]?.text).toBe(
      "secret-ep2-g1",
    );
    expect(await cold.getCompanionMessages!(scopeEpoch1Grant2, "companion-1")).toBeNull();
    expect(await cold.getCompanionMessages!(scopeEpoch1Local, "companion-1")).toBeNull();
    expect(await cold.getCompanionSummaries!(scopeEpoch1Grant2)).toBeNull();
    expect(await cold.getCompanionMatters!(scopeEpoch2Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionHotMemory!(scopeEpoch2Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionDraft!(scopeEpoch1Grant2, "companion-1")).toBeNull();
    expect(await cold.getCompanionOutbox!(scopeEpoch2Grant1, "companion-1")).toEqual([]);
    expect((await cold.getCompanionOutbox!(scopeEpoch1Grant2, "companion-1")).map((i) => i.commandId)).toEqual([
      "cmd-ep1-g2",
    ]);

    // purgeScope removes ALL 6 stores for scopeEpoch1Grant1 while keeping scopeEpoch2Grant1 & scopeEpoch1Grant2
    const purgedKeys: string[] = [];
    const offPurge = cold.onScopePurged((k) => purgedKeys.push(k));
    await cold.purgeScope(scopeEpoch1Grant1);
    expect(purgedKeys).toContain(cacheScopeKey(scopeEpoch1Grant1));

    expect(await cold.getCompanionSummaries!(scopeEpoch1Grant1)).toBeNull();
    expect(await cold.getCompanionMessages!(scopeEpoch1Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionMatters!(scopeEpoch1Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionHotMemory!(scopeEpoch1Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionDraft!(scopeEpoch1Grant1, "companion-1")).toBeNull();
    expect(await cold.getCompanionOutbox!(scopeEpoch1Grant1, "companion-1")).toEqual([]);

    // Verify zero residual records in raw fake IDB for purged scope
    const companionDb = fake.dbs.get("ramulus-companion-v1")!;
    for (const st of companionDb.stores.values()) {
      for (const rec of st.records.values()) {
        expect(rec.scope).not.toBe(cacheScopeKey(scopeEpoch1Grant1));
      }
    }
    // Other scopes remain intact
    expect((await cold.getCompanionMessages!(scopeEpoch2Grant1, "companion-1"))?.messages[0]?.text).toBe(
      "secret-ep2-g1",
    );
    expect((await cold.getCompanionOutbox!(scopeEpoch1Grant2, "companion-1")).map((i) => i.commandId)).toEqual([
      "cmd-ep1-g2",
    ]);

    // sweepStaleScopes keeps ONLY scopeEpoch2Grant1, evicts scopeEpoch1Grant2 across IDB & memory
    await cold.sweepStaleScopes(new Set([cacheScopeKey(scopeEpoch2Grant1)]));
    expect(await cold.getCompanionOutbox!(scopeEpoch1Grant2, "companion-1")).toEqual([]);
    expect((await cold.getCompanionMessages!(scopeEpoch2Grant1, "companion-1"))?.messages[0]?.text).toBe(
      "secret-ep2-g1",
    );
    for (const st of companionDb.stores.values()) {
      for (const rec of st.records.values()) {
        expect(rec.scope).toBe(cacheScopeKey(scopeEpoch2Grant1));
      }
    }

    offPurge();
    cache.close();
    cold.close();
  });

  it("purges prior dataEpoch companion cache & resets store state when Host rotates dataEpoch", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    let currentEpoch = "ep-1";
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock: typeof globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json(
          makeSnapshot("h-rot", {
            dataEpoch: currentEpoch,
            companions: [
              makeCompanionSummary("h-rot", "companion-1", {
                dataEpoch: currentEpoch,
                name: `Companion ${currentEpoch}`,
              }),
            ],
          }),
        );
      }
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/api/companions/companion-1/messages") {
        return Response.json({
          messages: [makeCompanionMessage("companion-1", "h-rot", 1, { text: `msg-${currentEpoch}` })],
          hasMore: false,
          hasNewer: false,
          oldestSeq: 1,
          newestSeq: 1,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cache = createClientCacheStorage();
    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }), {
      cache,
    });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    await store.loadCompanionMessages!("companion-1");
    await store.saveCompanionDraft!("companion-1", { text: "old-epoch-draft", matterId: null, mode: "queue" });
    store.setCompanionScrollAnchor!("companion-1", 1);

    expect(store.getCompanionConversation!("companion-1")?.messages[0]?.text).toBe("msg-ep-1");
    expect(
      await cache.getCompanionDraft!({ hostId: "h-rot", dataEpoch: "ep-1", grantId: null }, "companion-1"),
    ).not.toBeNull();

    // Rotate dataEpoch on server and force 410 resync
    currentEpoch = "ep-2";
    sseCtrl.error(new HostRequestError(410, "cursor_expired", "Epoch rotated"));
    await vi.waitFor(() => expect(store.getState().host?.dataEpoch).toBe("ep-2"));
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

    // Old epoch drafts/messages/conversations MUST NOT leak into ep-2 state or IDB
    expect(store.getState().companionDrafts?.["companion-1"]).toBeUndefined();
    expect(store.getCompanionConversation!("companion-1")).toBeUndefined();
    expect(
      await cache.getCompanionDraft!({ hostId: "h-rot", dataEpoch: "ep-1", grantId: null }, "companion-1"),
    ).toBeNull();
    expect(
      await cache.getCompanionMessages!({ hostId: "h-rot", dataEpoch: "ep-1", grantId: null }, "companion-1"),
    ).toBeNull();

    // Also verify scroll anchor from ep-1 did NOT leak into ep-2 (bug check!)
    expect(store.getCompanionScrollAnchor!("companion-1")).toBeNull();

    store.dispose!();
  });
});

describe("Paired Companion mail", () => {
  it("keeps the original send after signed Tailscale approval", () => signedApproval("live"));
  it("resumes an interrupted approval only for the authenticated binding", () => signedApproval("restart"));
  it("retires an interrupted approval after revocation even if the saved binding reopens", () =>
    signedApproval("revoked"));
  it("retries an aborted mail transaction on the next read", () => signedApproval("retry"));
  it("retains the source through an aborted transaction and restart", () => signedApproval("abort"));
  it("keeps the prior binding when recording approval fails", () => signedApproval("stage"));

  async function signedApproval(scenario: "live" | "restart" | "revoked" | "retry" | "abort" | "stage") {
    const interrupted = scenario === "restart" || scenario === "revoked";
    let failStage = scenario === "stage";
    let stageFailures = 0;
    let abort = scenario === "retry" || scenario === "abort";
    let attempts = 0;
    const fake = createFakeIndexedDb(
      () => {
        attempts++;
        return abort;
      },
      () => {
        if (failStage) {
          stageFailures++;
          throw new DOMException("Full", "QuotaExceededError");
        }
      },
    );
    vi.stubGlobal("indexedDB", fake.indexedDB);
    vi.stubGlobal("BroadcastChannel", undefined);
    const hostId = "mail-host";
    const companionId = "companion-mail";
    const dataEpoch = "ep-1";
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
    const sign = async (payload: Uint8Array<ArrayBuffer>) =>
      b64u(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, payload)));
    const identity = { hostId, dataEpoch, publicKey, instanceId: "mail-instance" };
    const binding: RemoteHostBinding = {
      hostId,
      dataEpoch,
      publicKey,
      name: "Mail",
      token: "B".repeat(43),
      mode: "relay",
      routes: [
        {
          kind: "relay",
          origin: "wss://relay.example.invalid",
          hostPublicKey: "K".repeat(43),
          accessToken: "T".repeat(43),
        },
      ],
      grant: {
        id: "mail-grant",
        name: "Device",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: publicKey,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["read", "operate"],
        paths: ["relay"],
      },
    };
    const origin = "https://mail.example.ts.net:8444";
    let approved = false;
    const snap = makeSnapshot(hostId, { companions: [makeCompanionSummary(hostId, companionId)] });
    const posts: unknown[] = [];
    const receipts: string[] = [];
    const fetchRoute: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        const nonce = url.searchParams.get("nonce")!;
        const signature = await sign(hostProofPayload(identity, nonce));
        const proof = await sign(
          tailscaleRoutePayload(identity, nonce, approved ? binding.grant.id : "wrong-grant", origin),
        );
        return Response.json({
          ...identity,
          nonce,
          signature,
          sessionOk: true,
          ...(url.searchParams.get("routes") === "1" && { tailscale: { origin, signature: proof } }),
        });
      }
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events")
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      if (url.pathname === "/api/commands") {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("{", { headers: { "content-type": "application/json" } });
      }
      if (url.pathname.startsWith("/api/receipts/")) {
        const commandId = url.pathname.split("/").at(-1)!;
        receipts.push(commandId);
        if (!approved)
          return Response.json({ error: { code: "receipt_not_found", message: "Missing" } }, { status: 404 });
        return Response.json({ commandId, status: "accepted", result: null, error: null, at: 1000 });
      }
      return Response.json({ ok: true });
    };
    let saved: RemoteHostBinding | undefined;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = (initial: RemoteHostBinding, generation = "approved") =>
      createHostDirectoryStore(createHostClient({ baseUrl: "https://unused.invalid" }), () => fetchRoute, {
        remoteOnly: true,
        initialHosts: [{ binding: initial, enabled: true }],
        // The web shell allocates its generation during the binding write.
        treeGeneration: (row) =>
          row.grant.paths.includes("tailscale") ? (saved || !interrupted ? generation : undefined) : "prior",
        saveBinding: async (_, row) => {
          if (!row?.binding.grant.paths.includes("tailscale")) return;
          saved = structuredClone(row.binding);
          if (interrupted) await paused;
        },
      });
    let store = open(binding);
    const cold = createClientCacheStorage();
    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().hostSources?.[0]?.connection).toBe("live"));
      const id = store.getState().companions[0]!.companionId;
      const before = store.scopeForResource!(id)!;
      expect(before.generation).toBe("prior");
      const draft = { text: "keep writing", matterId: null, mode: "steer" as const };
      await store.saveCompanionDraft!(id, draft);
      const commandId = "mail-lost-reply";
      const sent = await store.sendCompanionOutbox!(id, { text: "once", mode: "queue" }, commandId);
      expect(sent.status).toBe("unconfirmed");
      // Confirm that a missing receipt would permit manual retry, then let
      // the Host record the late success before the user retries.
      expect((await store.reconcileCompanionOutbox!(id, commandId))[0]?.canExplicitRetry).toBe(true);
      approved = true;
      await store.directory.recheck(hostId);
      if (scenario === "stage") {
        await vi.waitFor(() => expect(stageFailures).toBeGreaterThan(0));
        expect(saved).toBeUndefined();
        expect(store.scopeForResource!(id)?.generation).toBe("prior");
        expect(await store.cache!.getCompanionDraft!(before, companionId)).toMatchObject(draft);
        failStage = false;
        await store.directory.recheck(hostId);
      }
      await vi.waitFor(() => expect(saved).toBeDefined());
      const destination = { ...before, generation: "approved" };
      const journal = fake.dbs.get("ramulus-companion-v1")!.stores.get("summaries")!.records;
      const intent = () => [...journal.values()].find((row) => row.from === cacheScopeKey(before));
      if (scenario === "abort" || scenario === "retry") {
        await vi.waitFor(() => {
          expect(attempts).toBeGreaterThan(0);
          expect(intent()).toBeDefined();
        });
        const original = createClientCacheStorage();
        try {
          expect(await original.getCompanionDraft!(before, companionId)).toMatchObject(draft);
          expect(await original.getCompanionOutboxItem!(before, commandId)).toMatchObject({ commandId });
        } finally {
          original.close();
        }
        abort = false;
      }
      if (interrupted || scenario === "abort") {
        store.dispose?.();
        release();
        expect(intent()).toBeDefined();
        expect(JSON.stringify(intent())).not.toContain(binding.token);
        if (scenario === "revoked") {
          const revoked = open({ ...saved!, grant: { ...saved!.grant, revokedAt: Date.now() } });
          try {
            await vi.waitFor(() => expect(intent()).toBeUndefined());
            expect(await revoked.cache!.getCompanionDraft!(destination, companionId)).toBeNull();
            expect(await revoked.cache!.getCompanionOutboxItem!(destination, commandId)).toBeNull();
          } finally {
            revoked.dispose?.();
          }
          store = open(saved!);
          expect(await store.cache!.getCompanionDraft!(destination, companionId)).toBeNull();
          expect(await store.cache!.getCompanionOutboxItem!(destination, commandId)).toBeNull();
          expect(attempts).toBe(0);
          expect(posts).toHaveLength(1);
          return;
        }
        if (scenario === "abort") {
          const replaced = open(saved!, "unrelated");
          const other = { ...before, generation: "unrelated" };
          try {
            expect(await replaced.cache!.getCompanionDraft!(other, companionId)).toBeNull();
            expect(await replaced.cache!.getCompanionOutboxItem!(other, commandId)).toBeNull();
          } finally {
            replaced.dispose?.();
          }
        }
        if (scenario === "restart") {
          expect(attempts).toBe(0);
          const marker = intent()!;
          const proof = marker.proof;
          marker.proof = "forged";
          const untrusted = open(saved!);
          try {
            expect(await untrusted.cache!.getCompanionDraft!(destination, companionId)).toBeNull();
            expect(await untrusted.cache!.getCompanionOutboxItem!(destination, commandId)).toBeNull();
          } finally {
            untrusted.dispose?.();
            marker.proof = proof;
          }
          for (const other of [
            { ...saved!, token: "C".repeat(43) },
            { ...saved!, grant: { ...saved!.grant, capabilities: ["read" as const] } },
          ]) {
            const isolated = open(other);
            try {
              expect(await isolated.cache!.getCompanionDraft!(destination, companionId)).toBeNull();
              expect(await isolated.cache!.getCompanionOutboxItem!(destination, commandId)).toBeNull();
            } finally {
              isolated.dispose?.();
            }
            expect(intent()?.proof).toBe(proof);
          }
          expect(attempts).toBe(0);
        }
        store = open(saved!);
        store.start();
        await vi.waitFor(() => expect(store.getState().hostSources?.[0]?.connection).toBe("live"));
      }
      await vi.waitFor(() => expect(store.scopeForResource!(id)?.generation).toBe("approved"));
      await store.cache!.getCompanionOutbox!(destination);
      expect(intent()).toBeUndefined();
      if (scenario === "retry" || scenario === "abort") expect(attempts).toBeGreaterThan(1);
      const after = store.scopeForResource!(id)!;
      expect(await store.cache!.getCompanionDraft!(after, companionId)).toMatchObject(draft);
      await vi.waitFor(async () => expect(await cold.getCompanionDraft!(after, companionId)).toMatchObject(draft));
      expect(await cold.getCompanionOutboxItem!(after, commandId)).toMatchObject({
        commandId,
        status: "unconfirmed",
        payload: { companionId, text: "once", mode: "queue" },
      });
      expect(await cold.getCompanionDraft!(before, companionId)).toBeNull();
      expect(await cold.getCompanionOutboxItem!(before, commandId)).toBeNull();
      expect((await store.retryCompanionOutboxItem!(id, commandId)).status).toBe("accepted");
      expect(receipts).toEqual([commandId, commandId]);
      expect(posts).toEqual([{ type: "companion.send", commandId, companionId, text: "once", mode: "queue" }]);
      expect(await store.cache!.getCompanionOutboxItem!(after, commandId)).toBeNull();
    } finally {
      release();
      store.dispose?.();
      cold.close();
    }
  }

  const scope = { hostId: "mail", dataEpoch: "ep-1", grantId: "device" };
  const prior = { ...scope, generation: "before" };
  const after = { ...scope, generation: "after" };
  const id = "companion-mail";
  function pairedStore(initialScope: typeof after) {
    const client = createHostClient({ baseUrl: "https://mail.invalid" });
    client.snapshot = async () => makeSnapshot(scope.hostId);
    client.observe = async function* (_since, signal, open) {
      open?.();
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    };
    return createHostStore(client, { grantId: scope.grantId, initialScope, treeCacheKey: initialScope.generation });
  }

  it("moves cold drafts and an in-flight send without changing the retry payload", async () => {
    vi.stubGlobal("indexedDB", createFakeIndexedDb().indexedDB);
    vi.stubGlobal("BroadcastChannel", undefined);
    const seed = createClientCacheStorage();
    const draft = { companionId: id, text: "unopened", matterId: "matter", mode: "queue" as const, updatedAt: 3 };
    await seed.putCompanionDraft!(prior, draft);
    await seed.putCompanionDraft!(prior, { ...draft, companionId: "other" });
    await seed.putCompanionDraft!(after, { ...draft, companionId: "other", text: "newer" });
    seed.close();
    const store = pairedStore(prior);
    const commandId = "cmd-spanning-approval";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const command = vi
      .spyOn(store.client, "command")
      .mockImplementationOnce(async () => {
        await gate;
        throw new TypeError("connection lost");
      })
      .mockResolvedValue({ status: "accepted", commandId, result: null, error: null, at: 10 });
    const receipt = vi.fn<NonNullable<typeof store.client.getReceipt>>().mockResolvedValue(null);
    store.client.getReceipt = receipt;
    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      const input = { text: "same payload", mode: "steer" as const };
      const send = store.sendCompanionOutbox!(id, input, commandId);
      await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(1));
      store.adoptApprovedPath!("after", "after");
      store.restoreCachedCompanionDraft!(id);
      release();
      expect((await send).status).toBe("unconfirmed");
      await vi.waitFor(() => expect(store.getState().companionDrafts?.[id]).toEqual(draft));
      const cold = createClientCacheStorage();
      try {
        expect(await cold.getCompanionDraft!(after, "other")).toMatchObject({ text: "newer" });
        expect(await cold.getCompanionOutboxItem!(prior, commandId)).toBeNull();
        expect(await cold.getCompanionOutboxItem!(after, commandId)).toMatchObject({ status: "unconfirmed" });
      } finally {
        cold.close();
      }
      expect((await store.retryCompanionOutboxItem!(id, commandId)).status).toBe("accepted");
      expect(receipt).toHaveBeenCalledWith(commandId, undefined);
      expect(command.mock.calls).toEqual(Array(2).fill(["companion.send", { ...input, companionId: id }, commandId]));
      expect(receipt.mock.invocationCallOrder[0]).toBeLessThan(command.mock.invocationCallOrder[1]!);
    } finally {
      release();
      store.dispose?.();
    }
  });

  it("checks legacy receipts without exposing or resending unverified mail", async () => {
    vi.stubGlobal("indexedDB", createFakeIndexedDb().indexedDB);
    vi.stubGlobal("BroadcastChannel", undefined);
    const seed = createClientCacheStorage();
    const commandId = "legacy-unknown";
    for (const owner of [prior, scope]) {
      await seed.putCompanionDraft!(owner, {
        companionId: id,
        text: "private",
        matterId: null,
        mode: "queue",
        updatedAt: 42,
      });
      await seed.putCompanionOutboxItem!(owner, makeOutboxItem("legacy-queued", id, "queued_offline", "private"));
    }
    await seed.putCompanionOutboxItem!(scope, {
      ...makeOutboxItem(commandId, id, "unconfirmed", "private"),
      errorMessage: "private",
    });
    await seed.putCompanionOutboxItem!(prior, makeOutboxItem("retired-item", id, "sending", "private"));
    seed.close();
    const store = pairedStore(after);
    const command = vi.spyOn(store.client, "command").mockRejectedValue(new Error("unexpected POST"));
    const receipt = vi
      .fn<NonNullable<typeof store.client.getReceipt>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ commandId, status: "accepted", at: 42, result: null, error: null });
    store.client.getReceipt = receipt;
    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      store.restoreCachedCompanionDraft!(id);
      expect(receipt).not.toHaveBeenCalled();
      const pending = await store.retryCompanionOutboxItem!(id, commandId);
      expect(pending).toMatchObject({ commandId, status: "unconfirmed", payload: {}, canExplicitRetry: false });
      expect(JSON.stringify(pending)).not.toContain("private");
      const recovered = await store.reconcileCompanionOutbox!(id);
      expect(recovered).toMatchObject([{ commandId, status: "accepted", payload: {}, canExplicitRetry: false }]);
      await expect(store.retryCompanionOutboxItem!(id, "retired-item")).rejects.toMatchObject({
        code: "outbox_item_not_found",
      });
      await expect(store.retryCompanionOutboxItem!(id, "legacy-queued")).rejects.toMatchObject({
        code: "outbox_item_not_found",
      });
      expect(receipt.mock.calls.map(([key]) => key)).toEqual([commandId, commandId]);
      expect(command).not.toHaveBeenCalled();
      expect(store.getState().companionDrafts?.[id]).toBeUndefined();
      expect(store.getState().companionOutbox?.[id]).toBeUndefined();
      expect(await store.cache!.getCompanionOutbox!(after)).toEqual([]);
      expect((await store.cache!.getCompanionDraft!(scope, id))?.text).toBe("private");
      expect((await store.cache!.getCompanionOutboxItem!(scope, commandId))?.payload.text).toBe("private");
    } finally {
      store.dispose?.();
    }
  });
});

describe("Gate 2 Regression: Outbox reconciliation & no silent resend", () => {
  it("never silently re-sends unconfirmed items on reconnect and reconciles accepted/rejected/missing via getReceipt", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const commandPosts: string[] = [];
    const receiptGets: string[] = [];
    let receiptMode: "accepted" | "rejected" | "missing" = "accepted";
    let failNextCommand = false;
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;

    const snap = makeSnapshot("h-ob", { companions: [makeCompanionSummary("h-ob", "companion-1")] });
    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as { commandId: string };
        commandPosts.push(body.commandId);
        if (failNextCommand) {
          failNextCommand = false;
          return new Response("upstream drop", { status: 502 });
        }
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { ok: "1" },
          error: null,
          at: 100,
        });
      }
      if (url.pathname.startsWith("/api/receipts/")) {
        const id = decodeURIComponent(url.pathname.split("/").pop()!);
        receiptGets.push(id);
        if (receiptMode === "missing") {
          return Response.json({ error: { code: "receipt_not_found", message: "Not found" } }, { status: 404 });
        }
        if (receiptMode === "rejected") {
          return Response.json({
            commandId: id,
            status: "rejected",
            result: null,
            error: { code: "invalid_state", message: "Archived" },
            at: 100,
          });
        }
        return Response.json({ commandId: id, status: "accepted", result: { ok: "1" }, error: null, at: 100 });
      }
      return new Response("not found", { status: 404 });
    };

    const cache = createClientCacheStorage();
    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }), {
      cache,
    });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

    // 1. Trigger unconfirmed outcome
    failNextCommand = true;
    const item = await store.sendCompanionOutbox!("companion-1", { text: "unc-1", mode: "queue" }, "cmd-unc-1");
    expect(item.status).toBe("unconfirmed");
    expect(item.canExplicitRetry).toBe(false);
    expect(commandPosts).toEqual(["cmd-unc-1"]);

    // 2. Simulate reconnect -> must call getReceipt("cmd-unc-1") and transition to accepted WITHOUT re-POSTing /api/commands
    receiptMode = "accepted";
    sseCtrl.error(new Error("blip"));
    await vi.waitFor(() => expect(receiptGets).toContain("cmd-unc-1"));
    await vi.waitFor(() =>
      expect(
        store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-unc-1"),
      ).toBeUndefined(),
    );
    expect(commandPosts).toEqual(["cmd-unc-1"]);

    // 3. Test rejected receipt blocks retry
    const scope = store.scopeForResource!("companion-1")!;
    await cache.putCompanionOutboxItem!(scope, makeOutboxItem("cmd-unc-rej", "companion-1", "unconfirmed"));
    receiptMode = "rejected";
    const rejList = await store.reconcileCompanionOutbox!("companion-1", "cmd-unc-rej");
    expect(rejList[0]?.status).toBe("rejected");
    await expect(store.retryCompanionOutboxItem!("companion-1", "cmd-unc-rej")).rejects.toMatchObject({
      status: 409,
      code: "outbox_item_rejected",
    });

    // 4. Test missing receipt enables explicit retry, and retry uses the exact same commandId
    await cache.putCompanionOutboxItem!(scope, makeOutboxItem("cmd-unc-miss", "companion-1", "unconfirmed"));
    receiptMode = "missing";
    const missList = await store.reconcileCompanionOutbox!("companion-1", "cmd-unc-miss");
    expect(missList[0]?.status).toBe("unconfirmed");
    expect(missList[0]?.canExplicitRetry).toBe(true);
    const retried = await store.retryCompanionOutboxItem!("companion-1", "cmd-unc-miss");
    expect(retried.status).toBe("accepted");
    expect(commandPosts).toEqual(["cmd-unc-1", "cmd-unc-miss"]);

    // 5. Probe crash-recovery: an item persisted mid-flight as `sending` in IDB before cold boot
    // MUST be reconciled via getReceipt on reconnect rather than staying stuck in `sending` or blindly re-sending!
    await cache.putCompanionOutboxItem!(scope, makeOutboxItem("cmd-crashed-sending", "companion-1", "sending"));
    receiptMode = "accepted";
    sseCtrl.error(new Error("reload-blip"));
    await vi.waitFor(() => expect(receiptGets).toContain("cmd-crashed-sending"));
    await vi.waitFor(() =>
      expect(
        store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-crashed-sending"),
      ).toBeUndefined(),
    );
    expect(await cache.getCompanionOutboxItem!(scope, "cmd-crashed-sending")).toBeNull();
    expect(commandPosts).not.toContain("cmd-crashed-sending");

    // Preparation may finish later than a subsequent send. Publish both to
    // the UI now and never let the later text overtake the first attachment.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.sendCompanionOutbox!("companion-1", { text: "first", mode: "steer" }, "cmd-files-1", {
      files: [],
      prepare: async () => {
        await gate;
        return [];
      },
    });
    const second = store.sendCompanionOutbox!("companion-1", { text: "second", mode: "steer" }, "cmd-files-2");
    expect(
      store
        .getState()
        .companionOutbox?.["companion-1"]?.slice(-2)
        .map((i) => i.payload.text),
    ).toEqual(["first", "second"]);
    expect(commandPosts).not.toContain("cmd-files-2");
    release();
    await Promise.all([first, second]);
    expect(commandPosts.slice(-2)).toEqual(["cmd-files-1", "cmd-files-2"]);
    let fail = true;
    const failed = await store.sendCompanionOutbox!("companion-1", { text: "caption", mode: "steer" }, "cmd-upload-1", {
      files: [],
      prepare: async () => {
        if (fail) throw new Error("upload");
        return [];
      },
    });
    expect(failed.status).toBe("rejected");
    expect(commandPosts).not.toContain("cmd-upload-1");
    fail = false;
    const resent = await store.retryCompanionOutboxItem!("companion-1", failed.commandId, { resubmitRejected: true });
    expect(resent.commandId).not.toBe(failed.commandId);
    expect(resent.status).toBe("accepted");
    expect(resent.payload.text).toBe("caption");

    store.dispose!();
  });
});

describe("Gate 2 Regression: silent reconnect grace & 410 cursor_expired anchor preservation", () => {
  it("hides disconnectNoticeVisible during short reconnects and preserves scroll anchor on 410 cursor_expired resync", async () => {
    vi.useFakeTimers();

    const initialMsgs = Array.from({ length: 10 }, (_, i) => makeCompanionMessage("companion-1", "h-grace", i + 11)); // seq 11..20
    const missedMsgs = Array.from({ length: 15 }, (_, i) => makeCompanionMessage("companion-1", "h-grace", i + 11)); // seq 11..25

    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let return410Next = false;
    let blockUntil = 0;
    const messageQueries: string[] = [];
    const seenLastEventIds: Array<string | null> = [];

    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (new URL(url).pathname === "/api/snapshot") {
        return Response.json(
          makeSnapshot("h-grace", { seq: 25, companions: [makeCompanionSummary("h-grace", "companion-1")] }),
        );
      }
      if (url.includes("/api/companions/companion-1/messages")) {
        messageQueries.push(url);
        if (messageQueries.length === 1) {
          return Response.json({ messages: initialMsgs, hasMore: true, hasNewer: false, oldestSeq: 11, newestSeq: 20 });
        }
        return Response.json({ messages: missedMsgs, hasMore: true, hasNewer: true, oldestSeq: 11, newestSeq: 25 });
      }
      if (url.includes("/api/events")) {
        const hdrs = new Headers(init?.headers);
        seenLastEventIds.push(hdrs.get("last-event-id"));
        if (Date.now() < blockUntil) {
          return new Response("down", { status: 503 });
        }
        if (return410Next) {
          return410Next = false;
          return Response.json({ error: { code: "cursor_expired", message: "Cursor expired" } }, { status: 410 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }), {
      reconnectDelayMs: 50,
    });
    store.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getState().connection).toBe("live");

    // Emit durable event id: 20 so lastEventId is "20"
    sseCtrl.enqueue(
      new TextEncoder().encode(
        `id: 20\nevent: host\ndata: ${JSON.stringify({ seq: 20, type: "host.cursor" } satisfies HostEvent)}\n\n`,
      ),
    );
    await vi.advanceTimersByTimeAsync(10);

    // Load messages and anchor at seq 14
    await store.loadCompanionMessages!("companion-1");
    store.subscribeCompanion!("companion-1", () => {});
    store.setCompanionScrollAnchor!("companion-1", 14);

    // Several seconds of failed attempts can recover without showing a warning.
    blockUntil = Date.now() + 3_000;
    sseCtrl.error(new Error("brief blip"));
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().connection).toBe("reconnecting");
    expect(store.getState().silentReconnectGrace).toBe(true);
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    await vi.advanceTimersByTimeAsync(2_800);
    expect(store.getState().disconnectNoticeVisible).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    // A longer drop still shows a notice and preserves the anchor across cursor expiry.
    blockUntil = Date.now() + SILENT_RECONNECT_GRACE_MS + 100;
    return410Next = true;
    sseCtrl.error(new Error("longer drop"));
    await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS - 10);
    expect(store.getState().disconnectNoticeVisible).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getState().disconnectNoticeVisible).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    await vi.advanceTimersByTimeAsync(20);

    expect(store.getCompanionScrollAnchor!("companion-1")).toBe(14);
    const conv = store.getCompanionConversation!("companion-1");
    expect(conv?.oldestSeq).toBe(11);
    expect(conv?.newestSeq).toBe(25);
    expect(conv?.messages.some((m) => m.seq === 14)).toBe(true);
    expect(messageQueries.some((u) => u.includes("afterSeq=10"))).toBe(true);

    // After 410 resync reset snapshot seq to 25, the subsequent /api/events request MUST NOT send stale Last-Event-ID: 20
    expect(seenLastEventIds.at(-1)).not.toBe("20");

    store.dispose!();
  });
});

describe("Gate 2 Regression: HostDirectory client_relay edge cases", () => {
  async function setupThreeHosts(opts: {
    sourceDelegations?: CompanionDelegation[];
    targetDelegations?: CompanionDelegation[];
    targetGrant?: string;
    targetReceipt?: (id: string) => string | undefined | Promise<string | undefined>;
    relayFailure?: (id: string) => string;
    interruptProbe?: () => boolean;
    allowCrossA?: boolean;
    allowCrossB?: boolean;
    bCapabilities?: ("read" | "operate")[];
  }) {
    const pairB = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pubB = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pairB.publicKey)));
    const pairC = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pubC = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pairC.publicKey)));

    const companionA = makeCompanionSummary("host-a", "companion-a", {
      dataEpoch: "ep-a",
      isPrimary: true,
      name: "Companion A",
    });
    const companionB = makeCompanionSummary("host-b", "companion-b", {
      dataEpoch: "ep-b",
      isPrimary: false,
      name: "Companion B",
    });
    const companionC = makeCompanionSummary("host-c", "companion-c", {
      dataEpoch: "ep-c",
      isPrimary: false,
      name: "Companion C",
    });

    const snapA = makeSnapshot("host-a", {
      dataEpoch: "ep-a",
      companions: [companionA],
      companionDefaults: {
        ...createDefaultHostCompanionDefaults("host-a", 1_000),
        allowCrossHostDelegation: opts.allowCrossA ?? true,
      },
    });
    const snapB = makeSnapshot("host-b", {
      dataEpoch: "ep-b",
      companions: [companionB],
      companionDefaults: {
        ...createDefaultHostCompanionDefaults("host-b", 1_000),
        allowCrossHostDelegation: opts.allowCrossB ?? true,
      },
    });
    const snapC = makeSnapshot("host-c", { dataEpoch: "ep-c", companions: [companionC] });

    const cmdsA: Array<{ type: string; commandId: string; input: Record<string, unknown> }> = [];
    const cmdsB: Array<{ type: string; commandId: string; input: Record<string, unknown> }> = [];
    const cmdsC: Array<{ type: string; commandId: string; input: Record<string, unknown> }> = [];
    let ctrlA!: ReadableStreamDefaultController<Uint8Array>;
    let ctrlB!: ReadableStreamDefaultController<Uint8Array>;
    let ctrlC!: ReadableStreamDefaultController<Uint8Array>;

    const makeFetch =
      (
        hostId: string,
        dataEpoch: string,
        snap: Snapshot,
        cmds: typeof cmdsA,
        setCtrl: (c: ReadableStreamDefaultController<Uint8Array>) => void,
        keyPair?: { publicKey: string; privateKey: CryptoKey },
      ): typeof globalThis.fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/host/identity" && keyPair) {
          const nonce = url.searchParams.get("nonce")!;
          const identity = { hostId, dataEpoch, instanceId: `inst-${hostId}`, publicKey: keyPair.publicKey };
          const sig = new Uint8Array(
            await crypto.subtle.sign("Ed25519", keyPair.privateKey, hostProofPayload(identity, nonce)),
          );
          return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
        }
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/companions/delegation-targets") return Response.json([]);
        if (url.pathname.startsWith("/api/receipts/")) {
          const commandId = decodeURIComponent(url.pathname.slice("/api/receipts/".length));
          const code = hostId === "host-b" && (await opts.targetReceipt?.(commandId));
          if (code === "accepted")
            return Response.json({ commandId, status: "accepted", result: null, error: null, at: 1000 });
          if (code)
            return Response.json({
              commandId,
              status: "rejected",
              result: null,
              error: { code, message: "Earlier outcome" },
              at: 1000,
            });
          return Response.json({ error: { code: "receipt_not_found", message: "Missing receipt" } }, { status: 404 });
        }
        if (url.pathname === CompanionRoutes.companionRelayTransfer && hostId === "host-b" && opts.interruptProbe?.())
          return Response.json({ error: { code: "temporarily_unavailable", message: "Busy" } }, { status: 503 });
        if (url.pathname === CompanionRoutes.companionRelayTransfer)
          return Response.json({
            op: "capabilities",
            protocol: 1,
            chunkBytes: RELAY_CHUNK_BYTES,
            maxBytes: RELAY_UPLOAD_BYTES,
          });
        if (url.pathname.endsWith("/delegations")) {
          if (hostId === "host-b") return Response.json(opts.targetDelegations ?? []);
          return Response.json(hostId === "host-a" ? (opts.sourceDelegations ?? []) : []);
        }
        if (url.pathname === "/api/commands") {
          const body = JSON.parse(String(init?.body)) as { commandId: string; type: string; [k: string]: unknown };
          cmds.push({ type: body.type, commandId: body.commandId, input: body });
          const code = opts.relayFailure?.(body.commandId);
          if (code) {
            return Response.json({
              commandId: body.commandId,
              status: "rejected",
              result: null,
              error: { code, message: "not delivered" },
              at: 1000,
            });
          }
          return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1000 });
        }
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                setCtrl(c);
                c.enqueue(new TextEncoder().encode(": ping\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

    const fetchA = makeFetch("host-a", "ep-a", snapA, cmdsA, (c) => (ctrlA = c));
    const fetchB = makeFetch("host-b", "ep-b", snapB, cmdsB, (c) => (ctrlB = c), {
      publicKey: pubB,
      privateKey: pairB.privateKey,
    });
    const fetchC = makeFetch("host-c", "ep-c", snapC, cmdsC, (c) => (ctrlC = c), {
      publicKey: pubC,
      privateKey: pairC.privateKey,
    });

    const bindingB: RemoteHostBinding = {
      hostId: "host-b",
      dataEpoch: "ep-b",
      publicKey: pubB,
      name: "Host B",
      grant: {
        id: opts.targetGrant ?? "grant-b",
        name: "Desktop",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: pubB,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: opts.bCapabilities ?? ["operate", "read"],
        paths: ["lan"],
      },
      routes: [{ kind: "lan", origin: "https://host-b.lan.invalid" }],
      mode: "auto",
      token: "B".repeat(43),
    };
    const bindingC: RemoteHostBinding = {
      hostId: "host-c",
      dataEpoch: "ep-c",
      publicKey: pubC,
      name: "Host C",
      grant: {
        id: "grant-c",
        name: "Desktop",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: pubC,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["operate", "read"],
        paths: ["lan"],
      },
      routes: [{ kind: "lan", origin: "https://host-c.lan.invalid" }],
      mode: "auto",
      token: "C".repeat(43),
    };

    const localClient = createHostClient({ baseUrl: "http://host-a.local", token: "tok", fetch: fetchA });
    const dir = createHostDirectoryStore(localClient, (route) => (route.origin.includes("host-b") ? fetchB : fetchC), {
      initialHosts: [
        { binding: bindingB, enabled: true },
        { binding: bindingC, enabled: true },
      ],
    });
    dir.start();
    await vi.waitFor(() => expect(dir.getState().hostSources?.filter((s) => s.connection === "live")).toHaveLength(3));
    return { dir, cmdsA, cmdsB, cmdsC, ctrlA: () => ctrlA, ctrlB: () => ctrlB, ctrlC: () => ctrlC };
  }

  function makeRelayDelegation(delegationId: string, overrides?: Partial<CompanionDelegation>): CompanionDelegation {
    return {
      delegationId,
      coordinationId: null,
      fromCompanion: { hostId: "host-a", dataEpoch: "ep-a", companionId: "companion-a" },
      toCompanion: { hostId: "host-b", dataEpoch: "ep-b", companionId: "companion-b" },
      transportMode: "client_relay",
      title: "Check",
      brief: "Do check",
      matterId: null,
      attachments: [],
      status: "pending_delivery",
      version: 1,
      cancelRequested: false,
      resultSummary: null,
      needsInputPrompt: null,
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: null,
      ...overrides,
    };
  }

  it("preserves optional catalog freshness through SDK parsing and multi-Host target merging", async () => {
    const { dir } = await setupThreeHosts({});
    try {
      const target = {
        hostId: "host-b",
        hostName: "Host B",
        dataEpoch: "ep-b",
        companionId: "companion-b",
        slug: "b",
        name: "Companion B",
        isPrimary: false,
        status: "active",
        local: false,
        transportMode: "peer_direct",
        eligible: true,
        ineligibleReason: null,
      };
      const rows = [
        { ...target, catalogUpdatedAt: 1234, catalogStale: true, eligible: false, ineligibleReason: "Paused" },
        { ...target, companionId: "fresh", catalogUpdatedAt: 4321, catalogStale: false },
        { ...target, companionId: "legacy" },
        { ...target, companionId: "timestamp-only", catalogUpdatedAt: 0 },
        { ...target, companionId: "flag-only", catalogStale: true },
      ];
      const urls: string[] = [];
      const source = createHostClient({
        baseUrl: "https://host-a.invalid",
        fetch: async (input) => {
          urls.push(input instanceof Request ? input.url : String(input));
          return Response.json(rows);
        },
      });
      const local = dir.directory.clientForHost!("local")!.companion!;
      vi.spyOn(local, "delegationTargets").mockImplementation(source.companion!.delegationTargets);

      const targets = await dir.client.companion!.delegationTargets("host-a");
      expect(urls.at(-1)).toMatch(/delegation-targets$/);
      await dir.client.companion!.delegationTargets({ originHostId: "host-a", waitForPeers: true });
      expect(urls.at(-1)).toMatch(/delegation-targets\?waitForPeers=1$/);
      expect(targets.filter((t) => t.hostId === "host-b")).toEqual([
        { ...rows[0], transportModes: ["peer_direct", "client_relay"] },
        ...rows.slice(1),
      ]);
      for (const t of targets.filter((t) => t.hostId !== "host-b")) {
        expect(t).not.toHaveProperty("catalogUpdatedAt");
        expect(t).not.toHaveProperty("catalogStale");
      }
    } finally {
      dir.dispose!();
    }
  });

  it("classifies local vs client_relay accurately from a secondary originHostId in delegationTargets(originHostId)", async () => {
    const ctx = await setupThreeHosts({ allowCrossA: true, allowCrossB: true });
    const fromB = await ctx.dir.client.companion!.delegationTargets("host-b");
    const targetB = fromB.find((t) => t.hostId === "host-b");
    const targetA = fromB.find((t) => t.hostId === "host-a");
    const targetC = fromB.find((t) => t.hostId === "host-c");
    expect(targetB).toMatchObject({ local: true, transportMode: "local", eligible: true });
    expect(targetA).toMatchObject({ local: false, transportMode: "client_relay", eligible: true });
    expect(targetC).toMatchObject({ local: false, transportMode: "client_relay", eligible: true });
    ctx.dir.dispose!();
  });

  it("blocks client_relay and excludes target when target Host lacks 'companion' grant capability", async () => {
    const ctx = await setupThreeHosts({ bCapabilities: ["read"] });
    const targets = await ctx.dir.client.companion!.delegationTargets();
    expect(targets.some((t) => t.hostId === "host-b")).toBe(false);
    expect(targets.some((t) => t.hostId === "host-c" && t.eligible)).toBe(true);

    const d = makeRelayDelegation("del-no-grant");
    ctx
      .ctrlA()
      .enqueue(
        new TextEncoder().encode(
          `id: 11\nevent: host\ndata: ${JSON.stringify({ seq: 11, type: "companion.delegation.upserted", delegation: d } satisfies HostEvent)}\n\n`,
        ),
      );
    await new Promise((r) => setTimeout(r, 40));
    expect(ctx.cmdsB).toHaveLength(0);
    expect(ctx.cmdsC).toHaveLength(0);
    ctx.dir.dispose!();
  });

  it("blocks client_relay when allowCrossHostDelegation is false on either Host and marks target ineligible", async () => {
    const ctx = await setupThreeHosts({ allowCrossA: true, allowCrossB: false });
    const targets = await ctx.dir.client.companion!.delegationTargets();
    const targetB = targets.find((t) => t.hostId === "host-b");
    expect(targetB?.eligible).toBe(false);

    const d = makeRelayDelegation("del-disabled");
    ctx
      .ctrlA()
      .enqueue(
        new TextEncoder().encode(
          `id: 11\nevent: host\ndata: ${JSON.stringify({ seq: 11, type: "companion.delegation.upserted", delegation: d } satisfies HostEvent)}\n\n`,
        ),
      );
    await new Promise((r) => setTimeout(r, 40));
    expect(ctx.cmdsB).toHaveLength(0);
    expect(ctx.cmdsC).toHaveLength(0);
    ctx.dir.dispose!();
  });

  it("isolates active relay cancellation receipts by target grant across windows", async () => {
    const active = makeRelayDelegation("cancel-inbound", { status: "running", version: 2 });
    const cancelled = { ...active, status: "cancelled" as const, cancelRequested: true, version: 3 };
    const owners = new Map<string, string>();
    const run = async (grant: string) => {
      let outcome = "";
      const ctx = await setupThreeHosts({
        targetGrant: grant,
        sourceDelegations: [cancelled],
        targetDelegations: [active],
        relayFailure(id) {
          const owner = owners.get(id);
          owners.set(id, owner ?? grant);
          outcome = owner && owner !== grant ? "command_conflict" : grant === "grant-owner" ? "" : "forbidden";
          return outcome;
        },
      });
      try {
        await vi.waitFor(() => expect(ctx.cmdsB).toHaveLength(1));
        const cmd = ctx.cmdsB[0]!;
        // Adding a suffix to delegate.cancel would select ordinary cancellation and skip the owner check.
        expect(cmd.type).toBe("companion.delegate.relayAccept");
        expect(cmd.input.delegation).toMatchObject({ delegationId: active.delegationId, cancelRequested: true });
        expect(cmd.input).not.toHaveProperty("attachments");
        expect(cmd.commandId).not.toContain(grant);
        expect(cmd.commandId).not.toContain("B".repeat(43));
        expect(ctx.cmdsC).toHaveLength(0);
        return { id: cmd.commandId, outcome };
      } finally {
        await ctx.dir.dispose!();
      }
    };
    const other = await run("grant-other");
    const owner = await run("grant-owner");
    expect(other.outcome).toBe("forbidden");
    expect(owner.outcome).toBe("");
    expect(owner.id).not.toBe(other.id);
    expect(await run("grant-owner")).toEqual(owner);
  });

  it.each([
    ["forbidden", "rejected"],
    ["outcome_unknown", "unknown"],
  ] as const)("keeps %s cancellation receipts visible through replay and reconnect", async (code, issue) => {
    const targetDelegations = ["prior", "new"].map((id) => makeRelayDelegation(id, { status: "running", version: 2 }));
    const cancelled = targetDelegations.map((d) => ({
      ...d,
      status: "cancelled" as const,
      cancelRequested: true,
      version: 3,
    }));
    const sourceDelegations: CompanionDelegation[] = [...cancelled];
    const ctx = await setupThreeHosts({
      sourceDelegations,
      targetDelegations,
      targetReceipt: (id) => (id === "relay-cancel-prior" ? code : undefined),
      relayFailure: (id) => (id.startsWith("relay-cancel-") ? code : ""),
    });
    const expected = Object.fromEntries(cancelled.map((d) => [relayDeliveryKey(d), issue]));
    try {
      await vi.waitFor(() => expect(ctx.dir.getState().relayDeliveryIssues).toEqual(expected));
      for (const [index, delegation] of cancelled.entries()) {
        ctx.dir.retryRelayDelivery?.(relayDeliveryKey(delegation));
        const seq = 11 + index;
        const event: HostEvent = { seq, type: "companion.delegation.upserted", delegation };
        ctx.ctrlA().enqueue(new TextEncoder().encode(`id: ${seq}\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
      }
      const observed = () => Object.values(ctx.dir.getState().companionDelegations ?? {}).flat();
      await vi.waitFor(() => expect(observed()).toHaveLength(2));
      // The marker is only discoverable by the reconnect scan.
      sourceDelegations.push(makeRelayDelegation("reconnected"));
      ctx.ctrlA().error(new Error("lost stream"));
      await vi.waitFor(() => expect(ctx.cmdsB.some((c) => c.commandId === "relay-accept-reconnected")).toBe(true), {
        timeout: 5000,
      });
      expect(ctx.dir.getState().relayDeliveryIssues).toEqual(expected);
      expect(ctx.cmdsB.map((c) => c.commandId)).toEqual([
        expect.stringMatching(/^relay-cancel-v2-/),
        "relay-accept-reconnected",
      ]);
      expect(ctx.cmdsA).toHaveLength(0);
      expect(ctx.cmdsC).toHaveLength(0);
    } finally {
      ctx.dir.dispose!();
    }
  });

  it.each(["accepted", "forbidden"])(
    "rechecks only the lost cancellation receipt on reconnect (%s)",
    async (outcome) => {
      const active = makeRelayDelegation("lost-cancel-receipt", { status: "running", version: 2 });
      const d = { ...active, status: "cancelled" as const, cancelRequested: true, version: 3 };
      const key = relayDeliveryKey(d);
      let lostId = "";
      let online = false;
      const checked: string[] = [];
      const ctx = await setupThreeHosts({
        sourceDelegations: [d],
        targetDelegations: [active],
        relayFailure(id) {
          lostId = id;
          return "outcome_unknown";
        },
        targetReceipt(id) {
          if (online) checked.push(id);
          return online && id === lostId ? outcome : undefined;
        },
      });
      try {
        const issue = () => ctx.dir.getState().relayDeliveryIssues?.[key];
        await vi.waitFor(() => expect(issue()).toBe("unknown"));
        expect(lostId).toMatch(/^relay-cancel-v2-/);
        online = true;
        ctx.ctrlA().error(new Error("lost stream"));
        await vi.waitFor(() => expect(issue()).toBe(outcome === "accepted" ? undefined : "rejected"), {
          timeout: 5000,
        });
        expect(checked).toEqual([lostId]);
        expect(ctx.cmdsB.map((c) => c.commandId)).toEqual([lostId]);
        expect(ctx.cmdsA).toHaveLength(0);
        expect(ctx.cmdsC).toHaveLength(0);
      } finally {
        await ctx.dir.dispose!();
      }
    },
  );

  it("only reads the original receipt after suspension during cancellation reconciliation", async () => {
    const active = makeRelayDelegation("suspended-cancel", { status: "running", version: 2 });
    const d = { ...active, status: "cancelled" as const, cancelRequested: true, version: 3 };
    let release!: (value: undefined) => void;
    const gate = new Promise<undefined>((resolve) => {
      release = resolve;
    });
    const key = relayDeliveryKey(d);
    let sent = "";
    let checks = 0;
    let accepted = false;
    const ctx = await setupThreeHosts({
      sourceDelegations: [d],
      targetDelegations: [active],
      relayFailure(id) {
        sent = id;
        return "outcome_unknown";
      },
      targetReceipt(id) {
        if (!sent || id !== sent) return;
        if (++checks === 1) return gate;
        return accepted ? "accepted" : undefined;
      },
    });
    try {
      await vi.waitFor(() => expect(checks).toBe(1));
      ctx.dir.directory.suspend?.();
      release(undefined);
      expect(ctx.dir.directory.resume?.()).toBe(true);
      await vi.waitFor(
        () => {
          expect(checks).toBeGreaterThan(1);
          expect(ctx.dir.getState().relayDeliveryIssues?.[key]).toBe("unknown");
        },
        { timeout: 5000 },
      );
      expect(ctx.cmdsB.map((c) => c.commandId)).toEqual([sent]);
      accepted = true;
      ctx.ctrlA().error(new Error("disconnect"));
      await vi.waitFor(() => expect(ctx.dir.getState().relayDeliveryIssues?.[key]).toBeUndefined(), { timeout: 5000 });
      expect(ctx.cmdsB.map((c) => c.commandId)).toEqual([sent]);
    } finally {
      release(undefined);
      await ctx.dir.dispose!();
    }
  });

  it.each([1, 3])("recovers a relay cancellation after %i failed probes without another event", async (failures) => {
    const active = makeRelayDelegation("cancel-probe", { status: "running", version: 2 });
    const d = { ...active, status: "cancelled" as const, cancelRequested: true, version: 3 };
    let probes = 0;
    const ctx = await setupThreeHosts({
      sourceDelegations: [d],
      targetDelegations: [active],
      interruptProbe: () => ++probes <= failures,
    });
    const key = relayDeliveryKey(d);
    const issue = () => ctx.dir.getState().relayDeliveryIssues?.[key];
    try {
      if (failures === 3) {
        await vi.waitFor(() => expect(issue()).toBe("interrupted"), { timeout: 6000 });
        expect(ctx.cmdsB).toHaveLength(0);
        ctx.dir.retryRelayDelivery?.(key);
      }
      await vi.waitFor(() => expect(ctx.cmdsB).toHaveLength(1), { timeout: 4000 });
      expect(probes).toBe(failures + 1);
      expect(ctx.cmdsB[0]?.type).toBe("companion.delegate.relayAccept");
      expect(issue()).toBeUndefined();
      expect(ctx.cmdsC).toHaveLength(0);
    } finally {
      await ctx.dir.dispose!();
    }
  });

  it("rechecks a legacy cancellation collision when the matching target appears later", async () => {
    const active = makeRelayDelegation("late-inbound", { status: "running", version: 2 });
    const legacy = `relay-cancel-${active.delegationId}`;
    const ctx = await setupThreeHosts({
      sourceDelegations: [{ ...active, status: "cancelled", cancelRequested: true, version: 3 }],
      relayFailure: (id) => (id === legacy ? "command_conflict" : ""),
    });
    try {
      await vi.waitFor(() => expect(ctx.cmdsB.map((cmd) => cmd.commandId)).toEqual([legacy]));
      expect(ctx.dir.getState().relayDeliveryIssues).toEqual({});
      const event: HostEvent = { seq: 11, type: "companion.delegation.upserted", delegation: active };
      ctx.ctrlB().enqueue(new TextEncoder().encode(`id: 11\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
      await vi.waitFor(() => expect(ctx.cmdsB).toHaveLength(2));
      expect(ctx.cmdsB[1]).toMatchObject({
        type: "companion.delegate.relayAccept",
        input: { delegation: { delegationId: active.delegationId, cancelRequested: true } },
      });
      expect(ctx.cmdsB[1]?.commandId).not.toBe(legacy);
    } finally {
      await ctx.dir.dispose!();
    }
  });

  it("drains more than one pending relay window without evicting unsent work", async () => {
    const sourceDelegations = Array.from({ length: 320 }, (_, i) => makeRelayDelegation(`burst-${i}`));
    const ctx = await setupThreeHosts({ sourceDelegations });
    try {
      await vi.waitFor(() => expect(ctx.cmdsB).toHaveLength(sourceDelegations.length), { timeout: 10_000 });
      expect(new Set(ctx.cmdsB.map((c) => c.commandId))).toEqual(
        new Set(sourceDelegations.map((d) => `relay-accept-${d.delegationId}`)),
      );
      expect(ctx.cmdsC).toHaveLength(0);
    } finally {
      ctx.dir.dispose!();
    }
  });

  it("keeps rejected and unknown outcomes when a relay observation window overflows", async () => {
    const sourceDelegations = Array.from({ length: 320 }, (_, i) => makeRelayDelegation(`failed-${i}`));
    const ctx = await setupThreeHosts({
      sourceDelegations,
      relayFailure: (id) => (id.endsWith("failed-0") ? "outcome_unknown" : "invalid_state"),
    });
    const issues = () => ctx.dir.getState().relayDeliveryIssues ?? {};
    const emit = (seq: number, delegation: CompanionDelegation) => {
      const event: HostEvent = { seq, type: "companion.delegation.upserted", delegation };
      ctx.ctrlA().enqueue(new TextEncoder().encode(`id: ${seq}\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
    };
    try {
      await vi.waitFor(() => expect(Object.keys(issues())).toHaveLength(320), { timeout: 15_000 });
      const first = sourceDelegations[0]!;
      const second = sourceDelegations[1]!;
      expect(issues()[relayDeliveryKey(first)]).toBe("unknown");
      expect(issues()[relayDeliveryKey(second)]).toBe("rejected");
      ctx.dir.retryRelayDelivery?.(relayDeliveryKey(first));
      emit(11, first);
      emit(12, second);
      const newer = { ...second, version: 2 };
      emit(13, newer);
      await vi.waitFor(() => expect(issues()[relayDeliveryKey(newer)]).toBe("rejected"));
      expect(issues()[relayDeliveryKey(second)]).toBeUndefined();
      expect(issues()[relayDeliveryKey(first)]).toBe("unknown");
      expect(ctx.cmdsB).toHaveLength(321);
      expect(ctx.cmdsC).toHaveLength(0);
    } finally {
      ctx.dir.dispose!();
    }
  });

  it("enforces duplicate delegationId idempotency and zero 3rd-Host transitive hop", async () => {
    const ctx = await setupThreeHosts({ allowCrossA: true, allowCrossB: true });
    const d = makeRelayDelegation("del-dup-1");

    const emitA = (seq: number, del: CompanionDelegation) => {
      ctx
        .ctrlA()
        .enqueue(
          new TextEncoder().encode(
            `id: ${seq}\nevent: host\ndata: ${JSON.stringify({ seq, type: "companion.delegation.upserted", delegation: del } satisfies HostEvent)}\n\n`,
          ),
        );
    };
    const emitC = (seq: number, del: CompanionDelegation) => {
      ctx
        .ctrlC()
        .enqueue(
          new TextEncoder().encode(
            `id: ${seq}\nevent: host\ndata: ${JSON.stringify({ seq, type: "companion.delegation.upserted", delegation: del } satisfies HostEvent)}\n\n`,
          ),
        );
    };

    emitA(11, d);
    await vi.waitFor(() => expect(ctx.cmdsB).toHaveLength(1));
    // Re-emit identical delegationId multiple times -> still only 1 relayAccept
    emitA(12, { ...d, updatedAt: 1001 });
    emitA(13, { ...d, updatedAt: 1002 });
    // Even if Host C emits an event mentioning A->B delegation -> zero 3rd-Host hop
    emitC(11, d);
    await new Promise((r) => setTimeout(r, 40));

    expect(ctx.cmdsB.filter((c) => c.type === "companion.delegate.relayAccept")).toHaveLength(1);
    expect(ctx.cmdsC).toHaveLength(0);
    ctx.dir.dispose!();
  });
});

describe("Companion outbox settlement pruning & live phase cleanup", () => {
  it("shares detail requests and preserves the foreground chat across late HTTP, queue and worker events", async () => {
    const hostId = "chat";
    const companionId = "companion-chat";
    const turn: CompanionTurn = {
      companionId,
      turnId: "running",
      status: "running",
      priority: "P0",
      sourceKind: "chat",
      triggerId: null,
      triggerRunId: null,
      grantCap: null,
      untrustedSource: false,
      executor: null,
      model: null,
      publicDelivery: null,
      silenceReason: null,
      nativeSessionId: null,
      sessionResetReason: null,
      runtimeRevision: null,
      inputPreview: "one",
      traceRelPath: null,
      toolCount: 0,
      error: null,
      queuedAt: 1000,
      startedAt: 1001,
      endedAt: null,
    };
    const permission = { companionId, turnId: turn.turnId, requestId: "approved", action: "Review", createdAt: 1010 };
    const worker: CompanionTurn = { ...turn, turnId: "worker", sourceKind: "internal_wake", priority: "P3" };
    const follow: CompanionTurn = { ...turn, turnId: "follow", status: "queued", startedAt: null, queuedAt: 1020 };
    const waiting: CompanionStreamPhase = {
      type: "companion.phase",
      companionId,
      turnId: turn.turnId,
      phase: "waiting",
      startedAt: 1010,
    };
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads: string[] = [];
    const fetchMock: typeof globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json(makeSnapshot(hostId));
      if (path === "/api/events")
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              stream = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (path.endsWith("/workers")) {
        reads.push(path);
        await delayed;
        return Response.json([]);
      }
      if (path.endsWith("/turns") || path.endsWith("/permissions")) {
        reads.push(path);
        await delayed;
        return Response.json(path.endsWith("/turns") ? [{ ...turn, status: "queued", startedAt: null }] : [permission]);
      }
      return new Response("missing", { status: 404 });
    };
    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }));
    function emit(event: HostEvent | CompanionStreamPhase) {
      const header = "seq" in event ? `id: ${event.seq}\nevent: host` : "event: companion";
      stream.enqueue(new TextEncoder().encode(`${header}\ndata: ${JSON.stringify(event)}\n\n`));
    }
    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      const loads = Promise.all([
        store.loadCompanionTurns!(companionId, 40),
        store.loadCompanionTurns!(companionId, 20),
        store.loadCompanionPermissions!(companionId),
        store.loadCompanionPermissions!(companionId),
        store.loadCompanionWorkers!(companionId),
        store.loadCompanionWorkers!(companionId),
      ]);
      await vi.waitFor(() => expect(reads.length).toBe(3));
      emit({ seq: 11, type: "companion.turn.upserted", turn });
      emit(waiting);
      emit({ seq: 12, type: "companion.turn.upserted", turn: follow });
      emit({ ...waiting, turnId: "follow", phase: "queued" });
      emit({ seq: 13, type: "companion.turn.upserted", turn: worker });
      emit({ ...waiting, turnId: "worker", phase: "working" });
      emit({
        seq: 14,
        type: "companion.message.upserted",
        message: {
          ...makeCompanionMessage(companionId, hostId, 1),
          turnId: "worker",
          role: "companion",
          intent: "answer",
        },
      });
      emit({
        seq: 15,
        type: "companion.permission.resolved",
        companionId,
        turnId: turn.turnId,
        requestId: "approved",
        decision: "allow",
      });
      emit({
        seq: 16,
        type: "companion.worker.upserted",
        worker: {
          companionId,
          workerId: "w1",
          originMessageId: "m1",
          taskId: "task",
          matterId: null,
          coordinationId: null,
          title: "Batch",
          brief: "Review",
          scratchRelDir: "scratch/task/w1",
          executor: "codex",
          model: null,
          status: "stopped",
          latestProgress: null,
          reportSummary: null,
          reportArtifacts: [],
          createdAt: 1020,
          updatedAt: 1030,
          endedAt: 1030,
        },
      });
      await vi.waitFor(() => expect(store.getState().seq).toBe(16));
      release();
      await loads;
      const state = store.getState();
      expect(reads).toHaveLength(3);
      expect(state.companionWorkers?.[companionId]).toMatchObject([
        { workerId: "w1", originMessageId: "m1", status: "stopped" },
      ]);
      expect(state.companionTurns?.[companionId]?.find((r) => r.turnId === turn.turnId)?.status).toBe("running");
      expect(state.companionPhases?.[companionId]?.turnId).toBe("running");
      expect(state.companionPermissions?.[companionId]).toEqual([]);
      emit({ seq: 17, type: "companion.turn.upserted", turn: { ...turn, status: "completed", endedAt: 1100 } });
      emit({ ...waiting, phase: "thinking" });
      await vi.waitFor(() => expect(store.getState().seq).toBe(17));
      expect(store.getState().companionPhases?.[companionId]).toBeUndefined();
    } finally {
      release();
      store.dispose!();
    }
  });

  it("prunes settled outbox entries on SSE companion.message.upserted, SSE-before-HTTP race, and reload loadCompanionMessages, and clears stale companionPhases on turn completion", async () => {
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let seq = 10;
    let resolveDelayedCommand!: (res: Response) => void;
    let delayedCommandArmed = false;

    const persistedOnHost: CompanionPublicMessage[] = [
      {
        ...makeCompanionMessage("companion-1", "h-prune", 1, { text: "already persisted hello" }),
        messageId: "msg-reload-1",
        clientCommandId: "cmd-stale-reload",
      },
    ];

    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (new URL(url).pathname === "/api/snapshot") {
        return Response.json(
          makeSnapshot("h-prune", { seq, companions: [makeCompanionSummary("h-prune", "companion-1")] }),
        );
      }
      if (url.includes("/api/companions/companion-1/messages")) {
        return Response.json({
          messages: persistedOnHost,
          hasMore: false,
          hasNewer: false,
          oldestSeq: 1,
          newestSeq: persistedOnHost.length,
        });
      }
      if (url.includes("/api/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.endsWith("/api/commands")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { commandId: string };
        if (delayedCommandArmed) {
          delayedCommandArmed = false;
          return new Promise<Response>((resolve) => {
            resolveDelayedCommand = resolve;
          });
        }
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { messageId: `msg-${body.commandId}`, turnId: `turn-${body.commandId}` },
          error: null,
          at: 1000,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cache = createClientCacheStorage();
    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }), {
      cache,
    });

    // Seed a stale "accepted" outbox item in IDB before boot (reproducing User Image #1 stuck Accepted box)
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    const scope = store.scopeForResource!("companion-1")!;
    await cache.putCompanionOutboxItem!(scope, makeOutboxItem("cmd-stale-reload", "companion-1", "accepted"));

    // 1. loadCompanionMessages loads persisted message with clientCommandId="cmd-stale-reload" -> prunes outbox + IDB
    await store.loadCompanionMessages!("companion-1");
    expect(
      store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-stale-reload"),
    ).toBeUndefined();
    expect(await cache.getCompanionOutboxItem!(scope, "cmd-stale-reload")).toBeNull();

    // 2. Normal send followed by SSE companion.message.upserted prunes accepted outbox entry immediately
    const unobserve = store.subscribeCompanion!("companion-1", () => {});
    const sent = await store.sendCompanionOutbox!("companion-1", { text: "hello live", mode: "queue" }, "cmd-live-1");
    expect(sent.status).toBe("accepted");
    // HTTP precedes the message event. Keep one visible copy, with no retryable entry on disk.
    expect(store.getState().companionOutbox?.["companion-1"]).toMatchObject([
      { commandId: "cmd-live-1", status: "accepted" },
    ]);
    expect(await cache.getCompanionOutboxItem!(scope, "cmd-live-1")).toBeNull();
    seq += 1;
    sseCtrl.enqueue(
      new TextEncoder().encode(
        `id: ${seq}\nevent: host\ndata: ${JSON.stringify({
          seq,
          type: "companion.message.upserted",
          message: {
            ...makeCompanionMessage("companion-1", "h-prune", 2, { text: "hello live" }),
            messageId: "msg-cmd-live-1",
            clientCommandId: "cmd-live-1",
          },
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await vi.waitFor(() =>
      expect(
        store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-live-1"),
      ).toBeUndefined(),
    );
    expect(await cache.getCompanionOutboxItem!(scope, "cmd-live-1")).toBeNull();

    // 3. SSE-before-HTTP race: SSE companion.message.upserted arrives BEFORE /api/commands HTTP resolves
    delayedCommandArmed = true;
    const racePromise = store.sendCompanionOutbox!("companion-1", { text: "hello race", mode: "queue" }, "cmd-race-1");
    await vi.waitFor(() => expect(typeof resolveDelayedCommand).toBe("function"));
    seq += 1;
    sseCtrl.enqueue(
      new TextEncoder().encode(
        `id: ${seq}\nevent: host\ndata: ${JSON.stringify({
          seq,
          type: "companion.message.upserted",
          message: {
            ...makeCompanionMessage("companion-1", "h-prune", 3, { text: "hello race" }),
            messageId: "msg-cmd-race-1",
            clientCommandId: "cmd-race-1",
          },
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await vi.waitFor(() =>
      expect(
        store
          .getState()
          .companionConversations?.["companion-1"]?.messages.some((m) => m.clientCommandId === "cmd-race-1"),
      ).toBe(true),
    );
    resolveDelayedCommand(
      Response.json({
        commandId: "cmd-race-1",
        status: "accepted",
        result: { messageId: "msg-cmd-race-1", turnId: "turn-cmd-race-1" },
        error: null,
        at: 1001,
      }),
    );
    await racePromise;
    expect(
      store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-race-1"),
    ).toBeUndefined();
    expect(await cache.getCompanionOutboxItem!(scope, "cmd-race-1")).toBeNull();

    unobserve();
    // 4. companion.turn.upserted reaching terminal status clears stale companionPhases[companionId]
    sseCtrl.enqueue(
      new TextEncoder().encode(
        `event: companion\ndata: ${JSON.stringify({
          type: "companion.phase",
          companionId: "companion-1",
          turnId: "turn-done-1",
          phase: "thinking",
          startedAt: 1001,
        })}\n\n`,
      ),
    );
    await vi.waitFor(() => expect(store.getState().companionPhases?.["companion-1"]?.phase).toBe("thinking"));

    seq += 1;
    sseCtrl.enqueue(
      new TextEncoder().encode(
        `id: ${seq}\nevent: host\ndata: ${JSON.stringify({
          seq,
          type: "companion.turn.upserted",
          turn: {
            turnId: "turn-done-1",
            companionId: "companion-1",
            priority: "P0",
            sourceKind: "chat",
            triggerId: null,
            triggerRunId: null,
            untrustedSource: false,
            grantCap: null,
            status: "completed",
            publicDelivery: "published",
            silenceReason: null,
            executor: "codex",
            model: "gpt-5",
            nativeSessionId: null,
            sessionResetReason: null,
            runtimeRevision: null,
            memoryRevision: null,
            inputPreview: "hello race",
            traceRelPath: null,
            toolCount: 0,
            error: null,
            queuedAt: 1000,
            startedAt: 1001,
            endedAt: 1050,
          },
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await vi.waitFor(() => expect(store.getState().companionPhases?.["companion-1"]).toBeUndefined());

    store.dispose!();
  });
});
