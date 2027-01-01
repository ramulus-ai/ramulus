import {
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_STREAM_PACKET_CONTROL,
  COMPUTER_STREAM_PACKET_CURSOR_POSE,
  COMPUTER_STREAM_PACKET_MEDIA,
  type ComputerControlEnvelope,
  type ComputerInputAction,
  type ComputerModifierKey,
  ComputerRoutes,
  type ComputerSession,
  ComputerSettings,
  type ComputerTarget,
  DEFAULT_COMPUTER_SETTINGS,
  decodeComputerStreamPacket,
  encodeComputerFrameHeader,
  encodeComputerStreamPacket,
  encodeCursorPoseBinary,
} from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createComputerClient } from "./computer-client.ts";
import { createHostClient } from "./host-client.ts";
import { applyEvent, createHostStore } from "./store.ts";

const target: ComputerTarget = {
  id: "win:1:2",
  kind: "window",
  label: "Demo App",
  detail: null,
  appName: "Demo",
  pid: 1,
  windowId: 2,
  displayId: null,
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  spaceId: null,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 3,
};

const session: ComputerSession = {
  id: "cs-1",
  targetId: target.id,
  target,
  workspaceId: null,
  agentId: null,
  state: "observing",
  controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
  transport: "none",
  qualityPreset: "auto",
  recordingPath: null,
  handoff: null,
  createdAt: 100,
  updatedAt: 100,
};

function makeMediaPacket(seq: number, epoch: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65]);
  const header = encodeComputerFrameHeader({
    codec: "h264_annexb",
    flags: COMPUTER_FRAME_FLAG_KEYFRAME,
    frameSeq: seq,
    geometryEpoch: epoch,
    width: 1280,
    height: 800,
    payloadLen: payload.byteLength,
    captureTsUs: 123_456,
  });
  const combined = new Uint8Array(header.byteLength + payload.byteLength);
  combined.set(header, 0);
  combined.set(payload, header.byteLength);
  return encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_MEDIA, combined);
}

describe("ComputerClient REST & stream negotiation", () => {
  it("validates Live plan anchors locally and reports a lost acknowledgement without replay", async () => {
    const plan = {
      liveRunId: "live-run",
      planId: "plan-1",
      observedFrameSeq: 9,
      expectedGeometryEpoch: 3,
      steps: [{ kind: "pointer_move", nx: 0.5, ny: 0.2 }],
    };
    const result = {
      completedSteps: 1,
      results: [{ kind: "pointer_move", status: "sent" }],
      verificationPending: true,
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(result))
      .mockRejectedValueOnce(new TypeError("connection lost"))
      .mockResolvedValueOnce(Response.json({ ...result, completedSteps: 2 }));
    const client = createComputerClient({ baseUrl: "http://localhost", request });
    for (const invalid of [{ observedFrameSeq: -1 }, { expectedGeometryEpoch: 0.5 }, { steps: [] }])
      await expect(client.executeLivePlan!("cs-1", { ...plan, ...invalid })).rejects.toThrow();
    await expect(client.executeLivePlan!("cs-1", plan, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(request).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    await expect(client.executeLivePlan!("cs/1", plan, signal)).resolves.toEqual(result);
    expect(request).toHaveBeenCalledWith(
      "/api/computer/sessions/cs%2F1/input/live-plan",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(plan),
        signal,
        retry: false,
      }),
    );
    for (const expected of [2, 3]) {
      await expect(client.executeLivePlan!("cs-1", plan)).rejects.toMatchObject({
        code: "outcome_unknown",
        detail: { sessionId: "cs-1", liveRunId: "live-run", planId: "plan-1" },
      });
      expect(request).toHaveBeenCalledTimes(expected);
    }
  });

  it("preserves Linux startup blockers and accepts older Hosts without them", async () => {
    const unavailable = {
      ready: false,
      status: "unavailable",
      version: null,
      message: null,
      connected: false,
      platform: "linux",
      arch: "arm64",
      encoders: [],
      capabilities: { pointerShape: false, backgroundInput: false },
      activeSessions: 0,
    };
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path) =>
        Response.json(path === ComputerRoutes.status ? unavailable : { ...unavailable, startupBlocker: "no-display" }),
    });
    expect((await client.status()).startupBlocker).toBeUndefined();
    expect((await client.status(undefined, { fresh: true })).startupBlocker).toBe("no-display");
    const pending = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async () => Response.json({ ...unavailable, starting: true }),
    });
    expect((await pending.status()).starting).toBe(true);
  });

  it("covers REST endpoints: targets, sessions, lease, inspect, act, batch, script, wait, handoff, record, settings", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path, init) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url: path, method: init?.method ?? "GET", body });
        if (path.startsWith("/api/computer/status")) {
          return Response.json({
            ready: false,
            status: "permissions-required",
            version: "0.2.0",
            message: "Restart required",
            connected: true,
            platform: "darwin",
            arch: "arm64",
            encoders: ["videotoolbox"],
            capabilities: {
              virtualDisplay: true,
              pointerShape: true,
              backgroundInput: true,
              studioApplicationAudio: true,
              protectedRecording: true,
              scopedVisionFrames: true,
              media: {
                rustWebrtc: true,
                hevcWebrtc: true,
                opusAudio: true,
                directWs: true,
                browserMedia: true,
                inputFastPath: true,
                relayMux: true,
              },
            },
            permissions: { accessibility: true, screenRecording: true, restartRequired: true },
            activeSessions: 0,
          });
        }
        if (path.startsWith("/api/computer/targets")) return Response.json([target]);
        if (path === "/api/computer/sessions" && init?.method === "POST") return Response.json(session);
        if (path.split("?")[0] === "/api/computer/sessions/cs-1/lease") {
          return Response.json({
            id: "lease-1",
            sessionId: "cs-1",
            holderKind: "human",
            holderId: "local-operator",
            expiresAt: Date.now() + 60_000,
          });
        }
        if (path === "/api/computer/sessions/cs-1/inspect") {
          return Response.json({
            sessionId: "cs-1",
            targetId: target.id,
            geometryEpoch: 3,
            revision: 1,
            appName: "Demo",
            elements: [],
          });
        }
        if (path === "/api/computer/sessions/cs-1/act") return Response.json({ status: "confirmed" });
        if (path === "/api/computer/sessions/cs-1/batch") {
          return Response.json({ sessionId: "cs-1", completedSteps: 1, totalSteps: 1, geometryEpoch: 3 });
        }
        if (path === "/api/computer/sessions/cs-1/script") return Response.json({ sessionId: "cs-1", ok: true });
        if (path === "/api/computer/sessions/cs-1/wait") {
          return Response.json({ matched: true, geometryEpoch: 3, elapsedMs: 12 });
        }
        if (path === "/api/computer/sessions/cs-1/handoff") {
          return Response.json({
            handoffId: "h-1",
            agentId: "a-1",
            reason: "Captcha",
            kind: "captcha",
            status: "waiting",
            requestedAt: 200,
            resolvedAt: null,
            resolutionNote: null,
          });
        }
        if (path === "/api/computer/sessions/cs-1/handoff/resume") {
          return Response.json({ ...session, state: "observing" });
        }
        if (path === "/api/computer/sessions/cs-1/record") {
          return Response.json({
            sessionId: "cs-1",
            recording: body.action !== "stop",
            path: "/tmp/rec.mp4",
            ...(body.action === "stop" && {
              video: {
                width: 2560,
                height: 1440,
                targetFps: 120,
                codec: "hevc",
                quality: "high",
                targetBitrate: 61_931_520,
                sourceFrames: 237,
                frames: 237,
                averageFps: 118.5,
                droppedFrames: 0,
              },
            }),
          });
        }
        if (path === "/api/computer/settings") return Response.json(DEFAULT_COMPUTER_SETTINGS);
        if (path === "/api/computer/sessions/cs-1/emergency-stop") return Response.json({ stoppedCount: 1 });
        return new Response(null, { status: 204 });
      },
    });

    const freshStatus = await client.status(undefined, { fresh: true });
    expect(freshStatus.permissions?.restartRequired).toBe(true);
    expect(calls.some((c) => c.url === "/api/computer/status?fresh=1")).toBe(true);
    expect(await client.listTargets({ app: "Demo" })).toEqual([target]);
    expect(freshStatus.capabilities).not.toHaveProperty("virtualDisplay");
    expect(freshStatus.capabilities.studioApplicationAudio).toBe(true);
    expect(freshStatus.capabilities.protectedRecording).toBe(true);
    expect(freshStatus.capabilities.scopedVisionFrames).toBe(true);
    expect(freshStatus.capabilities.media?.directWs).toBe(true);
    await expect(client.openSession("virtual:new")).rejects.toThrow();
    await expect(client.openSession(target.id, { createVirtualDisplay: {} } as never)).rejects.toThrow();
    expect(calls.some((call) => call.url === "/api/computer/sessions")).toBe(false);
    expect((await client.openSession(target.id)).id).toBe("cs-1");
    expect((await client.takeControl("cs-1")).id).toBe("lease-1");
    expect(calls.at(-1)?.url).toBe("/api/computer/sessions/cs-1/lease");
    await client.takeControl("cs-1", undefined, { liveGesture: true });
    expect(calls.at(-1)?.url).toBe("/api/computer/sessions/cs-1/lease?liveGesture=1");
    expect((await client.inspect("cs-1", { screenshot: "none" })).revision).toBe(1);
    expect((await client.act("cs-1", { token: "el-1", op: "click" })).status).toBe("confirmed");
    expect((await client.batch("cs-1", [{ op: "click", token: "el-1" }])).completedSteps).toBe(1);
    expect((await client.script("cs-1", "return 1")).ok).toBe(true);
    expect((await client.wait("cs-1", { until: "change" })).matched).toBe(true);
    expect((await client.handoff("cs-1", { reason: "Captcha", kind: "captcha" })).status).toBe("waiting");
    expect((await client.resumeHandoff("cs-1")).state).toBe("observing");
    expect((await client.recordStart("cs-1")).recording).toBe(true);
    expect(calls.at(-1)?.body).toEqual({ action: "start" });
    expect((await client.recordStop("cs-1")).recording).toBe(false);
    const options = { fps: 120, quality: "high", codec: "hevc", outputPath: "/tmp/rec.mp4" } as const;
    expect((await client.recordStart("cs-1", options)).recording).toBe(true);
    expect(calls.at(-1)?.body).toEqual({ action: "startConfigured", ...options });
    expect((await client.recordStop("cs-1")).video).toMatchObject({ targetFps: 120, averageFps: 118.5 });
    expect(calls.at(-1)?.body).toEqual({ action: "stop" });
    expect(ComputerSettings.parse(await client.getSettings())).toEqual(DEFAULT_COMPUTER_SETTINGS);
    expect((await client.emergencyStop("cs-1", "stop")).stoppedCount).toBe(1);
    await client.releaseControl("cs-1", "lease-1");
    await client.closeSession("cs-1");
    expect(calls.some((c) => c.url === "/api/computer/targets?app=Demo")).toBe(true);
  });

  it.each([
    { shutdown: "daemon_shutdown", code: 4403, reason: "Device grant revoked" },
    { shutdown: "Host shutting down", code: 1001, reason: "Computer session closed" },
  ])(
    "keeps a responsive viewer across lost probes and recovers from $shutdown but respects $reason",
    async ({ shutdown, code, reason }) => {
      vi.useFakeTimers();
      const sockets: ViewerSocket[] = [];
      class ViewerSocket extends EventTarget {
        readyState = 1;
        send = vi.fn();
        close = vi.fn();
        constructor() {
          super();
          sockets.push(this);
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        receive(data: Uint8Array | string) {
          this.dispatchEvent(new MessageEvent("message", { data }));
        }
      }
      const client = createComputerClient({
        baseUrl: "http://127.0.0.1:4317",
        request: async () => Response.json({ ticket: "ticket", expiresAt: Date.now() + 30_000, wsPath: "/stream" }),
      });
      const onClose = vi.fn();
      const onTerminalError = vi.fn();
      const conn = client.connectStream(
        "cs-1",
        { onFrame: vi.fn(), onClose, onTerminalError },
        {
          WebSocketImpl: ViewerSocket as unknown as typeof WebSocket,
        },
      );
      try {
        await vi.advanceTimersByTimeAsync(0);
        const ws = sockets[0]!;
        ws.receive(JSON.stringify({ type: "stream.pong", id: 1 }));
        expect(conn.rttMs).not.toBeNull();
        await vi.advanceTimersByTimeAsync(3000);
        for (let seq = 1; seq <= 3; seq++) {
          ws.receive(makeMediaPacket(seq, 1));
          await vi.advanceTimersByTimeAsync(3000);
        }
        expect(conn.rttMs).toBeNull();
        expect(ws.close).not.toHaveBeenCalled();
        // An idle window still sends pipeline reports even without new pixels.
        ws.receive(
          JSON.stringify({
            type: "stream.stats",
            fps: 0,
            encodeUs: 0,
            bitrateBps: 0,
            geometryEpoch: 1,
            droppedFrames: 0,
            idlePaused: false,
          }),
        );
        await vi.advanceTimersByTimeAsync(3000);
        ws.receive("invalid");
        await vi.advanceTimersByTimeAsync(3000);
        expect(onClose).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3000);
        expect(onClose).toHaveBeenCalledExactlyOnceWith("probe_timeout");
        expect(ws.close).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(150);
        expect(sockets).toHaveLength(2);
        sockets[1]!.dispatchEvent(Object.assign(new Event("close"), { code: 1001, reason: shutdown }));
        await vi.advanceTimersByTimeAsync(1_500);
        expect(sockets).toHaveLength(3);
        expect(onTerminalError).not.toHaveBeenCalled();
        sockets[2]!.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onTerminalError).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining(code === 4403 ? { message: reason, status: 403 } : { message: reason }),
        );
        expect(sockets).toHaveLength(3);
      } finally {
        conn.close();
        vi.useRealTimers();
      }
    },
  );

  it("recovers a failed input uplink even with live video without repeating the action", async () => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    const sent: number[] = [];
    class Socket extends EventTarget {
      readyState = 1;
      constructor() {
        super();
        sockets.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(packet: Uint8Array) {
        const wrapped = decodeComputerStreamPacket(packet);
        const value = wrapped && JSON.parse(new TextDecoder().decode(wrapped.payload));
        if (value?.type === "input") sent.push(value.seq);
      }
      close() {
        this.readyState = 3;
      }
    }
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async () => Response.json({ ticket: "ticket", expiresAt: Date.now() + 30_000, wsPath: "/stream" }),
    });
    const stream = client.connectStream(
      "cs",
      { onFrame: vi.fn() },
      { WebSocketImpl: Socket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      const result = stream.sendControl({
        type: "input",
        seq: 1,
        leaseId: "lease",
        action: { kind: "key_press", key: "a" },
      });
      const failure = expect(result).rejects.toMatchObject({ code: "input_unknown" });
      for (let seq = 1; seq <= 6; seq++) {
        sockets[0]!.dispatchEvent(new MessageEvent("message", { data: makeMediaPacket(seq, 1) }));
        await vi.advanceTimersByTimeAsync(1000);
      }
      await failure;
      expect(sockets).toHaveLength(2);
      expect(sent).toEqual([1]);
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  });

  it("negotiates Path A Binary WS on loopback via single-use stream-ticket and decodes binary packets", async () => {
    const sent: Uint8Array[] = [];
    class FakeWebSocket extends EventTarget {
      static OPEN = 1;
      bufferedAmount = 0;
      readyState = 1;
      binaryType = "arraybuffer";
      url: string;
      protocols: string | string[] | undefined;
      constructor(url: string, protocols?: string | string[]) {
        super();
        this.url = url;
        this.protocols = protocols;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(data: Uint8Array) {
        sent.push(data);
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event("close"));
      }
      emitMessage(data: Uint8Array) {
        this.dispatchEvent(
          new MessageEvent("message", { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) }),
        );
      }
    }

    let createdWs!: FakeWebSocket;
    class CapturingWs extends FakeWebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        createdWs = this;
      }
    }

    const rtc = vi.fn();
    let changeRoute!: () => void;
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      getDirectBaseUrl: () => "http://127.0.0.1:4317",
      onRouteChange: (change) => {
        changeRoute = change;
      },
      request: async (path) => {
        if (path === "/api/computer/sessions/cs-1/stream-ticket") {
          return Response.json({
            ticket: "tok-123",
            expiresAt: Date.now() + 30_000,
            wsPath: "/api/computer/sessions/cs-1/stream",
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const frames: number[] = [];
    const epochs: number[] = [];
    const poses: number[] = [];
    const controls: ComputerControlEnvelope[] = [];
    const transports: string[] = [];
    const rtts: (number | null)[] = [];

    const conn = client.connectStream(
      "cs-1",
      {
        onFrame: (f) => frames.push(f.meta.frameSeq),
        onGeometryEpoch: (e) => epochs.push(e),
        onPose: (p) => poses.push(p.seq),
        onControl: (c) => controls.push(c),
        onRttChange: (rtt) => rtts.push(rtt),
        onTransportChange: (t) => transports.push(t),
      },
      {
        WebSocketImpl: CapturingWs as unknown as typeof WebSocket,
        RTCPeerConnectionImpl: rtc as unknown as typeof RTCPeerConnection,
        reconnect: false,
      },
    );

    await vi.waitFor(() => expect(transports).toEqual(["local_ws"]));
    expect(rtc).not.toHaveBeenCalled();
    expect(createdWs.protocols).toEqual(["ramulus-computer-v2", "ramulus-stream-ticket.tok-123"]);
    const sendReply = (env: ComputerControlEnvelope) =>
      createdWs.emitMessage(
        encodeComputerStreamPacket(COMPUTER_STREAM_PACKET_CONTROL, new TextEncoder().encode(JSON.stringify(env))),
      );
    const probe = decodeComputerStreamPacket(sent[0]!);
    expect(JSON.parse(new TextDecoder().decode(probe?.payload))).toEqual({ type: "stream.ping", id: 1 });
    sendReply({ type: "stream.pong", id: 0 });
    expect(conn.rttMs).toBeNull();
    sendReply({ type: "stream.pong", id: 1 });
    const rtt = conn.rttMs;
    expect(rtt).toBeGreaterThanOrEqual(0);
    sendReply({
      type: "cursor.hit_result",
      reqId: 10,
      shape: "default",
      role: "",
      elementRect: null,
      interactive: false,
    });
    expect(rtts).toEqual([rtt]);
    controls.length = 0;
    createdWs.emitMessage(
      encodeComputerStreamPacket(
        COMPUTER_STREAM_PACKET_CONTROL,
        new TextEncoder().encode(JSON.stringify({ type: "live.future.unknown" })),
      ),
    );
    sendReply({ type: "live.status.changed" });
    expect(controls).toEqual([{ type: "live.status.changed" }]);
    controls.length = 0;

    createdWs.emitMessage(makeMediaPacket(1, 7));
    createdWs.emitMessage(
      encodeComputerStreamPacket(
        COMPUTER_STREAM_PACKET_CURSOR_POSE,
        encodeCursorPoseBinary({ actorIndex: 0, nx: 0.5, ny: 0.5, rotationRad: 0.1, action: "move", seq: 42 }),
      ),
    );
    createdWs.emitMessage(
      encodeComputerStreamPacket(
        COMPUTER_STREAM_PACKET_CONTROL,
        new TextEncoder().encode(
          JSON.stringify({
            type: "stream.stats",
            fps: 60,
            encodeUs: 1200,
            bitrateBps: 4_000_000,
            geometryEpoch: 7,
            droppedFrames: 0,
            idlePaused: false,
            pipeline: { captureFps: 120, submittedFps: 120, encodedFps: 119, encodeLatencyUs: 2600 },
          }),
        ),
      ),
    );

    expect(frames).toEqual([1]);
    expect(epochs).toEqual([7]);
    expect(poses).toEqual([42]);
    expect(controls[0]).toMatchObject({
      type: "stream.stats",
      pipeline: { captureFps: 120, submittedFps: 120, encodedFps: 119, encodeLatencyUs: 2600 },
    });

    await conn.requestIdr("loss");
    conn.sendPose({ actorIndex: 1, nx: 0.25, ny: 0.75, rotationRad: 0, action: "click", seq: 9 });
    expect(sent).toHaveLength(4);

    const heldMove = conn.sendControl({
      type: "input",
      seq: 1,
      leaseId: "lease-1",
      action: { kind: "pointer_move", nx: 0.1, ny: 0.3, geometryEpoch: 7 },
    });
    const obsoleteMove = conn.sendControl({
      type: "input",
      seq: 2,
      leaseId: "lease-1",
      action: { kind: "pointer_move", nx: 0.2, ny: 0.3, geometryEpoch: 7 },
    });
    const latestMove = conn.sendControl({
      type: "input",
      seq: 3,
      leaseId: "lease-1",
      action: { kind: "pointer_move", nx: 0.3, ny: 0.3, geometryEpoch: 7 },
    });
    const click = conn.sendControl({
      type: "input",
      seq: 4,
      leaseId: "lease-1",
      action: { kind: "click", nx: 0.4, ny: 0.3, geometryEpoch: 7 },
    });
    const rejectClick = expect(click).rejects.toMatchObject({ code: "stale_epoch" });
    const reply = (seq: number, outcome: { ok: true } | { ok: false; code: string; message: string }) =>
      sendReply({ type: "input.result", seq, outcome });
    const sentInputs = () =>
      sent
        .map((buf) => decodeComputerStreamPacket(buf))
        .filter((packet) => packet !== null)
        .filter((packet) => packet.packetType === COMPUTER_STREAM_PACKET_CONTROL)
        .map((packet) => JSON.parse(new TextDecoder().decode(packet.payload)) as Record<string, unknown>)
        .filter((env) => env.type === "input");
    const sentInputSeq = () => sentInputs().at(-1)?.seq;
    // Bounded pipelining: heldMove(1) occupies the 1 pointer_move slot, obsoleteMove(2) and
    // latestMove(3) coalesce and are superseded by click(4), while click(4) pipelines immediately
    // without waiting a full RTT behind hover(1).
    expect(sentInputs().map((e) => e.seq)).toEqual([1, 4]);
    expect(sentInputs()[0]).toMatchObject({
      preserveHostPointer: true,
    });
    const refusedHover = expect(heldMove).rejects.toMatchObject({ code: "background_unavailable" });
    reply(1, { ok: false, code: "background_unavailable", message: "Hover was refused" });
    await Promise.all([refusedHover, obsoleteMove, latestMove]);
    expect(sentInputSeq()).toBe(4);
    reply(4, { ok: false, code: "stale_epoch", message: "The selected target changed size" });
    await rejectClick;

    const queue = (seq: number, action: ComputerInputAction) =>
      conn.sendControl({ type: "input", seq, leaseId: "lease-2", action });
    const key = queue(5, { kind: "key_press", key: "a" });
    const hoverBeforeDrag = queue(6, { kind: "pointer_move", nx: 0.2, ny: 0.3, geometryEpoch: 7 });
    const drag = queue(7, { kind: "drag", fromNx: 0.35, fromNy: 0.3, toNx: 0.6, toNy: 0.5, geometryEpoch: 7 });
    const wheel = (seq: number, nx: number, dy: number, modifiers?: ComputerModifierKey[]) =>
      queue(seq, { kind: "wheel", nx, ny: 0.3, dx: 0, dy, geometryEpoch: 7, ...(modifiers ? { modifiers } : {}) });
    const scroll = [
      wheel(8, 0.2, 80),
      wheel(9, 0.2, 160),
      wheel(10, 0.2, 160),
      wheel(11, 0.6, 80),
      wheel(12, 0.6, -80),
      wheel(13, 0.6, -80, ["ctrl"]),
    ];
    // key(5), hover(6), drag(7), and first wheel(8) pipeline in 1 RTT; wheels 9+10 coalesce while wheel(8) is in flight.
    expect(
      sentInputs()
        .slice(-4)
        .map((e) => e.seq),
    ).toEqual([5, 6, 7, 8]);
    reply(5, { ok: true });
    reply(6, { ok: true });
    reply(7, { ok: true });
    await Promise.all([key, hoverBeforeDrag, drag]);
    reply(8, { ok: true });
    for (const [seq, action] of [
      [10, { kind: "wheel", nx: 0.2, dy: 320 }],
      [11, { kind: "wheel", nx: 0.6, dy: 80 }],
      [12, { kind: "wheel", nx: 0.6, dy: -80 }],
      [13, { kind: "wheel", nx: 0.6, dy: -80, modifiers: ["ctrl"] }],
    ] as const) {
      await vi.waitFor(() => expect(sentInputSeq()).toBe(seq));
      expect(sentInputs().at(-1)?.action).toMatchObject(action);
      reply(seq, { ok: true });
    }
    await Promise.all(scroll);

    // A final movement is necessary for drag selection. Keep it in order with
    // the release even when the earlier movement is still awaiting a reply.
    const point = { nx: 0.3, ny: 0.4, geometryEpoch: 7 };
    const motion = [
      queue(14, { kind: "pointer_down", button: "left", ...point }),
      queue(15, { kind: "pointer_move", ...point, nx: 0.4 }),
      queue(16, { kind: "pointer_move", ...point, nx: 0.5 }),
      queue(17, { kind: "pointer_up", button: "left", ...point, nx: 0.5 }),
      wheel(18, 0.3, 40),
      wheel(19, 0.3, 80),
      wheel(20, 0.3, 20),
      queue(21, { kind: "click", ...point }),
    ];
    const flushed = sentInputs().filter((input) => Number(input.seq) >= 14);
    expect(flushed.map((input) => input.seq)).toEqual([14, 15, 16, 17, 18, 20, 21]);
    expect(flushed.at(-2)?.action).toMatchObject({ kind: "wheel", dy: 100 });
    for (const input of flushed) reply(Number(input.seq), { ok: true });
    await Promise.all(motion);
    const channel = { liveRunId: "live", channelId: "mic" };
    const sendAudio = () => conn.sendControl({ ...channel, type: "live.audio.input", seq: 0, pcm16: "AAA=" });
    const before = sent.length;
    createdWs.bufferedAmount = 16 * 1024;
    await expect(sendAudio()).rejects.toThrow("Live audio send buffer is full");
    expect(sent).toHaveLength(before);
    await conn.sendControl({ ...channel, type: "live.audio.close" });
    expect(sent).toHaveLength(before + 1);
    createdWs.bufferedAmount = 0;
    const original = createdWs;
    const down = queue(22, { kind: "pointer_down", button: "left", ...point });
    const up = queue(23, { kind: "pointer_up", button: "left", ...point });
    changeRoute();
    reply(23, { ok: true });
    await up;
    expect(original.readyState).toBe(1);
    reply(22, { ok: true });
    await down;
    await vi.waitFor(() => expect(createdWs).not.toBe(original));
    conn.close();
    expect(rtts).toEqual([rtt, null]);
  });

  it("uses Path C Relay ABR chunked HTTP stream when on relay origin or relay_abr lock", async () => {
    const packet1 = makeMediaPacket(10, 4);
    const packet2 = encodeComputerStreamPacket(
      COMPUTER_STREAM_PACKET_CURSOR_POSE,
      encodeCursorPoseBinary({ actorIndex: 2, nx: 0.1, ny: 0.9, rotationRad: 0, action: "idle", seq: 11 }),
    );
    const combined = new Uint8Array(packet1.byteLength + packet2.byteLength);
    combined.set(packet1, 0);
    combined.set(packet2, packet1.byteLength);

    const postedControls: unknown[] = [];
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path, init) => {
        if (path === "/api/computer/sessions/cs-1/stream-http") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Split across arbitrary chunk boundaries to verify framing reassembly
              controller.enqueue(combined.subarray(0, 17));
              controller.enqueue(combined.subarray(17));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (path === "/api/computer/sessions/cs-1/control") {
          postedControls.push(JSON.parse(String(init?.body)));
          return Response.json({
            type: "cursor.hit_result",
            reqId: 1,
            shape: "pointer",
            role: "AXButton",
            elementRect: null,
            interactive: true,
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const frames: number[] = [];
    const poses: number[] = [];
    const transports: string[] = [];
    const conn = client.connectStream(
      "cs-1",
      {
        onFrame: (f) => frames.push(f.meta.frameSeq),
        onPose: (p) => poses.push(p.seq),
        onTransportChange: (t) => transports.push(t),
      },
      { reconnect: false },
    );

    await vi.waitFor(() => expect(frames).toEqual([10]));
    expect(transports).toEqual(["relay_abr"]);
    expect(poses).toEqual([11]);
    await conn.sendControl({ type: "cursor.hit_test", reqId: 1, nx: 0.5, ny: 0.5, geometryEpoch: 4 });
    expect(postedControls).toEqual([
      { type: "stream.ping", id: 1 },
      { type: "stream.request_idr", reason: "reconnect" },
      { type: "cursor.hit_test", reqId: 1, nx: 0.5, ny: 0.5, geometryEpoch: 4 },
    ]);
    conn.close();
  });

  it("orders viewer opt-ins per HTTP stream and skips Hosts without a viewer ID", async () => {
    const viewerId = "63bf3910-ea24-484e-bae3-0484cb8723e0";
    const controls: ComputerControlEnvelope[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) {
          return new Response(new ReadableStream(), {
            headers: path.includes("legacy") ? {} : { "x-ramulus-viewer-id": viewerId },
          });
        }
        const envelope = JSON.parse(String(init?.body));
        if (envelope.type === "overlay.viewer") {
          controls.push(envelope);
          if (controls.length === 1) await first;
        }
        return Response.json({ ok: true });
      },
    });
    const transport = vi.fn();
    const open = (id: string) =>
      client.connectStream(id, { onFrame: vi.fn(), onTransportChange: transport }, { transportLock: "relay_abr" });
    const conn = open("current");
    const legacy = open("legacy");
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
    const show = { type: "overlay.viewer" as const, active: true, geometryEpoch: 1 };
    const hide = { ...show, active: false };
    await legacy.sendControl(show);
    const pending = [conn.sendControl(show), conn.sendControl(hide)];
    await vi.waitFor(() => expect(controls).toEqual([{ ...show, viewerId }]));
    release();
    await Promise.all(pending);
    expect(controls).toEqual([
      { ...show, viewerId },
      { ...hide, viewerId },
    ]);
    conn.close();
    legacy.close();
  });

  it("cancels a stalled HTTP reader at the read deadline", async () => {
    const cancel = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path) =>
        path.endsWith("/stream-http")
          ? new Response(new ReadableStream<Uint8Array>({ cancel }))
          : Response.json({ ok: true }),
    });
    const conn = client.connectStream(
      "cs-1",
      { onError, onClose, onFrame: vi.fn() },
      { transportLock: "relay_abr", reconnect: false, readTimeoutMs: 30 },
    );
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error("Computer relay stream read timed out")));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledExactlyOnceWith("disconnected");
      expect(conn.transport).toBeNull();
    } finally {
      conn.close();
    }
  });

  it.each(["ice", "missing track", "stalled frame", "hung decoder", "control", "decoder", "codec"])(
    "falls back to binary WS when remote WebRTC fails at %s",
    async (failure) => {
      const disposed = vi.fn();
      const onTrack = vi.fn();
      const prepareVideoTrack = vi.fn(async (_track: MediaStreamTrack, signal: AbortSignal) => {
        if (failure === "decoder") throw new Error("Decoder failed");
        if (failure === "hung decoder") return new Promise<void>(() => {});
        if (failure === "control") return;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      class FailingRtc extends EventTarget {
        iceConnectionState = "checking";
        connectionState = "connecting";
        addTransceiver() {}
        createDataChannel() {
          return Object.assign(new EventTarget(), {
            readyState: failure === "control" ? "connecting" : "open",
            send: vi.fn(),
            close: vi.fn(),
          });
        }
        async createOffer() {
          return { type: "offer" as const, sdp: "v=0" };
        }
        async setLocalDescription() {}
        async setRemoteDescription() {
          setTimeout(() => {
            if (failure !== "missing track")
              this.dispatchEvent(Object.assign(new Event("track"), { track: { kind: "video" } }));
            this.iceConnectionState = failure === "ice" ? "failed" : "connected";
            this.dispatchEvent(new Event("iceconnectionstatechange"));
          }, 5);
        }
        async addIceCandidate() {}
        close = disposed;
      }

      class FallbackWs extends EventTarget {
        readyState = 1;
        binaryType = "arraybuffer";
        constructor() {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send() {}
        close() {}
      }

      const client = createComputerClient({
        baseUrl: "https://remote.lan.example:4317",
        request: async (path) => {
          if (path.endsWith("/webrtc/offer")) {
            if (failure === "codec") throw Object.assign(new Error("No H.264"), { status: 409 });
            return Response.json({ peerId: "p1", type: "answer", sdp: "v=0" });
          }
          if (path.endsWith("/stream-ticket")) {
            return Response.json({
              ticket: "ws-fallback",
              expiresAt: Date.now() + 30_000,
              wsPath: "/api/computer/sessions/cs-1/stream",
            });
          }
          return new Response(null, { status: 404 });
        },
      });

      const transports: string[] = [];
      const conn = client.connectStream(
        "cs-1",
        {
          onFrame: () => {},
          onTrack,
          onTransportChange: (t) => transports.push(t),
        },
        {
          RTCPeerConnectionImpl: FailingRtc as unknown as typeof RTCPeerConnection,
          WebSocketImpl: FallbackWs as unknown as typeof WebSocket,
          prepareVideoTrack,
          iceBudgetMs: 100,
          reconnect: false,
        },
      );

      await vi.waitFor(() => expect(transports).toEqual(["local_ws"]));
      expect(disposed).toHaveBeenCalledOnce();
      expect(onTrack).not.toHaveBeenCalled();
      if (failure === "stalled frame") expect(prepareVideoTrack.mock.calls[0]?.[1].aborted).toBe(true);
      conn.close();
    },
  );

  it.each(["https://remote.lan.example", "http://127.0.0.1"])(
    "stops negotiation after a rejected viewer grant on %s",
    async (baseUrl) => {
      const denied = Object.assign(new Error("Access denied"), { status: 403 });
      const request = vi.fn(async () => {
        throw denied;
      });
      class Peer extends EventTarget {
        addTransceiver() {}
        createDataChannel() {
          return Object.assign(new EventTarget(), { close: vi.fn() });
        }
        async createOffer() {
          return { type: "offer", sdp: "v=0" };
        }
        async setLocalDescription() {}
        close() {}
      }
      const onTerminalError = vi.fn();
      const conn = createComputerClient({ baseUrl, request }).connectStream(
        "cs-1",
        { onFrame: vi.fn(), onTerminalError },
        {
          preferVideoTrack: baseUrl.startsWith("https"),
          RTCPeerConnectionImpl: Peer as unknown as typeof RTCPeerConnection,
          WebSocketImpl: EventTarget as unknown as typeof WebSocket,
        },
      );
      try {
        await vi.waitFor(() => expect(onTerminalError).toHaveBeenCalledWith(denied));
        expect(request).toHaveBeenCalledOnce();
      } finally {
        conn.close();
      }
    },
  );

  it("cleans up RTCPeerConnection on offer error, honors abort during WS open, runs teardown when reconnect=false, and throttles relay sendPose", async () => {
    let pcClosed = 0;
    let wsClosed = 0;
    class AbortedRtc extends EventTarget {
      iceConnectionState = "new";
      connectionState = "new";
      addTransceiver() {}
      createDataChannel() {
        return {
          binaryType: "arraybuffer",
          readyState: "connecting",
          addEventListener() {},
          removeEventListener() {},
          close() {},
        } as unknown as RTCDataChannel;
      }
      async createOffer() {
        return { type: "offer" as const, sdp: "v=0" };
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      async addIceCandidate() {}
      close() {
        pcClosed++;
      }
    }

    class HangingWs extends EventTarget {
      readyState = 0;
      binaryType = "arraybuffer";
      send() {}
      close() {
        wsClosed++;
      }
    }

    // 1. WebRTC offer failure must dispose RTCPeerConnection without unhandled rejection.
    const rtcClient = createComputerClient({
      baseUrl: "https://remote.lan.example:4317",
      request: async () => new Response("boom", { status: 500 }),
    });
    const errors: Error[] = [];
    const rtcConn = rtcClient.connectStream(
      "cs-1",
      { onFrame: () => {}, onError: (e) => errors.push(e) },
      {
        transportLock: "webrtc",
        RTCPeerConnectionImpl: AbortedRtc as unknown as typeof RTCPeerConnection,
        iceBudgetMs: 50,
        reconnect: false,
      },
    );
    await vi.waitFor(() => expect(pcClosed).toBe(1));
    expect(errors.length).toBeGreaterThanOrEqual(1);
    rtcConn.close();

    // 2. Local WS open wait honors close()/abort immediately.
    const wsClient = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async () =>
        Response.json({
          ticket: "t1",
          expiresAt: Date.now() + 30_000,
          wsPath: "/api/computer/sessions/cs-1/stream",
        }),
    });
    const wsConn = wsClient.connectStream(
      "cs-1",
      { onFrame: () => {} },
      { transportLock: "local_ws", WebSocketImpl: HangingWs as unknown as typeof WebSocket, reconnect: false },
    );
    await new Promise((r) => setTimeout(r, 10));
    wsConn.close();
    expect(wsClosed).toBeGreaterThanOrEqual(1);

    // 3. Relay ABR sendPose throttles rapid bursts (latest-wins ~20Hz) instead of posting every call.
    const poseSeqs: number[] = [];
    let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const relayClient = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                streamCtrl = c;
              },
            }),
            { status: 200, headers: { "content-type": "application/octet-stream" } },
          );
        }
        const body = JSON.parse(String(init?.body));
        if (body.type === "cursor.pose") poseSeqs.push(body.seq);
        return Response.json({ ok: true });
      },
    });
    let ready = false;
    const relayConn = relayClient.connectStream(
      "cs-1",
      { onFrame: () => {}, onTransportChange: () => (ready = true) },
      { transportLock: "relay_abr", reconnect: false },
    );
    await vi.waitFor(() => expect(ready).toBe(true));
    for (let i = 1; i <= 15; i++) {
      relayConn.sendPose({ actorIndex: 0, nx: i / 15, ny: 0.5, rotationRad: 0, action: "move", seq: i });
    }
    // Immediate first send + one trailing latest-wins send after ~50ms -> <= 2 POSTs instead of 15!
    await vi.waitFor(() => expect(poseSeqs.at(-1)).toBe(15));
    expect(poseSeqs.length).toBeLessThanOrEqual(2);
    expect(poseSeqs[0]).toBe(1);
    streamCtrl.close();
    relayConn.close();
  });
});

describe("HostStore computer projection", () => {
  it("hydrates snapshot and applies all 4 computer.* durable HostEvents", () => {
    const state0 = createHostStore(createHostClient({ baseUrl: "http://host" })).getState();
    expect(state0.computerSessions).toEqual([]);
    expect(state0.computerSettings).toEqual(DEFAULT_COMPUTER_SETTINGS);

    const state1 = applyEvent(state0, { seq: 1, type: "computer.session.upserted", session });
    expect(state1.computerSessions).toEqual([session]);

    const state2 = applyEvent(state1, {
      seq: 2,
      type: "computer.handoff.requested",
      sessionId: session.id,
      handoff: {
        handoffId: "h1",
        agentId: "a1",
        reason: "2FA required",
        kind: "verification",
        status: "waiting",
        requestedAt: 500,
        resolvedAt: null,
        resolutionNote: null,
      },
    });
    expect(state2.computerSessions?.[0]?.state).toBe("handoff_waiting");
    expect(state2.computerSessions?.[0]?.handoff?.handoffId).toBe("h1");

    const updatedSettings = ComputerSettings.parse({ streaming: { qualityPreset: "sharp" } });
    const state3 = applyEvent(state2, {
      seq: 3,
      type: "computer.settings.upserted",
      settings: updatedSettings,
    });
    expect(state3.computerSettings?.streaming.qualityPreset).toBe("sharp");

    const state4 = applyEvent(state3, { seq: 4, type: "computer.session.removed", sessionId: session.id });
    expect(state4.computerSessions).toEqual([]);
  });
});

describe("ComputerClient weak-network & direct LAN/Tailscale optimizations", () => {
  it.each([
    { transportLock: "auto", preferDirectFrames: true },
    { transportLock: "auto", preferDirectFrames: false },
    { transportLock: "local_ws", preferDirectFrames: false },
  ] as const)(
    "skips mixed-content Computer sockets and tickets on HTTPS ($transportLock, preferDirectFrames=$preferDirectFrames)",
    async (options) => {
      vi.stubGlobal("location", new URL("https://web.example"));
      const socket = vi.fn();
      const rtc = vi.fn(() => {
        throw new Error("RTC unavailable");
      });
      const onFrame = vi.fn();
      const request = vi.fn(async (path: string) => {
        if (path === ComputerRoutes.streamHttp("s")) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(makeMediaPacket(10, 4));
              },
            }),
          );
        }
        return new Response(null, { status: 204 });
      });
      const client = createComputerClient({
        baseUrl: "https://ramulus-host.invalid",
        getRouteKind: () => "lan",
        getDirectBaseUrl: () => "http://192.168.1.2:4317",
        request,
      });
      const stream = client.connectStream(
        "s",
        { onFrame },
        {
          ...options,
          WebSocketImpl: socket as unknown as typeof WebSocket,
          RTCPeerConnectionImpl: rtc as unknown as typeof RTCPeerConnection,
          reconnect: false,
        },
      );
      try {
        await vi.waitFor(() => expect(onFrame).toHaveBeenCalledOnce());
        expect(stream.transport).toBe("relay_abr");
        expect(rtc).toHaveBeenCalledTimes(options.transportLock === "auto" ? 1 : 0);
        expect(socket).not.toHaveBeenCalled();
        expect(request.mock.calls.map(([path]) => path)).not.toContain(ComputerRoutes.streamTicket("s"));
      } finally {
        stream.close();
        vi.unstubAllGlobals();
      }
    },
  );

  it("uses direct WebRTC/WS when paired remote Host is on lan/tailscale instead of forcing Relay HTTP", async () => {
    const wsUrls: string[] = [];
    const postedIce: unknown[] = [];
    const keyframes = vi.fn();

    let controlChannel!: EventTarget;
    class EarlyCandidateRtc extends EventTarget {
      iceConnectionState = "checking";
      connectionState = "connecting";
      addTransceiver() {}
      createDataChannel(label: string) {
        const dc = new EventTarget() as EventTarget & {
          binaryType: string;
          readyState: string;
          send: () => void;
          close: () => void;
        };
        if (label === "control") controlChannel = dc;
        dc.binaryType = "arraybuffer";
        dc.readyState = "open";
        dc.send = (...messages: string[]) => {
          if (messages[0] && JSON.parse(messages[0]).type === "stream.request_idr") keyframes();
        };
        dc.close = () => {};
        return dc as unknown as RTCDataChannel;
      }
      async createOffer() {
        return { type: "offer" as const, sdp: "v=0" };
      }
      async setLocalDescription() {
        // Emit early local ICE candidate synchronously during setLocalDescription (before /webrtc/offer returns!).
        const ev = new Event("icecandidate") as Event & { candidate: { toJSON: () => unknown } };
        ev.candidate = { toJSON: () => ({ candidate: "candidate:early-1", sdpMid: "0", sdpMLineIndex: 0 }) };
        this.dispatchEvent(ev);
      }
      async setRemoteDescription() {
        queueMicrotask(() => {
          this.dispatchEvent(Object.assign(new Event("track"), { track: { kind: "video" } }));
          this.iceConnectionState = "connected";
          this.dispatchEvent(new Event("iceconnectionstatechange"));
        });
      }
      async addIceCandidate() {}
      close() {}
    }

    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      getRouteKind: () => "lan",
      getDirectBaseUrl: () => "https://192.168.1.50:4317",
      request: async (path, init) => {
        if (path.endsWith("/webrtc/offer")) return Response.json({ peerId: "peer-lan-1", type: "answer", sdp: "v=0" });
        if (path.endsWith("/webrtc/ice")) {
          postedIce.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    });

    const transports: string[] = [];
    let present!: () => void;
    const ready = new Promise<void>((resolve) => {
      present = resolve;
    });
    const prepareVideoTrack = vi.fn(() => ready);
    const onControlLost = vi.fn();
    const conn = client.connectStream(
      "cs-1",
      { onFrame: () => {}, onTransportChange: (t) => transports.push(t), onClose: onControlLost },
      {
        RTCPeerConnectionImpl: EarlyCandidateRtc as unknown as typeof RTCPeerConnection,
        reconnect: false,
        prepareVideoTrack,
      },
    );

    await vi.waitFor(() => expect(prepareVideoTrack).toHaveBeenCalledOnce());
    expect(transports).toEqual([]);
    expect(keyframes).toHaveBeenCalledOnce();
    present();
    await vi.waitFor(() => expect(transports).toEqual(["webrtc"]));
    expect(keyframes).toHaveBeenCalledOnce();
    // Early ICE candidate emitted during setLocalDescription MUST have been buffered and flushed!
    await vi.waitFor(() => expect(postedIce).toHaveLength(1));
    expect(postedIce[0]).toEqual({
      peerId: "peer-lan-1",
      candidate: { candidate: "candidate:early-1", sdpMid: "0", sdpMLineIndex: 0 },
    });
    expect(conn.rttMs).toBeNull();
    // Losing the reliable channel ends this transport even when its video track survives.
    controlChannel.dispatchEvent(new Event("close"));
    expect(onControlLost).toHaveBeenCalledExactlyOnceWith("disconnected");
    expect(conn.transport).toBeNull();
    conn.close();

    // The high-refresh preference uses straight binary media even with WebRTC available.
    let directSocket: DirectWs | undefined;
    const offeredProtocols: string[] = [];
    const directPackets: Uint8Array[] = [];
    class DirectWs extends EventTarget {
      readyState = 1;
      binaryType = "arraybuffer";
      protocol = "ramulus-computer-flow-v1";
      constructor(url: string, protocols: string[]) {
        super();
        wsUrls.push(url);
        offeredProtocols.push(...protocols);
        directSocket = this;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(packet: Uint8Array) {
        directPackets.push(packet);
      }
      close() {}
    }

    const tsRequests: string[] = [];
    const tsClient = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      getRouteKind: () => "tailscale",
      getDirectBaseUrl: () => "https://mac.tailnet.ts.net:4317",
      request: async (path) => {
        tsRequests.push(path);
        if (path.endsWith("/stream-ticket")) {
          return Response.json({
            ticket: "ts-ticket",
            expiresAt: Date.now() + 30_000,
            wsPath: "/api/computer/sessions/cs-1/stream",
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    const tsTransports: string[] = [];
    let playbackFpsLimit: 60 | undefined = 60;
    const tsConn = tsClient.connectStream(
      "cs-1",
      { onFrame: () => {}, onTransportChange: (t) => tsTransports.push(t) },
      {
        WebSocketImpl: DirectWs as unknown as typeof WebSocket,
        RTCPeerConnectionImpl: EarlyCandidateRtc as unknown as typeof RTCPeerConnection,
        preferDirectFrames: true,
        getPlaybackFpsLimit: () => playbackFpsLimit,
        reconnect: false,
      },
    );
    await vi.waitFor(() => expect(tsTransports).toEqual(["local_ws"]));
    expect(wsUrls[0]).toBe("wss://mac.tailnet.ts.net:4317/api/computer/sessions/cs-1/stream");
    expect(tsRequests).toEqual(["/api/computer/sessions/cs-1/stream-ticket"]);
    expect(offeredProtocols).toContain("ramulus-computer-flow-v1");
    for (let seq = 11; seq <= 14; seq++) {
      directSocket?.dispatchEvent(new MessageEvent("message", { data: makeMediaPacket(seq, 1) }));
    }
    playbackFpsLimit = undefined;
    for (let seq = 15; seq <= 18; seq++) {
      directSocket?.dispatchEvent(new MessageEvent("message", { data: makeMediaPacket(seq, 1) }));
    }
    const acks = directPackets.flatMap((packet) => {
      const wrapped = decodeComputerStreamPacket(packet);
      const value = wrapped && JSON.parse(new TextDecoder().decode(wrapped.payload));
      return value?.type === "stream.frame_ack" ? [value] : [];
    });
    expect(acks).toEqual([
      { type: "stream.frame_ack", frameSeq: 12, playbackFpsLimit: 60 },
      { type: "stream.frame_ack", frameSeq: 14, playbackFpsLimit: 60 },
      { type: "stream.frame_ack", frameSeq: 16 },
      { type: "stream.frame_ack", frameSeq: 18 },
    ]);
    tsConn.close();

    const rejected = client.connectStream(
      "cs-1",
      { onFrame: () => {} },
      {
        WebSocketImpl: DirectWs as unknown as typeof WebSocket,
        RTCPeerConnectionImpl: EarlyCandidateRtc as unknown as typeof RTCPeerConnection,
        preferDirectFrames: true,
        reconnect: false,
      },
    );
    await vi.waitFor(() => expect(rejected.transport).toBe("webrtc"));
    expect(wsUrls).toHaveLength(1);
    rejected.close();
  });

  it("reopens an unmetered HTTP viewer only after both control and media go silent", async () => {
    vi.useFakeTimers();
    const readers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path) => {
        if (path.endsWith("/stream-http"))
          return new Response(
            new ReadableStream({
              start(c) {
                readers.push(c);
              },
            }),
          );
        throw new TypeError("offline");
      },
    });
    const onClose = vi.fn();
    const stream = client.connectStream("cs", { onFrame: vi.fn(), onClose }, { transportLock: "relay_abr" });
    try {
      await vi.advanceTimersByTimeAsync(0);
      for (let seq = 1; seq <= 4; seq++) {
        readers[0]!.enqueue(makeMediaPacket(seq, 1));
        await vi.advanceTimersByTimeAsync(3000);
      }
      expect(readers).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(6150);
      expect(onClose).toHaveBeenCalledExactlyOnceWith("probe_timeout");
      expect(readers).toHaveLength(2);
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  });

  it.each(["stream EOF", "refused release", "refused press", "normal release"])(
    "finishes a pending route switch after %s without resending a gesture",
    async (scenario) => {
      vi.useFakeTimers();
      const readers: ReadableStreamDefaultController<Uint8Array>[] = [];
      const inputs: string[] = [];
      let change!: () => void;
      const client = createComputerClient({
        baseUrl: "https://ramulus-host.invalid",
        onRouteChange: (restart) => {
          change = restart;
        },
        request: async (path, init) => {
          if (path.endsWith("/stream-http"))
            return new Response(
              new ReadableStream({
                start(c) {
                  readers.push(c);
                },
              }),
            );
          const env = JSON.parse(String(init?.body)) as ComputerControlEnvelope;
          if (env.type === "input") {
            inputs.push(env.action.kind);
            if (
              (scenario === "refused release" && env.action.kind === "key_up") ||
              (scenario === "refused press" && env.action.kind === "key_down")
            )
              throw Object.assign(new Error("refused"), { code: "stale_epoch" });
          }
          return Response.json({ ok: true });
        },
      });
      const stream = client.connectStream("cs", { onFrame: vi.fn() }, { transportLock: "relay_abr" });
      try {
        await vi.advanceTimersByTimeAsync(0);
        const send = (seq: number, kind: "key_down" | "key_up") =>
          stream.sendControl({ type: "input", seq, leaseId: "first", action: { kind, key: "Shift" } });
        const press = send(1, "key_down");
        if (scenario === "refused press") await expect(press).rejects.toThrow("refused");
        else await press;
        change();
        if (scenario !== "refused press") {
          expect(readers).toHaveLength(1);
          if (scenario === "stream EOF") readers[0]!.close();
          else if (scenario === "refused release") await expect(send(2, "key_up")).rejects.toThrow("refused");
          else await send(2, "key_up");
        }
        await vi.advanceTimersByTimeAsync(150);
        expect(readers).toHaveLength(2);
        expect(inputs).toEqual(scenario.endsWith("release") ? ["key_down", "key_up"] : ["key_down"]);
      } finally {
        stream.close();
        vi.useRealTimers();
      }
    },
  );

  it("measures HTTP control RTT independently of input and expires missed probes", async () => {
    vi.useFakeTimers();
    let probeSignal: AbortSignal | null | undefined;
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) return new Response(new ReadableStream<Uint8Array>());
        const env = JSON.parse(String(init?.body)) as ComputerControlEnvelope;
        if (env.type === "stream.ping") {
          const pause = env.id === 1 ? 15 : 4500;
          probeSignal = init?.signal;
          await new Promise((resolve) => setTimeout(resolve, pause));
          return Response.json({ type: "stream.pong", id: env.id });
        }
        if (env.type === "input") await new Promise((resolve) => setTimeout(resolve, 500));
        return Response.json({ ok: true });
      },
    });
    const rtts: (number | null)[] = [];
    const conn = client.connectStream(
      "cs-1",
      { onFrame: () => {}, onRttChange: (rtt) => rtts.push(rtt) },
      { transportLock: "relay_abr", reconnect: false },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      const click = conn.sendControl({
        type: "input",
        seq: 1,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.4, ny: 0.3, geometryEpoch: 7 },
      });
      await vi.advanceTimersByTimeAsync(15);
      expect(rtts).toEqual([15]);
      await vi.advanceTimersByTimeAsync(485);
      await click;
      expect(conn.rttMs).toBe(15);
      await vi.advanceTimersByTimeAsync(2500);
      const missedProbe = probeSignal;
      await vi.advanceTimersByTimeAsync(4500);
      expect(missedProbe?.aborted).toBe(true);
      expect(conn.rttMs).toBeNull();
      expect(rtts).toEqual([15, null]);
    } finally {
      conn.close();
      vi.useRealTimers();
    }
  });

  it("reassembles fragmented HTTP frames, ignores keepalives, and emits onClose on reconnect", async () => {
    const media = makeMediaPacket(7, 2);
    const keepaliveZeroPacket = new Uint8Array([0x04, 0, 0, 0, 0]);
    const keepaliveControl = encodeComputerStreamPacket(
      COMPUTER_STREAM_PACKET_CONTROL,
      new TextEncoder().encode(JSON.stringify({ type: "keepalive" })),
    );
    const statsPacket = encodeComputerStreamPacket(
      COMPUTER_STREAM_PACKET_CONTROL,
      new TextEncoder().encode(
        JSON.stringify({
          type: "stream.stats",
          fps: 30,
          encodeUs: 4000,
          bitrateBps: 1_500_000,
          geometryEpoch: 2,
          droppedFrames: 1,
          idlePaused: false,
        }),
      ),
    );
    const all = new Uint8Array(
      keepaliveZeroPacket.byteLength + keepaliveControl.byteLength + media.byteLength + statsPacket.byteLength,
    );
    let off = 0;
    all.set(keepaliveZeroPacket, off);
    off += keepaliveZeroPacket.byteLength;
    all.set(keepaliveControl, off);
    off += keepaliveControl.byteLength;
    all.set(media, off);
    off += media.byteLength;
    all.set(statsPacket, off);

    let streamOpens = 0;
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path) => {
        if (path.endsWith("/stream-http")) {
          streamOpens++;
          if (streamOpens === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  // Feed 3-byte slices to stress cross-chunk header & payload reassembly!
                  for (let i = 0; i < all.byteLength; i += 3) {
                    c.enqueue(all.subarray(i, Math.min(all.byteLength, i + 3)));
                  }
                  c.close();
                },
              }),
              { status: 200, headers: { "content-type": "application/octet-stream" } },
            );
          }
          return new Response(new ReadableStream<Uint8Array>({}), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return Response.json({ ok: true });
      },
    });

    const frames: number[] = [];
    const stats: { rttMs: number | null; fps: number }[] = [];
    const closes: (string | undefined)[] = [];
    const conn = client.connectStream(
      "cs-1",
      {
        onFrame: (f) => frames.push(f.meta.frameSeq),
        onStats: (s) => stats.push({ rttMs: s.rttMs, fps: s.fps }),
        onClose: (r) => closes.push(r),
      },
      { reconnect: true },
    );

    await vi.waitFor(() => expect(frames).toEqual([7]));
    await vi.waitFor(() => expect(stats).toHaveLength(1));
    expect(stats[0]!.fps).toBe(30);
    expect(stats[0]!.rttMs).toBeNull();
    await vi.waitFor(() => expect(closes).toContain("reconnecting"));
    conn.close();
    expect(closes.at(-1)).toBe("closed");
  });

  it("preserves drag pointer_move before pointer_up, stops reconnecting on terminal WS close, and skips relay sendTelemetry", async () => {
    const sentActions: string[] = [];
    let wsOpens = 0;
    const sockets: Array<{
      readyState: number;
      protocol: string;
      binaryType: string;
      sent: Uint8Array[];
      listeners: Map<string, Set<(ev: unknown) => void>>;
      addEventListener(t: string, fn: (ev: unknown) => void): void;
      removeEventListener(t: string, fn: (ev: unknown) => void): void;
      dispatch(t: string, ev: unknown): void;
      send(data: Uint8Array): void;
      close(): void;
    }> = [];

    class MockWs {
      readyState = 0;
      protocol = "ramulus-computer-v2";
      binaryType = "arraybuffer";
      sent: Uint8Array[] = [];
      listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor() {
        wsOpens++;
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.dispatch("open", {});
        });
      }
      addEventListener(t: string, fn: (ev: unknown) => void) {
        let set = this.listeners.get(t);
        if (!set) {
          set = new Set();
          this.listeners.set(t, set);
        }
        set.add(fn);
      }
      removeEventListener(t: string, fn: (ev: unknown) => void) {
        this.listeners.get(t)?.delete(fn);
      }
      dispatch(t: string, ev: unknown) {
        for (const fn of [...(this.listeners.get(t) ?? [])]) fn(ev);
      }
      send(data: Uint8Array) {
        this.sent.push(data);
        const pkt = decodeComputerStreamPacket(data);
        if (pkt?.packetType === COMPUTER_STREAM_PACKET_CONTROL) {
          const env = JSON.parse(new TextDecoder().decode(pkt.payload)) as {
            type: string;
            seq?: number;
            action?: { kind: string };
          };
          if (env.type === "input" && env.action) {
            sentActions.push(env.action.kind);
            // Acknowledge asynchronously so pointer_move + pointer_up queue behind pointer_down.
            queueMicrotask(() => {
              const reply = encodeComputerStreamPacket(
                COMPUTER_STREAM_PACKET_CONTROL,
                new TextEncoder().encode(JSON.stringify({ type: "input.result", seq: env.seq, outcome: { ok: true } })),
              );
              this.dispatch("message", {
                data: reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength),
              });
            });
          }
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path) => {
        if (path.endsWith("/stream-ticket")) {
          return Response.json({ ticket: "tok-1234567890123456", expiresAt: Date.now() + 30_000, wsPath: "/ws" });
        }
        return Response.json({ ok: true });
      },
    });

    const errors: string[] = [];
    const closes: (string | undefined)[] = [];
    const conn = client.connectStream(
      "cs-1",
      {
        onFrame: () => {},
        onError: (e) => errors.push(e.message),
        onClose: (r) => closes.push(r),
      },
      { WebSocketImpl: MockWs as unknown as typeof WebSocket, reconnect: true },
    );
    await vi.waitFor(() => expect(conn.transport).toBe("local_ws"));

    // Queue pointer_down -> pointer_move -> pointer_up concurrently: drag move MUST NOT be discarded before pointer_up.
    await Promise.all([
      conn.sendControl({
        type: "input",
        seq: 1,
        leaseId: "l-1",
        preserveHostPointer: false,
        action: { kind: "pointer_down", nx: 0.1, ny: 0.1, button: "left", geometryEpoch: 1 },
      }),
      conn.sendControl({
        type: "input",
        seq: 2,
        leaseId: "l-1",
        preserveHostPointer: false,
        action: { kind: "pointer_move", nx: 0.5, ny: 0.5, geometryEpoch: 1 },
      }),
      conn.sendControl({
        type: "input",
        seq: 3,
        leaseId: "l-1",
        preserveHostPointer: false,
        action: { kind: "pointer_up", nx: 0.5, ny: 0.5, button: "left", geometryEpoch: 1 },
      }),
    ]);
    expect(sentActions).toEqual(["pointer_down", "pointer_move", "pointer_up"]);

    // Terminal WS close code (4404 session not found) emits onError and stops reconnecting.
    sockets[0]!.dispatch("close", { code: 4404, reason: "Computer session not found" });
    expect(errors).toContain("Computer session not found");
    expect(closes).not.toContain("reconnecting");
    await new Promise((r) => setTimeout(r, 350));
    expect(wsOpens).toBe(1);

    // Relay HTTP transport skips sendTelemetry instead of wasting HTTP POSTs.
    let controlPosts = 0;
    const relayClient = createComputerClient({
      baseUrl: "https://relay.ramulus.invalid/r/host-1",
      getRouteKind: () => "relay",
      request: async (path) => {
        if (path.endsWith("/stream-http")) {
          return new Response(new ReadableStream<Uint8Array>({}), { status: 200 });
        }
        if (path.endsWith("/control")) controlPosts++;
        return Response.json({ ok: true });
      },
    });
    const relayConn = relayClient.connectStream("cs-1", { onFrame: () => {} }, { reconnect: false });
    await vi.waitFor(() => expect(relayConn.transport).toBe("relay_abr"));
    const postsBefore = controlPosts;
    relayConn.sendTelemetry?.({ rttMs: 40, decodeMs: 4, renderFps: 30, droppedFrames: 0 });
    await new Promise((r) => setTimeout(r, 20));
    expect(controlPosts).toBe(postsBefore);
    relayConn.close();
  });

  it("stops RTT requests on a midstream Lite notice without reopening the viewer", async () => {
    vi.useFakeTimers();
    let producer!: ReadableStreamDefaultController<Uint8Array>;
    let opened = 0,
      probes = 0;
    const client = createComputerClient({
      baseUrl: "https://relay.ramulus.invalid/r/host-1",
      getRouteKind: () => "relay",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) {
          opened++;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                producer = c;
              },
            }),
          );
        }
        if (path.endsWith("/control") && typeof init?.body === "string" && JSON.parse(init.body).type === "stream.ping")
          probes++;
        return Response.json({ ok: true });
      },
    });
    const conn = client.connectStream("cs-lite", { onFrame: () => {} }, { reconnect: false });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(probes).toBe(1);
      producer.enqueue(
        encodeComputerStreamPacket(
          COMPUTER_STREAM_PACKET_CONTROL,
          new TextEncoder().encode(
            JSON.stringify({ type: "stream.relay_lite", active: true, maxFps: 0.5, audioMuted: true }),
          ),
        ),
      );
      await vi.advanceTimersByTimeAsync(12000);
      expect(conn.relayLite).toBe(true);
      expect(conn.transport).toBe("relay_abr");
      expect(opened).toBe(1);
      expect(probes).toBe(1);
    } finally {
      conn.close();
      vi.useRealTimers();
    }
  });

  it("detects x-ramulus-relay-lite header, exposes relayLite state, and skips active RTT POST probes", async () => {
    const sentControls: unknown[] = [];
    const relayLiteEvents: Array<{ active: boolean; maxFps: number; audioMuted: boolean }> = [];
    const relayClient = createComputerClient({
      baseUrl: "https://relay.ramulus.invalid/r/host-1",
      getRouteKind: () => "relay",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) {
          return new Response(new ReadableStream<Uint8Array>({}), {
            status: 200,
            headers: { "x-ramulus-relay-lite": "1" },
          });
        }
        if (path.endsWith("/control") && typeof init?.body === "string") {
          sentControls.push(JSON.parse(init.body));
        }
        return Response.json({ ok: true });
      },
    });
    const conn = relayClient.connectStream(
      "cs-lite",
      {
        onFrame: () => {},
        onRelayLite: (info) => relayLiteEvents.push(info),
      },
      { reconnect: false },
    );
    await vi.waitFor(() => expect(conn.transport).toBe("relay_abr"));
    expect(conn.relayLite).toBe(true);
    expect(relayLiteEvents).toEqual([{ active: true, maxFps: 0.5, audioMuted: true }]);
    await new Promise((r) => setTimeout(r, 40));
    // Must only send reconnect IDR, never stream.ping RTT probes when Free Relay Lite is active.
    expect(sentControls.some((c) => (c as { type?: string })?.type === "stream.ping")).toBe(false);
    conn.close();
  });
});

describe("Computer relay media consent", () => {
  function setup(deny = false) {
    const requests: string[] = [];
    const states: string[] = [];
    const inputs: number[] = [];
    const peers: Peer[] = [];
    const configurations: RTCConfiguration[] = [];
    const cancel = vi.fn();
    const closed = vi.fn();
    let ready!: () => void;
    const frame = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const prepareVideoTrack = vi.fn(async (_track: MediaStreamTrack, signal: AbortSignal) => {
      await frame;
      signal.throwIfAborted();
    });
    class Peer extends EventTarget {
      iceConnectionState = "connected";
      connectionState = "connected";
      constructor(config: RTCConfiguration) {
        super();
        peers.push(this);
        configurations.push(config);
      }
      addTransceiver() {}
      createDataChannel() {
        return Object.assign(new EventTarget(), { readyState: "open", send: vi.fn(), close: vi.fn() });
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0" };
      }
      async setLocalDescription() {}
      async setRemoteDescription() {
        this.dispatchEvent(Object.assign(new Event("track"), { track: {}, streams: [] }));
      }
      close = closed;
    }
    const directTicket = "0ea6d398-32fd-4b49-93b8-7338ddfa5c1e";
    const client = createComputerClient({
      baseUrl: "https://relay.ramulus.invalid/r/host-1",
      getRouteKind: () => "relay",
      async request(path, init) {
        requests.push(path);
        if (typeof init?.body === "string") {
          const body = JSON.parse(init.body);
          if (body.type === "input") inputs.push(body.seq);
        }
        if (path.endsWith("/stream-http"))
          return new Response(new ReadableStream({ cancel }), { headers: { "x-ramulus-relay-lite": "1" } });
        if (path.endsWith("/webrtc/prepare")) {
          if (deny) throw Object.assign(new Error("Disabled"), { status: 403 });
          if (JSON.parse(String(init?.body)).allowManagedTurn === true) {
            return Response.json({
              directTicket,
              iceTransportPolicy: "relay",
              expiresAt: Date.now() + 300_000,
              device: {
                urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
                username: "viewer",
                credential: "temporary",
              },
            });
          }
          return Response.json({ directTicket });
        }
        if (path.endsWith("/webrtc/offer")) {
          if (JSON.parse(String(init?.body)).directTicket !== directTicket) throw new Error("Missing ticket");
          return Response.json({ peerId: "peer-1", type: "answer", sdp: "v=0" });
        }
        return Response.json({ ok: true });
      },
    });
    const conn = client.connectStream(
      "cs-upgrade",
      {
        onFrame: () => {},
        onDirectState: (s) => states.push(s),
      },
      { RTCPeerConnectionImpl: Peer as unknown as typeof RTCPeerConnection, prepareVideoTrack },
    );
    function loseMedia() {
      const peer = peers.at(-1)!;
      peer.connectionState = "failed";
      peer.dispatchEvent(new Event("connectionstatechange"));
    }
    return { requests, states, configurations, cancel, closed, ready, prepareVideoTrack, conn, inputs, loseMedia };
  }
  it("finishes a drag on HTTP before promoting the already decoded direct stream", async () => {
    const t = setup();
    const pointer = (kind: "pointer_down" | "pointer_up", seq: number) =>
      t.conn.sendControl({
        type: "input",
        seq,
        leaseId: "l-1",
        preserveHostPointer: false,
        action: { kind, nx: 0.1, ny: 0.2, button: "left", geometryEpoch: 1 },
      });
    try {
      t.conn.setPublicDirect?.(true);
      await vi.waitFor(() => expect(t.prepareVideoTrack).toHaveBeenCalledOnce());
      await pointer("pointer_down", 1);
      t.ready();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(t.states).toEqual(["connecting"]);
      expect(t.conn.transport).toBe("relay_abr");
      await pointer("pointer_up", 2);
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      expect(t.inputs).toEqual([1, 2]);
      expect(t.configurations).toHaveLength(1);
      expect(t.cancel).toHaveBeenCalledOnce();
    } finally {
      t.conn.close();
    }
  });
  it("revalidates a dropped direct path only once per consent, after restoring HTTP", async () => {
    const t = setup();
    try {
      t.conn.setPublicDirect?.(true);
      t.ready();
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      t.loseMedia();
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      const signals = t.requests.filter((path) => path.endsWith("/stream-http") || path.endsWith("/prepare"));
      expect(signals.map((p) => p.split("/").at(-1))).toEqual(["stream-http", "prepare", "stream-http", "prepare"]);
      t.loseMedia();
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      expect(t.states.at(-1)).toBe("fallback");
      expect(t.configurations).toHaveLength(2);
    } finally {
      t.conn.close();
    }
  });
  it.each(["direct", "turn"])("does not retry after withdrawal or reissue TURN on %s loss", async (mode) => {
    const t = setup();
    try {
      if (mode === "direct") t.conn.setPublicDirect?.(true);
      else t.conn.setManagedTurn?.(true);
      t.ready();
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      t.loseMedia();
      if (mode === "direct") t.conn.setPublicDirect?.(false);
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      expect(t.requests.filter((p) => p.endsWith("/prepare"))).toHaveLength(1);
      expect(t.configurations).toHaveLength(1);
    } finally {
      t.conn.close();
    }
  });
  it.each(["ticket", "recovery"])("cancels a pending %s when the viewer is hidden", async (phase) => {
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    const t = setup();
    try {
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      t.conn.setPublicDirect?.(true);
      if (phase === "recovery") {
        t.ready();
        await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
        t.loseMedia();
      }
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(t.requests.filter((p) => p.endsWith("/prepare"))).toHaveLength(1);
      expect(t.configurations).toHaveLength(phase === "ticket" ? 0 : 1);
      expect(t.states.at(-1)).toBe("off");
    } finally {
      t.conn.close();
      vi.unstubAllGlobals();
    }
  });
  it("waits for both consents and the first decoded frame, and restores HTTP when disabled", async () => {
    const t = setup();
    try {
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      expect(t.configurations).toHaveLength(0);
      expect(t.requests.some((p) => p.includes("/webrtc/"))).toBe(false);
      t.conn.setPublicDirect?.(true);
      await vi.waitFor(() => expect(t.prepareVideoTrack).toHaveBeenCalledOnce());
      expect(t.configurations).toEqual([{ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] }]);
      expect(t.conn.transport).toBe("relay_abr");
      expect(t.cancel).not.toHaveBeenCalled();
      t.ready();
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      expect(t.conn.relayLite).toBe(false);
      expect(t.cancel).toHaveBeenCalledOnce();
      t.conn.setPublicDirect?.(false);
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"), { timeout: 3000 });
      expect(t.closed).toHaveBeenCalledOnce();
      expect(t.states).toEqual(["connecting", "connected", "off"]);
      expect(t.configurations).toHaveLength(1);
    } finally {
      t.conn.close();
    }
  });
  it("uses only TURN with independent consent and never starts direct probes", async () => {
    const t = setup();
    try {
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      t.conn.setManagedTurn?.(true);
      t.conn.setPublicDirect?.(true);
      await vi.waitFor(() => expect(t.prepareVideoTrack).toHaveBeenCalledOnce());
      expect(t.configurations).toEqual([
        {
          iceTransportPolicy: "relay",
          iceServers: [
            { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "viewer", credential: "temporary" },
          ],
        },
      ]);
      t.ready();
      await vi.waitFor(() => expect(t.conn.transport).toBe("webrtc"));
      t.conn.setManagedTurn?.(false);
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      expect(t.configurations).toHaveLength(1);
    } finally {
      t.conn.close();
    }
  });
  it("keeps the preview and makes no public probe when the Host refuses", async () => {
    const t = setup(true);
    try {
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      t.conn.setPublicDirect?.(true);
      await vi.waitFor(() => expect(t.states).toContain("fallback"));
      expect(t.configurations).toHaveLength(0);
      expect(t.conn.transport).toBe("relay_abr");
      expect(t.cancel).not.toHaveBeenCalled();
    } finally {
      t.conn.close();
    }
  });
  it("discards late candidate frames after consent is withdrawn", async () => {
    const t = setup();
    try {
      await vi.waitFor(() => expect(t.conn.transport).toBe("relay_abr"));
      t.conn.setPublicDirect?.(true);
      await vi.waitFor(() => expect(t.prepareVideoTrack).toHaveBeenCalledOnce());
      t.conn.setPublicDirect?.(false);
      t.ready();
      await vi.waitFor(() => expect(t.closed).toHaveBeenCalledOnce());
      expect(t.states).toEqual(["connecting", "off"]);
      expect(t.cancel).not.toHaveBeenCalled();
      expect(t.conn.transport).toBe("relay_abr");
    } finally {
      t.conn.close();
    }
  });
});

describe("Direct Rust WS candidate racing & Relay HTTP control-batch (T10/T11)", () => {
  it("skips the Host loopback candidate on a tablet and opens the verified fallback immediately", async () => {
    const urls: string[] = [];
    class RemoteSocket extends EventTarget {
      readyState = 1;
      send() {}
      close() {}
      constructor(url: string) {
        super();
        urls.push(url);
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
    }
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      getDirectBaseUrl: () => "https://computer.example",
      getRouteKind: () => "tailscale",
      request: async () =>
        Response.json({
          ticket: "tok-direct-1234567890",
          expiresAt: Date.now() + 30_000,
          wsPath: ComputerRoutes.stream("cs"),
          directCandidates: [{ kind: "loopback", url: "ws://127.0.0.1:49900/media" }],
        }),
    });
    const conn = client.connectStream(
      "cs",
      { onFrame: vi.fn() },
      {
        transportLock: "local_ws",
        WebSocketImpl: RemoteSocket as unknown as typeof WebSocket,
      },
    );
    try {
      await vi.waitFor(() => expect(conn.transport).toBe("local_ws"));
      expect(urls).toEqual([`wss://computer.example${ComputerRoutes.stream("cs")}`]);
    } finally {
      conn.close();
    }
  });

  it("keeps flow-v2 presentation feedback local to the socket and the displayed frame", async () => {
    let restart!: () => void;
    let socket!: DirectSocket;
    const acks: unknown[] = [];
    class DirectSocket extends EventTarget {
      readyState = 1;
      protocol = "ramulus-computer-flow-v2";
      constructor() {
        super();
        socket = this;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(packet: Uint8Array) {
        const wrapped = decodeComputerStreamPacket(packet);
        const value = wrapped && JSON.parse(new TextDecoder().decode(wrapped.payload));
        if (value?.type === "frame_ack") acks.push(value);
      }
      frame(seq: number) {
        this.dispatchEvent(new MessageEvent("message", { data: makeMediaPacket(seq, 1) }));
      }
      close() {
        this.readyState = 3;
      }
    }
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      onRouteChange: (change) => {
        restart = change;
      },
      request: async () =>
        Response.json({
          ticket: "tok-direct-1234567890",
          expiresAt: Date.now() + 30_000,
          wsPath: ComputerRoutes.stream("cs-1"),
          directCandidates: [{ kind: "loopback", url: "ws://127.0.0.1:49900/media" }],
        }),
    });
    let displayHz: 60 | 120 | undefined = 60;
    const conn = client.connectStream(
      "cs-1",
      { onFrame: vi.fn() },
      {
        WebSocketImpl: DirectSocket as unknown as typeof WebSocket,
        transportLock: "local_ws",
        getPlaybackFpsLimit: () => displayHz,
      },
    );
    try {
      await vi.waitFor(() => expect(conn.transport).toBe("local_ws"));
      socket.frame(10);
      conn.markFramePresented?.(10, 1800);
      socket.frame(11);
      displayHz = 120;
      socket.frame(12);
      conn.markFramePresented?.(12);
      socket.frame(13);
      displayHz = undefined;
      restart();
      await vi.waitFor(() => expect(conn.transport).toBe("local_ws"));
      socket.frame(100);
      socket.frame(101);
      expect(acks).toEqual([
        { type: "frame_ack", frameSeq: 11, presentedFrameSeq: 10, decodeUs: 1800, displayHz: 60 },
        { type: "frame_ack", frameSeq: 13, presentedFrameSeq: 12, displayHz: 120 },
        { type: "frame_ack", frameSeq: 101 },
      ]);
    } finally {
      conn.close();
    }
  });

  it("races directCandidates concurrently, negotiates flow-v2, and falls back to fallbackWsPath on failure", async () => {
    const dialedUrls: string[] = [];
    class RacingMockWs {
      readyState = 0;
      protocol = "ramulus-computer-flow-v2";
      binaryType = "arraybuffer";
      listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor(url: string) {
        dialedUrls.push(url);
        if (url.includes("192.168.1.9")) {
          // LAN candidate wins the race
          queueMicrotask(() => {
            this.readyState = 1;
            this.dispatch("open", {});
          });
        } else {
          // Loopback candidate fails fast
          queueMicrotask(() => {
            this.readyState = 3;
            this.dispatch("error", {});
          });
        }
      }
      addEventListener(t: string, fn: (ev: unknown) => void) {
        let s = this.listeners.get(t);
        if (!s) {
          s = new Set();
          this.listeners.set(t, s);
        }
        s.add(fn);
      }
      removeEventListener(t: string, fn: (ev: unknown) => void) {
        this.listeners.get(t)?.delete(fn);
      }
      dispatch(t: string, ev: unknown) {
        for (const fn of [...(this.listeners.get(t) ?? [])]) fn(ev);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path) => {
        if (path.endsWith("/stream-ticket")) {
          return Response.json({
            ticket: "tok-race-1234567890",
            expiresAt: Date.now() + 30_000,
            wsPath: "/api/computer/sessions/cs-1/stream",
            fallbackWsPath: "/api/computer/sessions/cs-1/stream",
            directCandidates: [
              { kind: "loopback", url: "ws://127.0.0.1:49900/media" },
              { kind: "lan", url: "ws://192.168.1.9:49900/media" },
            ],
          });
        }
        return Response.json({ ok: true });
      },
    });
    const conn = client.connectStream(
      "cs-1",
      { onFrame: () => {} },
      { WebSocketImpl: RacingMockWs as unknown as typeof WebSocket, reconnect: false },
    );
    try {
      await vi.waitFor(() => expect(conn.transport).toBe("local_ws"));
      expect(dialedUrls).toContain("ws://127.0.0.1:49900/media");
      expect(dialedUrls).toContain("ws://192.168.1.9:49900/media");
      expect(dialedUrls.some((u) => u.includes("/api/computer/sessions/cs-1/stream"))).toBe(false);
    } finally {
      conn.close();
    }
  });

  it("never restores an old batch after a late unsupported endpoint response on a retired stream", async () => {
    const readers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const inputs: number[] = [];
    let rejectBatch: ((error: unknown) => void) | undefined;
    let signal: AbortSignal | null | undefined;
    const client = createComputerClient({
      baseUrl: "https://ramulus-host.invalid",
      request: async (path, init) => {
        if (path.endsWith("/stream-http"))
          return new Response(
            new ReadableStream({
              start(c) {
                readers.push(c);
              },
            }),
          );
        if (path.endsWith("/control-batch")) {
          signal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            rejectBatch = reject;
          });
        }
        const body = JSON.parse(String(init?.body));
        if (body.type === "input") inputs.push(body.seq);
        return Response.json({ ok: true });
      },
    });
    const stream = client.connectStream("cs", { onFrame: vi.fn() }, { transportLock: "relay_abr" });
    const press = (seq: number) =>
      stream.sendControl({
        type: "input",
        seq,
        leaseId: "lease",
        action: { kind: "key_press", key: "a" },
      });
    try {
      await vi.waitFor(() => expect(readers).toHaveLength(1));
      const actions = Promise.allSettled([press(1), press(2), press(3)]);
      await vi.waitFor(() => expect(rejectBatch).toBeDefined());
      readers[0]!.close();
      await vi.waitFor(() => expect(readers).toHaveLength(2));
      expect(signal?.aborted).toBe(true);
      rejectBatch!(Object.assign(new Error("Unsupported"), { status: 404 }));
      expect((await actions).map((a) => a.status)).toEqual(["fulfilled", "rejected", "rejected"]);
      await press(4);
      expect(inputs).toEqual([1, 4]);
    } finally {
      stream.close();
    }
  });

  it("batches queued Relay HTTP inputs into a single ordered /control-batch request (1 RTT instead of N RTTs)", async () => {
    const batchCalls: Array<{ items: Array<{ seq: number; action: { kind: string } }> }> = [];
    const singleCalls: unknown[] = [];

    const client = createComputerClient({
      baseUrl: "https://relay.example.test",
      getRouteKind: () => "relay",
      request: async (path, init) => {
        if (path.endsWith("/stream-http")) {
          return new Response(
            new ReadableStream({
              start() {
                // Keep HTTP stream open until aborted
              },
            }),
            { status: 200 },
          );
        }
        if (path.endsWith("/control-batch")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            items: Array<{ seq: number; action: { kind: string } }>;
          };
          batchCalls.push(body);
          return Response.json({
            results: body.items.map((it) => ({ seq: it.seq, outcome: { ok: true } })),
            lastAppliedSeq: body.items.at(-1)?.seq ?? null,
            abortedAtSeq: null,
          });
        }
        if (path.endsWith("/control")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string };
          if (body.type === "input") singleCalls.push(body);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });

    const conn = client.connectStream("cs-relay", { onFrame: () => {} }, { reconnect: false });
    try {
      await vi.waitFor(() => expect(conn.transport).toBe("relay_abr"));
      // First click starts immediately; 4 more clicks queue up behind it and flush in ONE /control-batch RTT!
      const p1 = conn.sendControl({
        type: "input",
        seq: 1,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.1, ny: 0.1, button: "left", geometryEpoch: 1 },
      });
      const p2 = conn.sendControl({
        type: "input",
        seq: 2,
        leaseId: "lease-1",
        observedFrameSeq: 42,
        expectedGeometryEpoch: 1,
        observeAfter: { mode: "none" },
        action: { kind: "click", nx: 0.2, ny: 0.2, button: "left", geometryEpoch: 1 },
      });
      const p3 = conn.sendControl({
        type: "input",
        seq: 3,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.3, ny: 0.3, button: "left", geometryEpoch: 1 },
      });
      const p4 = conn.sendControl({
        type: "input",
        seq: 4,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.4, ny: 0.4, button: "left", geometryEpoch: 1 },
      });
      const p5 = conn.sendControl({
        type: "input",
        seq: 5,
        leaseId: "lease-1",
        action: { kind: "click", nx: 0.5, ny: 0.5, button: "left", geometryEpoch: 1 },
      });
      await Promise.all([p1, p2, p3, p4, p5]);

      expect(singleCalls).toHaveLength(1);
      expect(batchCalls).toHaveLength(1);
      expect(batchCalls[0]!.items.map((i) => i.seq)).toEqual([2, 3, 4, 5]);
      expect(batchCalls[0]!.items[0]).toMatchObject({
        observedFrameSeq: 42,
        expectedGeometryEpoch: 1,
        observeAfter: { mode: "none" },
      });
    } finally {
      conn.close();
    }
  });

  it("supports dual-mode Live APIs: openSession mode/liveSubMode, act/input observeAfter, annotations, mode transfer, barge-in, AI frame, and telemetry", async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path, init) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, method: init?.method ?? "GET", body });
        if (path === ComputerRoutes.sessions && init?.method === "POST") {
          return Response.json({ ...session, mode: body.mode, liveSubMode: body.liveSubMode });
        }
        if (path === ComputerRoutes.act("cs-1")) {
          return Response.json({
            status: "confirmed",
            geometryEpoch: 3,
            observe: {
              frameSeq: 12,
              geometryEpoch: 3,
              frameBase64: "AQID",
              mimeType: "image/jpeg",
              timingsUs: { settleUs: 5000, observeUs: 12000 },
            },
          });
        }
        if (path === ComputerRoutes.input("cs-1")) {
          return Response.json({
            status: "confirmed",
            observe: { frameSeq: 13, geometryEpoch: 3, axDiff: { changed: 1 } },
          });
        }
        if (path === ComputerRoutes.annotations("cs-1") && init?.method === "POST") {
          return Response.json({ ok: true, count: body.annotations.length, geometryEpoch: 3 });
        }
        if (path === ComputerRoutes.annotations("cs-1") && init?.method === "DELETE") {
          return Response.json({ ok: true, cleared: body?.ids?.length ?? 2 });
        }
        if (path === ComputerRoutes.modeTransfer("cs-1")) {
          return Response.json({ ...session, mode: body.mode, liveSubMode: body.liveSubMode });
        }
        if (path === ComputerRoutes.bargeIn("cs-1")) {
          return Response.json({ ok: true, sessionId: "cs-1", paused: true });
        }
        if (path.startsWith(ComputerRoutes.aiVisionFrame("cs-1"))) {
          return Response.json({
            frameBase64: "AAAA",
            mimeType: "image/jpeg",
            width: 1024,
            height: 640,
            captureMetrics: {
              source: "fresh",
              sourceWidth: 1440,
              sourceHeight: 900,
              permissionUs: 30,
              privacyUs: 20,
              ipcUs: 1000,
              resolveUs: 10,
              lookupUs: 0,
              acquireUs: 100,
              workerWaitUs: 1,
              decodeUs: 0,
              maskUs: 40,
              resizeUs: 100,
              encodeUs: 360,
            },
            anchor: { frameSeq: 14, captureTsUs: 99_000, geometryEpoch: 3, displayId: 1 },
          });
        }
        if (path.startsWith(ComputerRoutes.sessionTelemetry("cs-1")) && init?.method === "POST") {
          return Response.json({ ok: true });
        }
        if (path.startsWith(ComputerRoutes.sessionTelemetry("cs-1")) || path.startsWith(ComputerRoutes.telemetry)) {
          return Response.json({
            entries: [
              {
                ts: 1000,
                sessionId: "cs-1",
                agentId: "a-1",
                mode: "live",
                actionKind: "click",
                outcome: "ok",
                totalStepMs: 42,
              },
            ],
            summary: { count: 1, p50StepMs: 42, p95StepMs: 42, avgStepMs: 42 },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const opened = await client.openSession(target.id, { mode: "live", liveSubMode: "guide" });
    expect(opened.mode).toBe("live");
    expect(opened.liveSubMode).toBe("guide");

    const acted = await client.act("cs-1", {
      token: "el-1",
      op: "click",
      observedFrameSeq: 11,
      expectedGeometryEpoch: 3,
      observeAfter: { mode: "both", settleMs: 25, maxEdge: 1024 },
    });
    expect(acted.observe?.frameSeq).toBe(12);
    expect(acted.observe?.frameBase64).toBe("AQID");

    const inputted = await client.input("cs-1", {
      action: { kind: "click", nx: 0.5, ny: 0.5, geometryEpoch: 3 },
      observedFrameSeq: 12,
      expectedGeometryEpoch: 3,
      observeAfter: { mode: "ax_diff" },
    });
    expect(inputted.observe?.frameSeq).toBe(13);

    const upserted = await client.upsertAnnotations("cs-1", {
      annotations: [{ id: "a1", kind: "circle", nx: 0.5, ny: 0.5, label: "Click here" }],
      replace: true,
      observedFrameSeq: 13,
      expectedGeometryEpoch: 3,
    });
    expect(upserted).toEqual({ ok: true, count: 1, geometryEpoch: 3 });

    const clearedPartial = await client.clearAnnotations("cs-1", ["a1"]);
    expect(clearedPartial).toEqual({ ok: true, cleared: 1 });
    const clearedAll = await client.clearAnnotations("cs-1");
    expect(clearedAll).toEqual({ ok: true, cleared: 2 });

    const transferred = await client.transferMode("cs-1", { mode: "background", reason: "handoff-bg" });
    expect(transferred.mode).toBe("background");

    const barged = await client.triggerBargeIn("cs-1", "user_spoke");
    expect(barged).toEqual({ ok: true, sessionId: "cs-1", paused: true });
    expect(calls.at(-1)?.body).toEqual({ reason: "user_spoke" });
    const speech = { liveRunId: "live-run", pendingCommandId: "first-command" };
    await client.triggerBargeIn("cs-1", "vad_speech_onset", undefined, speech);
    expect(calls.at(-1)?.body).toEqual({ reason: "vad_speech_onset", speech });

    const frame = await client.getAiVisionFrame("cs-1", { maxEdge: 768 });
    expect(frame.width).toBe(1024);
    expect(frame.captureMetrics).toMatchObject({ source: "fresh", ipcUs: 1000, resizeUs: 100 });
    expect(frame.anchor.frameSeq).toBe(14);
    expect(calls.some((c) => c.path === `${ComputerRoutes.aiVisionFrame("cs-1")}?maxEdge=768`)).toBe(true);

    const rec = await client.recordLoopTelemetry("cs-1", {
      ts: 1000,
      sessionId: "cs-1",
      agentId: "a-1",
      mode: "live",
      actionKind: "click",
      outcome: "ok",
      totalStepMs: 42,
    });
    expect(rec).toEqual({ ok: true });

    const sessionTel = await client.getLoopTelemetry({ sessionId: "cs-1", limit: 20 });
    expect(sessionTel.summary.p50StepMs).toBe(42);
    expect(calls.some((c) => c.path === `${ComputerRoutes.sessionTelemetry("cs-1")}?limit=20`)).toBe(true);

    const globalTel = await client.getLoopTelemetry({ limit: 50 });
    expect(globalTel.entries).toHaveLength(1);
    expect(calls.some((c) => c.path === `${ComputerRoutes.telemetry}?limit=50`)).toBe(true);
  });

  it("supports live runner loop lifecycle & masked live credentials endpoints", async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const baseLoopStatus = {
      sessionId: "cs-1",
      running: true,
      state: "listening" as const,
      requestedProvider: "auto" as const,
      effectiveProvider: "openai_realtime" as const,
      degradedReason: null,
      model: "gpt-4o-realtime-preview",
      activeKeySlot: "primary" as const,
      startedAt: 1_700_000_000_000,
      lastFrameSeq: 12,
      framesSent: 3,
      audioChunksSent: 8,
      actionsExecuted: 1,
      lastTranscript: "Highlight Export",
      lastError: null,
    };
    const credsStatus = {
      preferredProvider: "auto" as const,
      standardFallbackReady: true,
      openai: {
        configured: true,
        primaryMasked: "sk-…abcd",
        fallbackConfigured: true,
        fallbackMasked: "sk-…ef99",
        baseUrl: null,
        realtimeUrl: null,
        source: "vault" as const,
      },
      gemini: { configured: false, primaryMasked: null, source: "none" as const },
      openVlm: { configured: false, endpointUrl: null },
    };

    const client = createComputerClient({
      baseUrl: "http://127.0.0.1:4317",
      request: async (path, init) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, method: init?.method ?? "GET", body });
        if (path === ComputerRoutes.liveLoopStart("cs-1") && init?.method === "POST") {
          return Response.json({ ...baseLoopStatus, requestedProvider: body.provider ?? "auto" });
        }
        if (path === ComputerRoutes.liveLoopInstruction("cs-1") && init?.method === "POST") {
          return Response.json({
            ...baseLoopStatus,
            liveRunId: body.liveRunId,
            framesCaptured: 5,
            framesDropped: 2,
            instructionsSent: 1,
            firstFeedbackMs: 45,
          });
        }
        if (path === ComputerRoutes.liveLoopStatus("cs-1") && (init?.method ?? "GET") === "GET") {
          return Response.json(baseLoopStatus);
        }
        if (path === ComputerRoutes.liveLoopStop("cs-1") && init?.method === "POST") {
          return Response.json({ ...baseLoopStatus, running: false, state: "idle", activeKeySlot: "none" });
        }
        if (path === ComputerRoutes.liveCredentials && (init?.method ?? "GET") === "GET") {
          return Response.json(credsStatus);
        }
        if (path === ComputerRoutes.liveCredentials && init?.method === "PUT") {
          return Response.json({ ...credsStatus, preferredProvider: body.preferredProvider ?? "auto" });
        }
        return new Response(null, { status: 404 });
      },
    });

    const started = await client.startLiveLoop!("cs-1", {
      provider: "openai_realtime",
      model: "gpt-4o-realtime-preview",
      voice: "alloy",
      maxFps: 5,
      maxEdge: 1024,
    });
    expect(started.running).toBe(true);
    expect(started.effectiveProvider).toBe("openai_realtime");
    expect(calls.at(-1)).toMatchObject({
      path: ComputerRoutes.liveLoopStart("cs-1"),
      method: "POST",
      body: { provider: "openai_realtime", model: "gpt-4o-realtime-preview", voice: "alloy", maxFps: 5, maxEdge: 1024 },
    });

    const status = await client.getLiveLoopStatus!("cs-1");
    expect(status.framesSent).toBe(3);
    expect(status.actionsExecuted).toBe(1);
    expect(status.liveRunId).toBeUndefined();
    const liveInput = { liveRunId: "run-one", commandId: "live-instruction-1", text: "Move the legend" };
    const accepted = await client.sendLiveInstruction!("cs-1", liveInput);
    expect(accepted).toMatchObject({
      liveRunId: "run-one",
      framesCaptured: 5,
      framesSent: 3,
      framesDropped: 2,
      instructionsSent: 1,
      firstFeedbackMs: 45,
    });
    expect(calls.at(-1)).toMatchObject({
      path: ComputerRoutes.liveLoopInstruction("cs-1"),
      method: "POST",
      body: liveInput,
    });

    const stopped = await client.stopLiveLoop!("cs-1");
    expect(stopped.running).toBe(false);
    expect(stopped.state).toBe("idle");

    const creds = await client.getLiveCredentials!();
    expect(creds.standardFallbackReady).toBe(true);
    expect(creds.openai.primaryMasked).toBe("sk-…abcd");

    const updated = await client.updateLiveCredentials!({
      preferredProvider: "standard_agent",
      openaiPrimaryKey: "sk-test-new-key-9999",
    });
    expect(updated.preferredProvider).toBe("standard_agent");
    expect(calls.at(-1)).toMatchObject({
      path: ComputerRoutes.liveCredentials,
      method: "PUT",
      body: { preferredProvider: "standard_agent", openaiPrimaryKey: "sk-test-new-key-9999" },
    });
  });
});
