// Shared by the in-process scheduling checks and their disposable SQLite writer.
import type { AutoResumeState } from "@ramulus/core";
import type { Executors } from "../application/agents/executors.ts";
import type { AgentRuntime } from "../application/agents/runtime.ts";
import { Scheduler } from "../application/scheduling/scheduler.ts";
import { fullCaps } from "../testing/controlled-adapter.ts";
import { openDb } from "./db.ts";
import { Repo } from "./repo.ts";
import { SchedulingRepo } from "./scheduling.ts";

export const now = Date.UTC(2026, 11, 14, 9);
export function openSchedulingFixture(file = ":memory:", clock = () => now) {
  const db = openDb(file);
  const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
  const store = new SchedulingRepo(db, repo);
  db.exec(`INSERT OR IGNORE INTO projects (id,name,personal,created_at) VALUES ('p','Project',0,0);
    INSERT OR IGNORE INTO workspaces (id,project_id,host_id,name,path,archived,created_at)
    VALUES ('ws','p','host','Workspace','/ws',0,0),('other','p','host','Other','/other',0,1);`);
  const launches: string[] = [];
  const states: [string, AutoResumeState][] = [];
  const runtime = {
    isActive: () => false,
    isStarting: () => false,
    isBusyForConfig: () => false,
    scheduledAccountNeedsReview: () => false,
    assertOpen() {},
    validateAttachments() {},
    setAutoResumeState(agentId: string, state: AutoResumeState) {
      states.push([agentId, state]);
    },
    startTurn(agentId: string) {
      launches.push(agentId);
      const index = (repo.latestTurn(agentId)?.index ?? 0) + 1;
      const id = `turn-${agentId}-${index}`;
      repo.saveTurn({ id, agentId, index, status: "running", startedAt: clock(), endedAt: null, message: null });
      return { id };
    },
  } as unknown as AgentRuntime;
  const executors = {
    info: () => ({ id: "fake", readiness: { status: "ready" }, capabilities: fullCaps }),
    adapter: () => ({ capabilities: () => fullCaps }),
  } as unknown as Executors;
  const scheduler = new Scheduler(
    store,
    { repo, runtime, executors, schedules: () => store.schedules() },
    {
      now: clock,
      canDispatch: (id) => id === "allowed",
    },
  );
  function close() {
    scheduler.close();
    if (db.open) db.close();
  }
  return { db, store, repo, scheduler, launches, runtime, executors, states, close };
}
