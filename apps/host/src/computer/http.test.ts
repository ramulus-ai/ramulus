import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ComputerLivePlanRequest,
  type ComputerLivePlanResult,
  ComputerRoutes,
  type ComputerSession,
} from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { type ComputerActor, ComputerError } from "./coordinator.ts";
import type { ComputerLiveRunnerBridge } from "./live-runner.ts";

const operator: ComputerActor = { kind: "local-operator", actorId: "local-operator" };
const plan: ComputerLivePlanRequest = {
  liveRunId: "run-1",
  planId: "plan-1",
  observedFrameSeq: 4,
  expectedGeometryEpoch: 3,
  steps: [{ kind: "wait_control", role: "button", name: "Find" }],
};

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "live-plan-http-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Live plan test",
    },
    {
      adapters: [],
      probeOnStart: false,
      nativeUsage: { enabled: false },
      env: { HOME: home, RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
  cleanup.push(() => host.close());
  const { repo, computer } = host;
  const settings = computer.getSettings();
  computer.updateSettings({ ...settings, live: { ...settings.live, enabled: true } }, operator);
  const workspaceId = repo.workspaces()[0]!.id;
  const agent = (id: string, permissionMode: "auto" | "read-only" = "auto") => {
    repo.write(() =>
      repo.saveAgent({
        id,
        workspaceId,
        executor: "codex",
        title: id,
        state: "idle",
        permissionMode,
        createdAt: 1,
        updatedAt: 1,
        archived: false,
        pinned: false,
        unread: false,
        attention: null,
        forkOf: null,
        nativeRef: null,
        model: null,
        effort: null,
        parentId: null,
      }),
    );
    return `Ramulus-Agent ${host.agentAccess.issueSessionToken(id)}`;
  };
  const owner = agent("bound");
  const peer = agent("peer");
  const reader = agent("reader", "read-only");
  const session: ComputerSession = {
    id: "cs-live",
    targetId: "win:5:8",
    workspaceId,
    agentId: "bound",
    mode: "live",
    liveSubMode: "act",
    target: {
      id: "win:5:8",
      kind: "window",
      pid: 5,
      windowId: 8,
      appName: "Notes",
      label: "Notes",
      detail: null,
      displayId: null,
      spaceId: null,
      bounds: { x: 0, y: 0, width: 900, height: 600 },
      geometryEpoch: 3,
      onCurrentSpace: true,
      backgroundCapable: true,
    },
    state: "observing",
    transport: "none",
    qualityPreset: "auto",
    handoff: null,
    recordingPath: null,
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    createdAt: 1,
    updatedAt: 1,
  };
  const save = (patch: Partial<ComputerSession> = {}) =>
    repo.write(() => repo.saveComputerSession({ ...session, ...patch }));
  save();
  const status = {
    ...computer.liveRunner.getStatus(session.id),
    running: true,
    state: "listening" as const,
    effectiveProvider: "standard_agent" as const,
    liveRunId: plan.liveRunId,
  };
  const getStatus = vi.spyOn(computer.liveRunner, "getStatus").mockReturnValue(status);
  return { host, computer, session, owner, peer, reader, save, status, getStatus };
}

it("accepts only the authenticated Agent bound to the current Standard Act run and forwards its cancellation", async () => {
  const { host, computer, session, owner, peer, reader, save, status, getStatus } = fixture();
  const result: ComputerLivePlanResult = {
    completedSteps: 1,
    results: [{ kind: "wait_control", status: "matched" }],
    verificationPending: false,
  };
  const executeStandardPlan = vi.fn(
    async (_id: string, _plan: ComputerLivePlanRequest, _actor: ComputerActor, _signal?: AbortSignal) => result,
  );
  Object.assign(computer.liveRunner, { executeStandardPlan });
  const app = createApp(host, { agentSocket: true });
  const path = ComputerRoutes.livePlan(session.id);
  const post = (authorization: string, body: unknown = plan, signal?: AbortSignal) => ({
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ?? null,
  });
  const submit = (auth = owner, body: unknown = plan) => app.request(path, post(auth, body));
  expect((await createApp(host).request(path, post(`Bearer ${host.token}`))).status).toBe(403);
  expect((await submit("Ramulus-Agent invalid")).status).toBe(401);
  for (const auth of [peer, reader]) expect((await submit(auth)).status).toBe(403);
  for (const patch of [
    { steps: [] },
    { steps: Array(9).fill(plan.steps[0]) },
    { steps: [null] },
    { actor: operator },
    { observedFrameSeq: -1 },
  ]) {
    expect((await submit(owner, { ...plan, ...patch })).status).toBe(400);
  }
  expect((await submit(owner, { ...plan, liveRunId: "old" })).status).toBe(409);
  getStatus.mockReturnValueOnce({ ...status, effectiveProvider: "open_vlm" });
  expect((await submit()).status).toBe(409);
  for (const patch of [{ agentId: null }, { liveSubMode: "guide" }, { mode: "background" }] as const) {
    save(patch);
    expect((await submit()).status).toBe(403);
  }
  save({ preempted: true });
  expect((await submit()).status).toBe(409);
  expect(executeStandardPlan).not.toHaveBeenCalled();
  save();
  const controller = new AbortController();
  const response = await app.request(path, post(owner, plan, controller.signal));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  expect(executeStandardPlan).toHaveBeenCalledExactlyOnceWith(
    session.id,
    plan,
    expect.objectContaining({
      kind: "agent",
      actorId: "agent:bound",
      agentPrincipal: expect.objectContaining({ agentId: "bound" }),
    }),
    expect.any(AbortSignal),
  );
  const [, , actor, signal] = executeStandardPlan.mock.calls[0]!;
  expect(actor.liveModel).toBeUndefined();
  controller.abort();
  expect(signal?.aborted).toBe(true);
  executeStandardPlan.mockRejectedValueOnce(new ComputerError(503, "input_unknown", "No confirmation"));
  const lost = await submit();
  expect(lost.status).toBe(503);
  expect(await lost.json()).toMatchObject({ error: { code: "input_unknown" } });
});

it("limits protected plan control reads to the bound Act Agent and drops results after a change of binding", async () => {
  const { host, computer, session, owner, peer, save } = fixture();
  const ipc = host.computerIpc;
  vi.spyOn(ipc, "isConnected").mockReturnValue(true);
  vi.spyOn(ipc, "permissionsStatus").mockResolvedValue({ accessibility: true, screen_recording: true });
  vi.spyOn(ipc, "privacyBlackoutSync").mockResolvedValue({ ok: true });
  const button = { role: "AXButton", title: "Find", nx: 0.1, ny: 0.2, nw: 0.2, nh: 0.1, token: "private" };
  const raw = {
    structuredContent: { pid: 5, window_id: 8, geometryEpoch: 3, elements: [button, { ...button, isPassword: true }] },
  };
  const inspect = vi.spyOn(ipc, "agentTool").mockResolvedValue(raw);
  const bridge = Reflect.get(computer.liveRunner, "bridge") as ComputerLiveRunnerBridge;
  const read = (auth: string) => {
    const agentPrincipal = host.agentAccess.verifyHeader(auth)!;
    const actor: ComputerActor = { kind: "agent", actorId: `agent:${agentPrincipal.agentId}`, agentPrincipal };
    return bridge.getLiveControls!(session.id, actor, new AbortController().signal);
  };
  expect(await read(peer)).toBeUndefined();
  save({ liveSubMode: "guide" });
  expect(await read(owner)).toBeUndefined();
  save({ preempted: true });
  expect(await read(owner)).toBeUndefined();
  expect(inspect).not.toHaveBeenCalled();
  save();
  expect(await read(owner)).toEqual([{ role: "button", name: "Find", center: [0.2, 0.25] }]);
  inspect.mockImplementationOnce(async () => {
    save({ agentId: "peer" });
    return raw;
  });
  expect(await read(owner)).toBeUndefined();
  expect(inspect).toHaveBeenCalledTimes(2);
});
