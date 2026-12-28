import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAdapter } from "@ramulus/agents";
import type { Agent } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { executeCommand } from "../commands.ts";

it.each(["read-only", "lower ceiling", "peer revoked", "archived"] as const)(
  "rechecks the caller in the native fork transaction after writer handoff (%s)",
  async (change) => {
    const home = await mkdtemp(join(tmpdir(), "fork-access-"));
    const adapter = createFakeAdapter({ id: "codex", capabilities: { fork: true, forkMaterialization: "eager" } });
    const host = createHost(
      {
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        host: "127.0.0.1",
        port: 0,
        hostName: "Fork access test",
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    try {
      await host.executors.refresh();
      const { repo, agentAccess } = host;
      const now = Date.now();
      const source: Agent = {
        id: "source",
        workspaceId: repo.workspaces()[0]!.id,
        title: "Source",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        allowedPeerHostIds: ["peer"],
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: { executor: "codex", nativeId: "parent-thread" },
        createdAt: now,
        updatedAt: now,
      };
      const caller = { ...source, id: "caller", nativeRef: null };
      repo.write(() => {
        repo.saveAgent(source);
        repo.saveAgent(caller);
        repo.saveTurn({
          id: "turn",
          agentId: source.id,
          index: 1,
          status: "completed",
          startedAt: now,
          endedAt: now,
          message: null,
        });
      });
      const principal = agentAccess.principalForAgent(caller.id)!;
      const lookup = agentAccess.principalForAgent.bind(agentAccess);
      const checks: boolean[] = [];
      vi.spyOn(agentAccess, "principalForAgent").mockImplementation((id, opts) => {
        if (id === caller.id) checks.push(repo.db.inTransaction);
        return lookup(id, opts);
      });
      const open = adapter.fork!;
      adapter.fork = async (ref, opts) => {
        const session = await open(ref, opts);
        return {
          ...session,
          async close() {
            await session.close();
            repo.write(() => {
              if (change === "archived") repo.saveAgent({ ...caller, archived: true });
              else if (change === "peer revoked") repo.saveAgent({ ...caller, allowedPeerHostIds: [] });
              else repo.saveAgent({ ...caller, permissionMode: change === "read-only" ? "read-only" : "ask" });
            });
          },
        };
      };
      const fork = () =>
        executeCommand(
          { ...host, authority: { id: caller.id, agentPrincipal: principal } },
          { type: "agent.fork", commandId: "native-revoked", agentId: source.id, mode: "native" },
        );
      const rejected = await fork();
      expect(rejected).toMatchObject({ status: "rejected", error: { code: "forbidden" } });
      expect(checks).toEqual([true]);
      expect(repo.agents().some((agent) => agent.forkOf === source.id)).toBe(false);
      expect(await fork()).toEqual(rejected);
      expect(adapter.sessions).toHaveLength(1);
      expect(adapter.sessions[0]?.closed).toBe(true);
    } finally {
      await host.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);
