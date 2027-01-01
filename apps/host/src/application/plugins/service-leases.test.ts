import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { prepareBun } from "../../plugins/bun-runtime.ts";
import { createDarwinScriptRuntime, supportsDarwinRuntime } from "../../plugins/quickjs-runner.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";

it.runIf(supportsDarwinRuntime())(
  "stops both services and their children in safe mode and holds each lease until its own reconciliation",
  async ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "plugin-service-leases-"));
    const home = join(root, "home"),
      git = join(root, "git");
    mkdirSync(home);
    mkdirSync(git);
    execFileSync("git", ["init", "-q"], {
      cwd: git,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    const pluginBun = await prepareBun();
    let crashes: number[] | undefined;
    const boot = () =>
      createHost(
        {
          home,
          host: "127.0.0.1",
          port: 0,
          dataDir: join(root, "host"),
          hostName: "Services",
          personalDir: join(root, "personal"),
          webDist: null,
        },
        {
          adapters: [createControlledAdapter("claude")],
          probeOnStart: false,
          nativeSyncHome: home,
          pluginScripts: createDarwinScriptRuntime(),
          pluginBun: (options) =>
            pluginBun({
              ...options,
              failures: {
                ...options.failures,
                read: (workspace, id) => crashes ?? options.failures.read(workspace, id),
              },
            }),
        },
      );
    let host = boot();
    onTestFinished(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    let app = createApp(host);
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: host.token,
      fetch: (input, init) =>
        Promise.resolve(
          app.fetch(input instanceof Request ? input : new Request(input, init), {
            incoming: { socket: { remoteAddress: "127.0.0.1" } },
          }),
        ),
    });
    const api = client.plugins!;
    const workspaceId = (await client.command("workspace.add", { projectId: null, path: git, name: "fixture" })).result!
      .workspaceId!;
    const install = async (name: string) => {
      const source = (revision: number) => `import {defineHost,schema} from "ramulus";
import {appendFileSync} from "node:fs";
import {join} from "node:path";
export const meta={title:"${name}",uses:["host.full"]};
export const host=defineHost({tools:{
  listen:{input:schema.object({}),output:schema.boolean(),sample:true,service:true},
  ping:{input:schema.object({}),output:schema.boolean(),sample:true},
}},async({directory})=>({tools:{
  async ping(){return ${revision === 1}},
  async listen(_,ctx){
    const child=Bun.spawn(["/bin/sleep","60"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});
    appendFileSync(join(directory,"${name}"),process.pid+" "+child.pid+"\\n");
    await new Promise<void>(resolve=>ctx.signal.addEventListener("abort",()=>resolve(),{once:true}));
    child.kill();
    await child.exited;
    return true;
  }
}}));`;
      const draftId = (await client.command("plugin.draft.create", { workspaceId, title: name })).result!.draftId!;
      const activate = async (revision: number) => {
        const { blobId } = await api.upload(workspaceId, draftId, source(revision));
        await client.command("plugin.draft.checkpoint", {
          workspaceId,
          draftId,
          baseRevision: revision - 1,
          files: [{ path: "plugin.ts", blobId }],
          deletes: [],
        });
        await vi.waitFor(
          async () => expect(await api.draft(workspaceId, draftId)).toMatchObject({ status: "ready", revision }),
          {
            timeout: 12000,
          },
        );
        const digest = (await api.draft(workspaceId, draftId)).previewDigest!;
        const proposalId = (
          await client.command("plugin.propose", {
            workspaceId,
            draftId,
            digest,
            revision,
            requestedActions: ["listen", "ping"],
          })
        ).result!.proposalId!;
        const { systemReview, expectedGeneration } = await api.proposal(workspaceId, proposalId);
        const base = { workspaceId, digest, expectedGeneration };
        const operationId = (
          await client.command("plugin.prepare", {
            ...base,
            proposalId,
            ...(systemReview ? { systemReview: systemReview.binding } : {}),
          })
        ).result!.operationId!;
        expect((await client.command("plugin.activate", { ...base, operationId })).status).toBe("accepted");
      };
      await activate(1);
      const describe = async () => (await api.describe(workspaceId, draftId, "listen")).systemAccess!;
      const scope = async (actionId = "listen") => {
        const { installation, systemAccess } = await api.describe(workspaceId, draftId, actionId);
        return {
          workspaceId,
          installationId: draftId,
          digest: installation.digest,
          expectedGeneration: installation.generation,
          binding: systemAccess!.binding,
        };
      };
      return {
        draftId,
        scope,
        activate,
        describe,
        trust: async (trusted = true) => {
          const input = { ...(await scope()), actionId: "listen", agents: [], trusted };
          expect((await client.command("plugin.host.trust", input)).status).toBe("accepted");
        },
        start: async () =>
          client.command("plugin.service.start", { ...(await scope()), seconds: 60, serviceId: "listen" }),
        reconcile: async (runId: string) =>
          client.command("plugin.service.reconcile", { ...(await scope()), serviceId: "listen", runId }),
        pids: () =>
          existsSync(join(git, name))
            ? readFileSync(join(git, name), "utf8")
                .trim()
                .split("\n")
                .map((line) => line.split(" ").map(Number))
            : [],
      };
    };
    const a = await install("Alpha"),
      b = await install("Beta");
    await a.trust();
    await b.trust();
    const wrongStart = { ...(await a.scope("ping")), seconds: 60, serviceId: "listen" };
    expect((await client.command("plugin.service.start", wrongStart)).error?.code).toBe("consent_expired");
    // A paused group rejects before dispatch. Only a new, explicit start
    // should run once the budget is available again.
    const now = Date.now();
    crashes = [now - 120000, now - 60000, now];
    const retryAt = now + 180000;
    const paused = (await a.start()).result!.runId!;
    await vi.waitFor(async () =>
      expect(await api.run(workspaceId, paused)).toMatchObject({
        status: "failed",
        diagnostic: { code: "host_cooldown", retry: "none", retryAt },
      }),
    );
    expect(await api.run(workspaceId, paused)).not.toHaveProperty("systemCall");
    expect(await a.describe()).toMatchObject({
      serviceIssue: "host_cooldown",
      serviceIssueRunId: paused,
      serviceRetryAt: retryAt,
      trusted: true,
    });
    expect((await a.reconcile(paused)).status).toBe("rejected");
    expect(a.pids()).toHaveLength(0);
    crashes = undefined;
    const first = (await a.start()).result!.runId!;
    const peer = (await b.start()).result!.runId!;
    await vi.waitFor(() => expect([a.pids().length, b.pids().length]).toEqual([1, 1]), { timeout: 8000 });
    const [worker, childA] = a.pids()[0]!,
      [workerB, childB] = b.pids()[0]!;
    expect(workerB).toBe(worker);
    const members = new Set([worker!, childA!, childB!]);
    expect(members.size).toBe(3);
    for (const pid of members) {
      expect(pid).toBeGreaterThan(1);
      expect(process.kill(pid, 0)).toBe(true);
    }
    const safety = async (enabled: boolean, expectedRevision: number) =>
      expect((await client.command("plugin.safeMode", { workspaceId, enabled, expectedRevision })).status).toBe(
        "accepted",
      );
    await safety(true, 0);
    await vi.waitFor(
      () => {
        for (const pid of members) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      },
      { timeout: 5000 },
    );
    await safety(false, 1);
    await a.trust();
    await b.trust();
    expect((await a.start()).error?.code).toBe("outcome_unknown");
    for (const runId of [first, peer]) {
      expect(await api.run(workspaceId, runId)).toMatchObject({
        status: "outcome_unknown",
        diagnostic: { code: "outcome_unknown", retry: "reconcile" },
      });
    }
    // Evict the service from the ten-item activity ring, then reopen SQLite.
    for (let i = 0; i < 11; i++) {
      const ping = await client.command("plugin.invoke", {
        workspaceId,
        installationId: a.draftId,
        generation: 1,
        actionId: "ping",
        input: {},
        resourceRefs: [],
      });
      await vi.waitFor(async () => expect((await api.run(workspaceId, ping.result!.runId!)).status).toBe("succeeded"), {
        timeout: 5000,
      });
    }
    await host.close();
    host = boot();
    app = createApp(host);
    expect(await a.describe()).toMatchObject({ serviceIssue: "outcome_unknown", serviceIssueRunId: first });
    expect((await a.start()).error?.code).toBe("outcome_unknown");
    expect((await a.reconcile(peer)).error?.code).toBe("consent_expired");
    const wrongRecovery = { ...(await a.scope("ping")), serviceId: "listen", runId: first };
    expect((await client.command("plugin.service.reconcile", wrongRecovery)).error?.code).toBe("consent_expired");
    const acknowledgement = await a.reconcile(first);
    expect(acknowledgement.status).toBe("accepted");
    expect(await api.run(workspaceId, first)).toMatchObject({
      status: "outcome_unknown",
      serviceRecovery: { commandId: acknowledgement.commandId },
    });
    expect((await b.start()).error?.code).toBe("outcome_unknown");
    expect(b.pids()).toHaveLength(1);
    const replacement = await a.start();
    expect(replacement.status).toBe("accepted");
    await vi.waitFor(() => expect(a.pids()).toHaveLength(2), { timeout: 5000 });
    expect(
      (
        await client.command("plugin.service.stop", {
          workspaceId,
          installationId: a.draftId,
          expectedGeneration: 1,
          serviceId: "listen",
          runId: first,
        })
      ).status,
    ).toBe("rejected");
    expect((await a.describe()).service?.runId).toBe(replacement.result!.runId);
    await a.trust(false);
    await vi.waitFor(
      () => {
        for (const pid of a.pids()[1]!) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      },
      { timeout: 5000 },
    );
    await vi.waitFor(async () => expect((await a.describe()).serviceIssueRunId).toBe(replacement.result!.runId), {
      timeout: 5000,
    });
    await a.trust();
    expect((await a.reconcile(first)).error?.code).toBe("consent_expired");
    expect((await a.start()).error?.code).toBe("outcome_unknown");
    expect(a.pids()).toHaveLength(2);
    // An update must not silently release an older unresolved lease. Only
    // the freshly approved version may acknowledge the exact original run.
    const old = await b.scope();
    await b.activate(2);
    if (!(await b.describe()).trusted) await b.trust();
    const current = await b.scope();
    expect(current.digest).not.toBe(old.digest);
    expect(current.expectedGeneration).toBe(2);
    expect(
      (await client.command("plugin.service.reconcile", { ...old, serviceId: "listen", runId: peer })).status,
    ).toBe("rejected");
    expect((await b.start()).error?.code).toBe("outcome_unknown");
    // Normal collection retains unknown runs. Simulate a missing run row
    // to ensure the durable lease alone still supports explicit recovery.
    host.repo.write(() => host.repo.plugins.eraseRecord(workspaceId, "run", peer));
    await host.close();
    host = boot();
    app = createApp(host);
    expect((await b.start()).error?.code).toBe("outcome_unknown");
    const approved = await b.reconcile(peer);
    expect(approved.status).toBe("accepted");
    expect(await api.run(workspaceId, peer)).toMatchObject({
      generation: 1,
      status: "outcome_unknown",
      serviceRecovery: { commandId: approved.commandId },
    });
    expect((await b.describe()).serviceIssue).toBeUndefined();
    expect(b.pids()).toHaveLength(1);
  },
  60000,
);
