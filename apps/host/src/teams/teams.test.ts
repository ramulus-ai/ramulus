import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHostClient, createTeamConnection, createTeamServiceClient, generateTeamDevice } from "@ramulus/client";
import { type AgentEvent, type TeamChange, type TeamDirectory, TeamRegistration } from "@ramulus/core";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { executeCommand } from "../application/commands.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { teamService } from "../team-service/service.ts";
import type { TeamRunner } from "./runner.ts";
import { stageRunnerAttachments } from "./runner-attachments.ts";

const clean: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) await dispose();
});
async function listen(server: Server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  clean.push(close);
  return { origin: `http://127.0.0.1:${address.port}`, port: address.port, close };
}
async function directory() {
  const server = createServer();
  const { origin } = await listen(server);
  const db = new Database(":memory:");
  const service = teamService(db, origin, generateKeyPairSync("ed25519").privateKey);
  server.on("request", getRequestListener(service.app.fetch, { overrideGlobalObjects: false }));
  clean.push(() => {
    service.close();
    db.close();
  });
  const account = (id: string) => createTeamServiceClient(origin, service.provision(id, id));
  const admin = account("Alex"),
    guest = account("Robin");
  const { teamId } = await admin.create("Project");
  const team = () => admin.get(teamId);
  const change = async (action: TeamChange) => {
    await admin.update(await team(), action);
    return team();
  };
  const invite = await change({ type: "invite", account: "Robin" });
  const code = `${teamId}.${invite.invites[0]?.id}`;
  await expect(account("Casey").accept(code)).rejects.toMatchObject({ status: 403 });
  await guest.accept(code);
  await expect(guest.accept(code)).rejects.toMatchObject({ status: 403 });
  const register = async (serviceClient: typeof admin) => {
    const key = await generateTeamDevice();
    await serviceClient.update(
      await serviceClient.get(teamId),
      { type: "device", name: "Laptop", publicKey: key.publicKey },
      key,
    );
    const info = await serviceClient.get(teamId);
    const device = info.devices.find((d) => d.publicKey.x === key.publicKey.x);
    if (!device) throw Error("Missing device");
    return {
      ...device,
      key,
      connect: (data: TeamDirectory, index = 0) => createTeamConnection(data.hosts[index]!, device.deviceId, key),
    };
  };
  return { admin, guest, teamId, team, change, owner: await register(admin), member: await register(guest) };
}
function home() {
  const dir = mkdtempSync(join(tmpdir(), "teams-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function start(dir: string, runner?: TeamRunner, port = 0) {
  const host = createHost(
    {
      home: dir,
      dataDir: join(dir, "state"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port,
      webDist: null,
      hostName: "Studio",
    },
    { adapters: [], ...(runner ? { teamRunner: runner } : {}) },
  );
  let closed = false;
  const shutdown = async () => {
    if (!closed) {
      closed = true;
      await host.close();
    }
  };
  clean.push(shutdown);
  const http = await listen(
    createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false })),
    port,
  );
  const api = createHostClient({ baseUrl: http.origin, token: host.token }).teamSharing!;
  return {
    ...http,
    host,
    api,
    stop: async () => {
      await http.close();
      await shutdown();
    },
  };
}
async function setup(service: Awaited<ReturnType<typeof directory>>, runner?: TeamRunner) {
  const dir = home();
  const h = await start(dir, runner);
  for (const name of ["Shared", "Private"]) {
    const path = join(dir, name);
    mkdirSync(path);
    const r = await executeCommand(h.host, {
      type: "workspace.add",
      commandId: randomUUID(),
      path,
      name,
      projectId: null,
    });
    expect(r.error).toBeFalsy();
  }
  const status = await h.api.status();
  const workspaceId = status.workspaceOptions.find((w) => w.name === "Shared")!.id;
  const team = await service.change({ type: "enroll", host: { ...status.host, origin: h.origin } });
  const registration = TeamRegistration.parse(team.hosts.find((e) => e.hostId === status.host.hostId));
  const input = {
    revision: status.revision,
    registration,
    enabled: true,
    workspaceIds: [workspaceId],
    ceiling: "collaborate",
  } as const;
  if (!runner)
    await expect(h.api.update({ ...input, workspaceIds: [workspaceId] })).rejects.toMatchObject({ status: 409 });
  await h.api.update({ ...input, workspaceIds: [workspaceId], ceiling: runner ? "collaborate" : "read" });
  const grant = async (memberId: string, level: "read" | "collaborate" | "none") => {
    const team = await service.change({ type: "grant", memberId, enrollmentId: registration.enrollmentId, level });
    const revision = team.hosts.find((h) => h.enrollmentId === registration.enrollmentId)!.revision;
    await vi.waitFor(() => expect(h.host.team.policy.status().applied).toBe(revision), { timeout: 3000 });
    return team;
  };
  return { ...h, dir, grant, workspaceId };
}

it("reserves an account Host without access and publishes only operator-confirmed routes", async () => {
  const s = await directory();
  const dir = home(),
    h = await start(dir);
  const path = join(dir, "Shared");
  mkdirSync(path);
  await executeCommand(h.host, {
    type: "workspace.add",
    commandId: randomUUID(),
    path,
    name: "Shared",
    projectId: null,
  });
  const { host, revision, workspaceOptions } = await h.api.status();
  const id = workspaceOptions.find((w) => w.name === "Shared")!.id;
  const reserve = { type: "requestHost", host } as const;
  await expect(s.guest.update(await s.guest.get(s.teamId), reserve)).rejects.toMatchObject({ status: 403 });
  const first = await s.change(reserve);
  expect(first.hosts).toEqual([]);
  expect((await s.guest.get(s.teamId)).requests).toBeUndefined();
  const request = first.requests![0]!;
  expect(request).not.toHaveProperty("origin");
  await expect(s.change(reserve)).rejects.toMatchObject({ status: 409 });
  const grant = { type: "grant", memberId: s.member.memberId, level: "read" } as const;
  await expect(s.change({ ...grant, enrollmentId: request.enrollmentId })).rejects.toMatchObject({ status: 404 });
  await s.change({ type: "removeHost", enrollmentId: request.enrollmentId });
  const routes = [
    { kind: "tailscale" as const, origin: "https://studio.example" },
    { kind: "lan" as const, origin: h.origin },
  ];
  const confirm = (item: typeof request) =>
    h.api.update({
      registration: TeamRegistration.parse({ ...item, origin: routes[0]!.origin, routes }),
      revision,
      workspaceIds: [id],
      enabled: true,
      ceiling: "read",
    });
  await expect(confirm(request)).rejects.toMatchObject({ status: 503 });
  const next = (await s.change(reserve)).requests![0]!;
  await expect(confirm({ ...next, dataEpoch: "wrong" })).rejects.toMatchObject({ status: 403 });
  await confirm(next);
  const ready = await s.team();
  expect(ready.requests).toBeUndefined();
  expect(ready.hosts[0]).toMatchObject({ routes, confirmed: true, level: "none" });
  expect((await s.guest.get(s.teamId)).hosts).toEqual([]);
  await s.change({ ...grant, enrollmentId: next.enrollmentId });
  await vi.waitFor(() => expect(h.host.team.policy.status().applied).toBe(2));
  const entry = (await s.guest.get(s.teamId)).hosts[0]!;
  // Switch which approved address is reachable while the session is open.
  let down = "https://studio.example";
  const attempts: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    attempts.push(url.origin + url.pathname);
    if (url.origin === down) throw new TypeError("offline");
    return fetch(h.origin + url.pathname, init);
  };
  const connection = createTeamConnection(entry, s.member.deviceId, s.member.key, send);
  expect((await connection.snapshot()).workspaces.map((w) => w.id)).toEqual([id]);
  expect(attempts.filter((p) => p.endsWith("/session"))).toEqual([`${h.origin}/api/team/session`]);
  expect(connection.activeOrigin).toBe(h.origin);
  down = h.origin;
  expect((await connection.snapshot()).memberId).toBe(s.member.memberId);
  expect(attempts.at(-1)).toBe("https://studio.example/api/team/request");
  expect(connection.activeOrigin).toBe("https://studio.example");
  connection.close();
  const spoof = createTeamConnection({ ...entry, dataEpoch: "changed" }, s.member.deviceId, s.member.key, send);
  const count = attempts.length;
  await expect(spoof.snapshot()).rejects.toMatchObject({ code: "host_identity_changed" });
  expect(attempts.slice(count).every((p) => p.endsWith("/challenge"))).toBe(true);
  spoof.close();
});

it("keeps both Hosts, team devices and local operator authority separate", async () => {
  const s = await directory();
  const a = await setup(s),
    b = await setup(s);
  const member = s.member.memberId;
  const initial = await s.guest.get(s.teamId);
  expect(initial.hosts).toEqual([]);
  await expect(s.guest.update(initial, { type: "role", memberId: member, role: "admin" })).rejects.toMatchObject({
    status: 403,
  });
  await expect(s.change({ type: "remove", memberId: s.owner.memberId })).rejects.toMatchObject({
    code: "team_last_admin",
  });
  const team = await a.grant(member, "collaborate");
  expect((await s.guest.get(s.teamId)).hosts).toHaveLength(1);
  await expect(s.owner.connect(team).connect()).rejects.toMatchObject({ status: 403 });
  await expect(s.member.connect(team, 1).connect()).rejects.toMatchObject({ status: 403 });
  await expect(createTeamConnection(team.hosts[0]!, s.member.deviceId, s.owner.key).connect()).rejects.toMatchObject({
    status: 401,
  });
  const c = s.member.connect(team);
  const snapshot = await c.snapshot();
  expect(snapshot.level).toBe("read");
  expect(snapshot.workspaces.map((w) => w.name)).toEqual(["Shared"]);
  await expect(c.command({ type: "agent.create", workspaceId: a.workspaceId, text: "test" })).rejects.toMatchObject({
    status: 403,
  });
  const path = join(a.dir, "Shared");
  writeFileSync(join(path, "readme"), "visible");
  writeFileSync(join(path, ".env"), "hidden");
  symlinkSync(join(path, ".env"), join(path, "alias"));
  linkSync(join(path, ".env"), join(path, "copy"));
  expect((await c.files(a.workspaceId, "readme")).text).toBe("visible");
  for (const p of [".env", "alias", "copy", "../Private"])
    await expect(c.files(a.workspaceId, p)).rejects.toMatchObject({ status: 404 });
  await expect(c.files(b.workspaceId, "")).rejects.toMatchObject({ status: 404 });
  const { token } = await c.connect();
  for (const path of ["/api/snapshot", "/api/team/sharing"])
    expect((await fetch(a.origin + path, { headers: { authorization: `DPoP ${token}` } })).status).toBe(401);
  const pending = c.snapshot(snapshot.version);
  const rejected = expect(pending).rejects.toMatchObject({ status: expect.any(Number) });
  await a.grant(member, "none");
  await rejected;
  await expect(c.files(a.workspaceId, "readme")).rejects.toMatchObject({ status: 403 });
  const newly = await b.grant(member, "read");
  const connected = s.member.connect(newly, 1);
  expect((await connected.snapshot()).workspaces[0]?.id).toBe(b.workspaceId);
  const oldDir = join(b.dir, "Shared");
  renameSync(oldDir, join(b.dir, "Renamed"));
  mkdirSync(oldDir);
  writeFileSync(join(oldDir, "replacement"), "private");
  await expect(connected.files(b.workspaceId, "replacement")).rejects.toMatchObject({ status: 404 });
  const current = await b.api.status();
  const paused = await b.api.update({
    revision: current.revision,
    enabled: false,
    ceiling: "read",
    registration: current.registration,
    workspaceIds: [b.workspaceId],
  });
  expect(paused.enabled).toBe(false);
  await expect(connected.snapshot()).rejects.toMatchObject({ status: 404 });
  const resume = {
    revision: paused.revision,
    enabled: true,
    ceiling: "read" as const,
    registration: paused.registration,
    workspaceIds: [b.workspaceId],
  };
  await expect(b.api.update(resume)).rejects.toMatchObject({ status: 409 });
  const replacement = paused.workspaceOptions.find((w) => w.id === b.workspaceId)?.replacement;
  expect(replacement).toBeTruthy();
  await b.api.update({ ...resume, confirmRoots: { [b.workspaceId]: replacement! } });
  expect((await connected.files(b.workspaceId, "replacement")).text).toBe("private");
}, 20000);

it("indexes unexpanded shared directories and scopes Git status and patch reads to the grant", async () => {
  const s = await directory();
  const a = await setup(s);
  const c = s.member.connect(await a.grant(s.member.memberId, "read"));
  const root = join(a.dir, "Shared");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-b", "main");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "guide.md"), "old\n");
  git("add", "docs");
  git("-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-m", "seed");
  writeFileSync(join(root, "docs", "guide.md"), "new\n");
  writeFileSync(join(root, "credentials.json"), "hidden");
  writeFileSync(join(root, ".env"), "secret");
  symlinkSync(join(root, "docs"), join(root, "alias"));
  linkSync(join(root, ".env"), join(root, "copy"));
  expect((await c.snapshot()).capabilities).toEqual({ tree: true, changes: true, gitDiff: false });
  expect(await c.workspaceFiles(a.workspaceId)).toEqual({
    limited: false,
    files: [{ name: "guide.md", path: "docs/guide.md", kind: "file", size: null }],
  });
  expect(await c.workspaceChanges(a.workspaceId)).toMatchObject({
    branch: "main",
    files: [{ path: "docs/guide.md", status: "M" }],
  });
  await expect(c.workspaceDiff(a.workspaceId, "docs/guide.md", "unstaged")).rejects.toMatchObject({ status: 403 });
  const status = await a.api.status();
  const privateId = status.workspaceOptions.find((w) => w.name === "Private")!.id;
  await expect(c.workspaceFiles(privateId)).rejects.toMatchObject({ status: 404 });
  await expect(c.workspaceChanges(privateId)).rejects.toMatchObject({ status: 404 });
  await a.api.update({
    enabled: true,
    revision: status.revision,
    registration: status.registration,
    workspaceIds: [a.workspaceId],
    ceiling: "read",
    gitDiff: true,
  });
  const fresh = s.member.connect(await s.team());
  expect((await fresh.snapshot()).capabilities?.gitDiff).toBe(true);
  expect((await fresh.workspaceDiff(a.workspaceId, "docs/guide.md", "unstaged")).patch).toContain("-old\n+new");
  for (const path of ["docs", "alias/guide.md", "../Private/file", ".env", "copy", "credentials.json"])
    await expect(fresh.workspaceDiff(a.workspaceId, path, "unstaged")).rejects.toMatchObject({ status: 404 });
  await a.grant(s.member.memberId, "none");
  await expect(fresh.workspaceFiles(a.workspaceId)).rejects.toMatchObject({ status: 403 });
}, 20000);

it("validates the runner catalog, retains individual queued choices and projects only child lifecycle", async () => {
  const s = await directory();
  const pending: ((e: AgentEvent | null) => void)[] = [];
  const starts: Parameters<TeamRunner["start"]>[0][] = [];
  const runtime = {
    executor: "codex",
    model: "standard",
    models: [{ id: "standard" }, { id: "large", efforts: ["high"] }],
  };
  const a = await setup(s, {
    ready: () => true,
    describe: async () => runtime,
    start(turn, emit) {
      pending.push(emit);
      starts.push(turn);
      return { stop: vi.fn(), answer: vi.fn() };
    },
  });
  const c = s.member.connect(await a.grant(s.member.memberId, "collaborate"));
  expect((await c.snapshot()).runtime).toEqual(runtime);
  const create = { type: "agent.create", workspaceId: a.workspaceId, text: "hello" } as const;
  for (const selection of [{ model: "private" }, { model: "standard", effort: "high" }])
    await expect(c.command({ ...create, selection })).rejects.toMatchObject({ code: "team_model" });
  expect(starts).toHaveLength(0);
  const { threadId } = await c.command(create);
  const selection = { model: "large", effort: "high" };
  await c.command({ type: "agent.send", threadId, text: "test", selection });
  pending[0]!({
    type: "subagent.started",
    subagentId: "native-private",
    title: "Review",
    parentToolCallId: null,
    prompt: "private",
  });
  pending[0]!({
    type: "subagent.started",
    subagentId: "native-child",
    title: "Check",
    parentSubagentId: "native-private",
    parentToolCallId: null,
  });
  pending[0]!({
    type: "subagent.done",
    subagentId: "native-child",
    status: "completed",
    summary: "private",
    output: "private",
  });
  pending[0]!({ type: "turn.done", status: "completed", message: null });
  const snapshot = await c.snapshot();
  const children = snapshot.threads[0]?.turns[0]?.children;
  expect(children).toMatchObject([
    { title: "Review", status: "interrupted" },
    { title: "Check", parent: children?.[0]?.id, status: "completed" },
  ]);
  expect(JSON.stringify(children)).not.toContain("private");
  expect(starts[0]?.selection).toBeUndefined();
  expect(starts[1]?.selection).toEqual(selection);
  expect(snapshot.threads[0]?.turns[1]?.selection).toEqual(selection);
}, 20000);

it("attributes queued work, limits approvals and stops, and recovers receipts without replay", async () => {
  const s = await directory();
  const events: ((event: AgentEvent | null) => void)[] = [];
  const stop = vi.fn(),
    answer = vi.fn();
  const runner: TeamRunner = {
    ready: () => true,
    start(_turn, event) {
      events.push(event);
      return { stop, answer };
    },
  };
  const a = await setup(s, runner);
  await a.grant(s.member.memberId, "collaborate");
  const team = await a.grant(s.owner.memberId, "collaborate");
  const requests: string[] = [];
  const one = createTeamConnection(team.hosts[0]!, s.member.deviceId, s.member.key, async (url, init) => {
    const response = await fetch(url, init);
    if (String(url).endsWith("/request")) {
      const { type } = JSON.parse(String(init?.body));
      requests.push(type);
      if (requests.length === 1 && type === "command" && response.ok) {
        // The write committed, but the tab never received the response.
        await response.text();
        throw new TypeError("connection lost");
      }
    }
    return response;
  });
  const two = s.owner.connect(team);
  const command = { type: "agent.create", workspaceId: a.workspaceId, text: "first" } as const;
  const first = await one.command(command, "first");
  expect(requests).toEqual(["command", "receipt"]);
  expect(await one.command(command, "first")).toEqual(first);
  await expect(two.receipt("first")).rejects.toMatchObject({ status: 404 });
  const { threadId } = first;
  const second = await two.command({ type: "agent.send", threadId, text: "next" });
  await two.command({ type: "agent.followUp.edit", threadId, expectedTurnId: second.turnId, text: "second" });
  expect(events).toHaveLength(1);
  events[0]!({
    type: "permission.requested",
    toolCallId: null,
    requestId: "approve",
    title: "Review",
    detail: null,
    options: [
      { id: "allow", label: "Allow", kind: "allow_once" },
      { id: "always", label: "Always", kind: "allow_always" },
      { id: "login", label: "Sign in", kind: "allow_once", requiresUserInput: true },
    ],
  });
  const view = (await two.snapshot()).threads[0]!;
  expect(view.createdByMemberId).toBe(s.member.memberId);
  expect(view.turns[0]?.requests).toEqual([]);
  expect(view.turns[1]).toMatchObject({ text: "second", status: "queued", authorMemberId: s.owner.memberId });
  const approval = {
    type: "agent.answer",
    threadId,
    expectedTurnId: first.turnId,
    requestId: "approve",
    answer: { kind: "permission", optionId: "allow" },
  } as const;
  await expect(two.command(approval)).rejects.toMatchObject({ status: 403 });
  for (const optionId of ["always", "login"])
    await expect(one.command({ ...approval, answer: { kind: "permission", optionId } })).rejects.toMatchObject({
      status: 403,
    });
  await one.command(approval);
  expect(answer).toHaveBeenCalledOnce();
  events[0]!({
    type: "question.requested",
    requestId: "ask",
    questions: [
      {
        id: "choice",
        header: null,
        prompt: "Which?",
        options: [{ label: "A", description: null }],
        multiSelect: false,
        allowOther: false,
      },
    ],
  });
  const reply = (choice: string) =>
    one.command({ ...approval, requestId: "ask", answer: { kind: "question", answers: { choice: [choice] } } });
  await expect(reply("B")).rejects.toMatchObject({ status: 400 });
  await reply("A");
  expect(answer).toHaveBeenCalledTimes(2);
  events[0]!({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(events).toHaveLength(2));
  await expect(one.command({ type: "agent.stop", threadId, expectedTurnId: first.turnId })).rejects.toMatchObject({
    status: 409,
  });
  expect(stop).not.toHaveBeenCalled();
  const queued = await two.command({ type: "agent.send", threadId, text: "third" });
  await a.grant(s.owner.memberId, "none");
  const revoked = (await one.snapshot()).threads[0]?.turns.find((turn) => turn.turnId === queued.turnId);
  expect(revoked?.status).toBe("interrupted");
  expect(stop).toHaveBeenCalledOnce();
  events[1]!(null);
  expect((await one.snapshot()).threads[0]?.turns[1]?.status).toBe("unknown");
  await a.stop();
  const reopened = await start(a.dir, runner, a.port);
  await vi.waitFor(() => expect(reopened.host.team.policy.status().applied).toBeGreaterThan(0));
  const back = s.member.connect(team);
  expect(await back.receipt("first")).toEqual(first);
  expect((await back.snapshot()).threads[0]?.turns).toHaveLength(3);
  expect(events).toHaveLength(2);
}, 20000);

it("saves only approved text with a live grant, optimistic concurrency and recoverable receipts", async () => {
  const s = await directory();
  const a = await setup(s, { ready: () => true, start: vi.fn() });
  const w = a.workspaceId;
  const root = join(a.dir, "Shared");
  writeFileSync(join(root, "notes.md"), "first");
  writeFileSync(join(root, ".env"), "hidden");
  writeFileSync(join(root, "binary"), Buffer.from([0xff]));
  symlinkSync(join(root, "notes.md"), join(root, "alias"));
  linkSync(join(root, ".env"), join(root, "other"));
  const old = s.member.connect(await a.grant(s.member.memberId, "collaborate"));
  const expectedVersion = (await old.files(w, "notes.md")).version!;
  expect((await old.snapshot()).capabilities?.fileWrite).toBeFalsy();
  await expect(old.writeFile(w, "notes.md", "wrong", { expectedVersion })).rejects.toMatchObject({ status: 403 });
  const status = await a.api.status();
  await a.api.update({
    registration: status.registration,
    revision: status.revision,
    enabled: true,
    ceiling: "collaborate",
    workspaceIds: [w],
    fileWrite: true,
  });
  const team = await a.grant(s.owner.memberId, "read");
  const reader = s.owner.connect(team);
  await expect(reader.writeFile(w, "notes.md", "wrong", { expectedVersion })).rejects.toMatchObject({ status: 403 });
  let failed = false;
  const writer = createTeamConnection(team.hosts[0]!, s.member.deviceId, s.member.key, async (url, init) => {
    const response = await fetch(url, init);
    if (!failed && typeof init?.body === "string" && JSON.parse(init.body).type === "writeFile" && response.ok) {
      failed = true;
      throw new TypeError("response lost");
    }
    return response;
  });
  const view = await writer.snapshot();
  expect(view.capabilities?.fileWrite).toBe(true);
  const commandId = randomUUID();
  const bytes = "文".repeat(70000);
  const saved = await writer.writeFile(w, "notes.md", bytes, { expectedVersion, commandId });
  expect(failed).toBe(true);
  expect((await reader.files(w, "notes.md")).text).toBe(bytes);
  const fileRevision = (await writer.snapshot(view.version)).workspaces[0]?.fileRevision;
  expect(fileRevision).toBeTruthy();
  expect(fileRevision).not.toBe(commandId);
  await expect(reader.fileReceipt(commandId)).rejects.toMatchObject({ status: 403 });
  await expect(writer.writeFile(w, "notes.md", bytes, { expectedVersion, commandId })).resolves.toEqual(saved);
  await expect(writer.writeFile(w, "notes.md", "different", { expectedVersion, commandId })).rejects.toMatchObject({
    status: 409,
  });
  await expect(writer.writeFile(w, "notes.md", "stale", { expectedVersion })).rejects.toMatchObject({
    code: "file_conflict",
    current: { version: saved.version },
  });
  for (const bad of [".env", "../Private/test", "other", "alias", "missing", "binary"]) {
    await expect(writer.writeFile(w, bad, "no", { expectedVersion })).rejects.toMatchObject({
      status: bad === "binary" ? 413 : 404,
    });
  }
  await expect(writer.writeFile(w, "notes.md", "\0", { expectedVersion: saved.version })).rejects.toMatchObject({
    status: 413,
  });
  const results = await Promise.allSettled(
    ["a", "b"].map((text) => writer.writeFile(w, "notes.md", text, { expectedVersion: saved.version })),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await a.grant(s.member.memberId, "none");
  await expect(writer.fileReceipt(commandId)).rejects.toMatchObject({ status: 401 });
  await expect(writer.fileReceipt(commandId)).rejects.toMatchObject({ status: 403 });
}, 20000);

it("keeps uploads private until sent, then serves signed attachment reads and queues the original bytes", async () => {
  const s = await directory();
  const starts: Parameters<TeamRunner["start"]>[] = [];
  const a = await setup(s, {
    ready: () => true,
    describe: async () => ({ executor: "codex", model: null, models: [], attachments: true }),
    start(...args) {
      starts.push(args);
      return { stop: vi.fn(), answer: vi.fn() };
    },
  });
  const w = a.workspaceId;
  const author = s.member.connect(await a.grant(s.member.memberId, "collaborate"));
  const team = await a.grant(s.owner.memberId, "collaborate");
  const peer = s.owner.connect(team);
  const payload = { kind: "file", name: "notes.txt", mime: "text/plain", data: new Blob(["shared content"]) } as const;
  const privateRef = a.host.attachments.create(w, { ...payload, bytes: Buffer.from("shared content") });
  expect((await author.snapshot()).capabilities?.attachments).toBe(true);
  const ref = await author.uploadAttachment(w, payload);
  expect(ref.id).not.toBe(privateRef.id);
  expect(await (await author.readAttachment(w, ref.id)).text()).toBe("shared content");
  await expect(peer.readAttachment(w, ref.id)).rejects.toMatchObject({ status: 404 });
  const command = { type: "agent.create", workspaceId: w, text: "", attachmentIds: [ref.id] } as const;
  await expect(peer.command({ ...command, attachmentIds: [ref.id] })).rejects.toMatchObject({ status: 404 });
  await expect(author.command({ ...command, attachmentIds: [privateRef.id] })).rejects.toMatchObject({ status: 404 });
  await expect(author.readAttachment(w, privateRef.id)).rejects.toMatchObject({ status: 404 });
  await expect(author.uploadAttachment("different", payload)).rejects.toMatchObject({ status: 404 });
  const { threadId } = await author.command({ ...command, attachmentIds: [ref.id] });
  expect(starts[0]?.[0]).toMatchObject({ text: "", attachments: [ref] });
  expect(starts[0]?.[2]).toEqual([a.host.attachments.get(ref.id)?.filePath]);
  const after = await peer.snapshot();
  expect(after.threads[0]?.turns[0]?.attachments).toEqual([ref]);
  expect(JSON.stringify(after)).not.toContain(a.dir);
  const queued = await author.command({ type: "agent.send", threadId, text: "later", attachmentIds: [ref.id] });
  await author.command({ type: "agent.followUp.edit", threadId, expectedTurnId: queued.turnId, text: "edited" });
  starts[0]?.[1]({ type: "turn.done", status: "completed", message: null });
  await vi.waitFor(() => expect(starts[1]?.[0]).toMatchObject({ text: "edited", attachments: [ref] }));
  const reader = s.owner.connect(await a.grant(s.owner.memberId, "read"));
  expect(await (await reader.readAttachment(w, ref.id)).text()).toBe("shared content");
  await expect(reader.uploadAttachment(w, payload)).rejects.toMatchObject({ status: 403 });
  await a.grant(s.owner.memberId, "none");
  await expect(reader.readAttachment(w, ref.id)).rejects.toMatchObject({ status: 401 });
  await expect(reader.readAttachment(w, ref.id)).rejects.toMatchObject({ status: 403 });
}, 20000);

it("stages verified runner bytes in a private per-turn folder and deletes them on close", async () => {
  const content = Buffer.from("hello");
  const ref = {
    id: "att",
    kind: "file" as const,
    name: "note.txt",
    mime: "text/plain",
    size: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
  async function* chunks() {
    yield content.subarray(0, 2).toString("base64");
    yield content.subarray(2).toString("base64");
  }
  const staged = await stageRunnerAttachments([ref], chunks());
  const path = staged.attachments[0]!.filePath;
  try {
    expect(readFileSync(path)).toEqual(content);
  } finally {
    await staged.close();
  }
  expect(existsSync(path)).toBe(false);
  await expect(stageRunnerAttachments([{ ...ref, sha256: "0".repeat(64) }], chunks())).rejects.toThrow();
  await expect(stageRunnerAttachments([{ ...ref, size: 9 }], chunks())).rejects.toThrow();
});
