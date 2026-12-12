import { describe, expect, it, vi } from "vitest";
import { HostProtocolDecodeError } from "./errors.ts";
import { createHostClient } from "./host-client.ts";
import { createHostStore } from "./store.ts";

const VALID_HOST = {
  id: "host-1",
  name: "Remote Box",
  kind: "local" as const,
  status: "online" as const,
  version: "0.1.0",
  dataEpoch: "ep-1",
  instanceId: "inst-1",
};

const VALID_WORKSPACE = {
  id: "ws-1",
  projectId: "proj-1",
  hostId: "host-1",
  name: "ramulus",
  path: "/tmp/ramulus",
  branch: "main",
  primary: true,
  worktree: false,
  git: null,
  role: null,
  unavailable: null,
  archived: false,
  createdAt: 1000,
};

const VALID_PROJECT = {
  id: "proj-1",
  name: "Personal",
  personal: true,
  createdAt: 1000,
};

const BASE_ASSIGNMENT = {
  id: "asgn-1",
  coordinationId: "coord-1",
  suiteName: null,
  suiteDigest: null,
  rootAgent: { hostId: "host-1", dataEpoch: "ep-1", agentId: "a-root", workspaceId: "ws-1" },
  parentAssignmentId: null,
  fromAgent: { hostId: "host-1", dataEpoch: "ep-1", agentId: "a-root", workspaceId: "ws-1" },
  toAgent: { hostId: "host-1", dataEpoch: "ep-1", agentId: "a-child", workspaceId: "ws-1" },
  targetHostId: "host-1",
  targetWorkspaceId: "ws-1",
  scope: "same-workspace",
  depth: 1,
  title: "Verify build",
  profile: null,
  executor: "claude",
  model: null,
  effort: null,
  dependsOn: [],
  gate: "auto",
  context: {
    objective: "Run checks",
    background: "",
    decisions: [],
    constraints: [],
    acceptanceCriteria: [],
    refs: [],
  },
  status: "blocked",
  runId: null,
  latestReportId: null,
  hasExplicitReport: false,
  dispatchCommandId: null,
  reason: "Awaiting permission approval",
  blockerDetail: null,
  createdAt: 1000,
  updatedAt: 1000,
  completedAt: null,
};

function createSseStream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    body,
    push(frame: string) {
      controller?.enqueue(encoder.encode(frame));
    },
    close() {
      controller?.close();
    },
  };
}

describe("layered protocol resilience across HostClient and HostStore", () => {
  it("keeps the HostStore live when snapshot contains a 195-char blockerDetail.tool, one corrupt assignment, and incompatible SSE events", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sse = createSseStream();
    let sseOpenCount = 0;

    const longToolTitle = `bash: ${"git status && pnpm --filter @ramulus/host test --run ".repeat(4)}`.slice(0, 195);
    expect(longToolTitle.length).toBe(195);

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 10,
          host: VALID_HOST,
          executors: [],
          projects: [VALID_PROJECT],
          workspaces: [VALID_WORKSPACE],
          agents: [],
          library: [],
          assignments: [
            {
              ...BASE_ASSIGNMENT,
              id: "asgn-long-tool",
              blockerDetail: {
                kind: "approval",
                requestId: "req-195",
                summary: longToolTitle,
                tool: longToolTitle,
                command: longToolTitle,
                options: ["Allow once"],
              },
            },
            // Completely corrupt assignment that cannot be salvaged
            { id: "asgn-corrupt", status: "not_valid_at_all" },
          ],
        });
      }
      if (url.pathname === "/api/events") {
        sseOpenCount += 1;
        return new Response(sse.body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-ramulus-instance-id": "inst-1" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", token: "tok", fetch: fetchMock });
    const store = createHostStore(client, { treeCacheKey: null, reconnectDelayMs: 50 });

    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

      // Snapshot loaded cleanly: valid 195-char assignment clamped, corrupt record quarantined, connection LIVE!
      const stateAfterSnap = store.getState();
      expect(stateAfterSnap.workspaces).toHaveLength(1);
      expect(stateAfterSnap.assignments).toHaveLength(1);
      expect(stateAfterSnap.assignments?.[0]?.id).toBe("asgn-long-tool");
      expect(stateAfterSnap.assignments?.[0]?.blockerDetail?.tool?.length).toBeLessThanOrEqual(160);
      expect(stateAfterSnap.syncWarnings?.length).toBe(1);
      expect(stateAfterSnap.syncWarnings?.[0]).toMatchObject({
        scope: "snapshot",
        slice: "assignments",
        recordId: "asgn-corrupt",
        action: "quarantined_record",
      });

      // Emit an unknown future durable SSE event -> MUST advance seq and stay LIVE (zero disconnect!)
      sse.push(`id: 11\nevent: host\ndata: ${JSON.stringify({ seq: 11, type: "future.feature.upserted", x: 1 })}\n\n`);
      // Emit a salvageable assignment.upserted with unknown blockerDetail.kind -> MUST stay LIVE!
      sse.push(
        `id: 12\nevent: host\ndata: ${JSON.stringify({
          seq: 12,
          type: "assignment.upserted",
          assignment: {
            ...BASE_ASSIGNMENT,
            id: "asgn-long-tool",
            status: "running",
            blockerDetail: { kind: "future_kind", summary: "new" },
          },
        })}\n\n`,
      );

      await vi.waitFor(() => expect(store.getState().seq).toBe(12));
      expect(store.getState().connection).toBe("live");
      expect(sseOpenCount).toBe(1);
      expect(store.getState().assignments?.[0]?.status).toBe("running");
      expect(
        store
          .getState()
          .syncWarnings?.some((w) => w.slice === "future.feature.upserted" && w.action === "skipped_event"),
      ).toBe(true);
      expect(
        store.getState().syncWarnings?.some((w) => w.slice === "assignment.upserted" && w.action === "sanitized"),
      ).toBe(true);

      // Dismissing sync warnings clears them cleanly without disturbing live state
      store.dismissSyncWarnings?.();
      expect(store.getState().syncWarnings).toEqual([]);
      expect(store.getState().connection).toBe("live");
    } finally {
      sse.close();
      store.dispose?.();
      warnSpy.mockRestore();
    }
  });

  it("surfaces a clean HostProtocolDecodeError (not raw Zod JSON) when snapshot core is unreadable", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => Response.json({ seq: "not-a-number", host: null }));
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", token: "tok", fetch: fetchMock });

    await expect(client.snapshot()).rejects.toBeInstanceOf(HostProtocolDecodeError);
    try {
      await client.snapshot();
    } catch (err) {
      expect(err).toBeInstanceOf(HostProtocolDecodeError);
      expect((err as Error).message).toContain("Host protocol decode failed (snapshot");
      expect((err as Error).message).not.toContain("[\n  {");
    }
  });
});
