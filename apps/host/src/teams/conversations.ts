import { randomUUID } from "node:crypto";
import {
  type AgentEvent,
  allowsTeamSelection,
  type NativeRef,
  TEAM_PROTOCOL,
  TeamAttachment,
  type TeamCommand,
  type TeamFileWrite,
  type TeamReceipt,
  type TeamSnapshot,
  TeamThread,
  type TeamTurn,
} from "@ramulus/core";
import type { AttachmentStore, CreateAttachmentInput } from "../storage/attachments.ts";
import type { PolicyOptions, TeamPolicy, TeamPrincipal } from "./policy.ts";
import { digest, requireTeam, TeamFault } from "./proofs.ts";
import type { TeamRun, TeamRunner } from "./runner.ts";

type SavedFile = { version: string; size: number };
type FileReceipt = { workspaceId: string; hash: string; saved?: SavedFile };
// The HTTP layer supplies the same stateless file implementation as the read routes.
type TeamFileWriter = (root: string, input: TeamFileWrite, authorize: (commit: boolean) => void) => Promise<SavedFile>;
function uploadScope(actor: TeamPrincipal, workspaceId: string) {
  // Never deduplicate by a personal or another member’s Workspace ID.
  return `team:${actor.authorityId}:${workspaceId}`;
}
type StoredTurn = TeamTurn & { owner: TeamPrincipal };
type Thread = Omit<TeamThread, "turns"> & { turns: StoredTurn[]; ref: NativeRef | null };
type StoredReceipt = TeamReceipt & { hash: string; authorityId: string; workspaceId: string };
const pending = (t: StoredTurn) => t.status === "queued" || t.status === "running" || t.status === "stopping";

function closeChildren(turn: StoredTurn) {
  for (const child of turn.children ?? []) {
    if (child.status === "running" || child.status === "waiting" || child.status === "idle")
      child.status = "interrupted";
  }
}

export class TeamConversations {
  private readonly repo: PolicyOptions["repo"];
  private readonly runner: TeamRunner;
  private readonly policy: TeamPolicy;
  private readonly spaces: PolicyOptions["workspaces"];
  private readonly attachments: AttachmentStore;
  private readonly fileRevisions = new Map<string, string>();
  private readonly active = new Map<string, { turn: string; run: TeamRun }>();
  private readonly listeners = new Set<() => void>();
  private threads: Thread[] = [];
  private enrollment = "";
  private version = randomUUID();
  private closed = false;
  constructor(opts: PolicyOptions, policy: TeamPolicy, runner: TeamRunner, attachments: AttachmentStore) {
    this.attachments = attachments;
    this.repo = opts.repo;
    this.spaces = opts.workspaces;
    this.policy = policy;
    this.runner = runner;
  }
  private visible() {
    const roots = this.policy.roots;
    return this.spaces().filter((s) => Object.hasOwn(roots, s.id) && s.identity === roots[s.id]);
  }
  root(workspaceId: string) {
    const w = this.visible().find((s) => s.id === workspaceId);
    requireTeam(w, 404);
    return w.path;
  }
  private publish() {
    this.version = randomUUID();
    for (const wake of this.listeners) wake();
  }
  private save() {
    if (this.enrollment) this.repo.setKv(`team.threads.${this.enrollment}`, this.threads);
  }
  reconcile() {
    const id = this.policy.enrollment;
    if (this.enrollment !== id) {
      for (const { run } of this.active.values()) run.stop();
      this.active.clear();
      this.fileRevisions.clear();
      this.enrollment = id;
      this.threads = id ? (this.repo.getKv<Thread[]>(`team.threads.${id}`) ?? []) : [];
      // Never repeat work whose side effects may have survived a restart.
      for (const th of this.threads)
        for (const t of th.turns)
          if (pending(t)) {
            t.status = t.status === "queued" ? "interrupted" : "unknown";
            closeChildren(t);
            t.requests = [];
          }
      this.save();
    }
    if (!this.enrollment) {
      this.publish();
      return;
    }
    const visible = new Set(this.visible().map((s) => s.id));
    let changed = false;
    for (const th of this.threads)
      for (const t of th.turns) {
        if (!pending(t) || (this.policy.current(t.owner) && visible.has(th.workspaceId))) continue;
        t.requests = [];
        changed = true;
        if (t.status === "queued") t.status = "interrupted";
        else {
          t.status = "stopping";
          this.active.get(th.threadId)?.run.stop();
        }
      }
    if (changed) this.save();
    this.publish();
  }
  async snapshot(actor: TeamPrincipal, after: string | undefined, signal: AbortSignal): Promise<TeamSnapshot> {
    if (after === this.version && !signal.aborted) {
      requireTeam(this.listeners.size < 500, 429);
      await new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(timer);
          this.listeners.delete(end);
          signal.removeEventListener("abort", end);
          resolve();
        };
        const timer = setTimeout(end, 15000);
        this.listeners.add(end);
        signal.addEventListener("abort", end, { once: true });
      });
    }
    requireTeam(this.policy.current(actor), 403);
    const description = await this.runtime();
    const attachments = description?.attachments;
    requireTeam(this.policy.current(actor), 403);
    const workspaces = this.visible().map(({ id, name }) => ({ id, name, fileRevision: this.fileRevisions.get(id) }));
    const threads = this.threads
      .filter((th) => workspaces.some((w) => w.id === th.workspaceId))
      .map((stored) => {
        const thread = TeamThread.parse(stored);
        for (const t of thread.turns)
          if (t.startedByMemberId !== actor.memberId || actor.level !== "collaborate") t.requests = [];
        return thread;
      });
    return {
      protocol: TEAM_PROTOCOL,
      authorityId: actor.authorityId,
      memberId: actor.memberId,
      level: actor.level,
      sharingRevision: this.policy.scope.revision,
      expiresAt: this.policy.expiresAt,
      members: this.policy.members,
      version: this.version,
      capabilities: {
        tree: true,
        changes: true,
        gitDiff: !!this.policy.scope.gitDiff,
        ...(actor.level === "collaborate" && this.policy.scope.fileWrite && { fileWrite: true }),
        ...(actor.level === "collaborate" && attachments && { attachments: true }),
      },
      ...(description && {
        runtime: { executor: description.executor, model: description.model, models: description.models },
      }),
      workspaces,
      threads,
    };
  }
  private async runtime() {
    if (this.policy.scope.ceiling !== "collaborate" || !this.runner.ready()) return;
    return this.runner.describe?.().catch(() => undefined);
  }
  fileReceipt(actor: TeamPrincipal, id: string, hash?: string) {
    requireTeam(actor.level === "collaborate" && this.policy.scope.fileWrite && this.policy.current(actor));
    const hit = this.repo.getKv<FileReceipt>(`team.file.${actor.authorityId}.${id}`);
    requireTeam(hit, 404);
    this.root(hit.workspaceId);
    requireTeam(!hash || hit.hash === hash, 409);
    requireTeam(hit.saved, 503, "team_unknown");
    return hit.saved;
  }
  async writeFile(actor: TeamPrincipal, op: TeamFileWrite, recheck: () => void, write: TeamFileWriter) {
    requireTeam(actor.level === "collaborate" && this.policy.scope.fileWrite && this.policy.current(actor));
    const key = `team.file.${actor.authorityId}.${op.commandId}`;
    const { workspaceId } = op;
    const root = this.root(workspaceId);
    const hash = digest(JSON.stringify(op));
    if (this.repo.getKv(key)) return this.fileReceipt(actor, op.commandId, hash);
    const intent = { workspaceId, hash };
    const saved = await write(root, op, (commit) => {
      recheck();
      requireTeam(root === this.root(workspaceId) && this.policy.scope.fileWrite && !this.closed);
      if (commit) {
        // Commit the intent before the filesystem effect. On an interrupted rename
        // leave its outcome unknown, never retry the replacement on recovery.
        requireTeam(!this.repo.getKv(key), 409);
        this.repo.write(() => this.repo.setKv(key, intent));
      }
    });
    this.repo.write(() => this.repo.setKv(key, { ...intent, saved }));
    this.fileRevisions.set(workspaceId, randomUUID());
    this.publish();
    return saved;
  }
  async upload(actor: TeamPrincipal, workspaceId: string, input: CreateAttachmentInput, recheck: () => void) {
    requireTeam(actor.level === "collaborate" && (await this.runtime())?.attachments);
    const root = this.root(workspaceId);
    const authorize = () => {
      recheck();
      requireTeam(this.root(workspaceId) === root && !this.closed);
    };
    authorize();
    return TeamAttachment.parse(await this.attachments.createAsync(uploadScope(actor, workspaceId), input, authorize));
  }
  attachment(actor: TeamPrincipal, workspaceId: string, id: string) {
    this.root(workspaceId);
    const stored = this.attachments.get(id);
    requireTeam(stored && stored.workspaceId.startsWith("team:"), 404);
    requireTeam(
      stored.workspaceId === uploadScope(actor, workspaceId) ||
        this.threads.some(
          (thread) =>
            thread.workspaceId === workspaceId &&
            thread.turns.some(
              (turn) =>
                turn.attachments?.some((ref) => ref.id === id) &&
                stored.workspaceId === uploadScope(turn.owner, workspaceId),
            ),
        ),
      404,
    );
    return stored;
  }
  receipt(actor: TeamPrincipal, id: string, hash?: string): TeamReceipt {
    const hit = this.repo.getKv<StoredReceipt>(`team.receipt.${id}`);
    requireTeam(hit && hit.authorityId === actor.authorityId && this.policy.current(actor), 404);
    this.root(hit.workspaceId);
    requireTeam(hash === undefined || hash === hit.hash, 409);
    return { commandId: id, threadId: hit.threadId, turnId: hit.turnId };
  }
  async execute(actor: TeamPrincipal, id: string, cmd: TeamCommand, recheck: () => void): Promise<TeamReceipt> {
    requireTeam(actor.level === "collaborate" && this.policy.current(actor));
    const hash = digest(JSON.stringify(cmd)),
      key = `team.receipt.${id}`;
    if (this.repo.getKv(key)) return this.receipt(actor, id, hash);
    const attachmentIds = "attachmentIds" in cmd ? cmd.attachmentIds : undefined;
    if (("selection" in cmd && cmd.selection) || attachmentIds) {
      const runtime = await this.runtime();
      recheck();
      if (this.repo.getKv(key)) return this.receipt(actor, id, hash);
      if ("selection" in cmd && cmd.selection)
        requireTeam(runtime && allowsTeamSelection(runtime, cmd.selection), 409, "team_model");
      if (attachmentIds) requireTeam(runtime?.attachments);
    }
    const fresh = cmd.type === "agent.create";
    const now = Date.now();
    const thread: Thread | undefined = fresh
      ? {
          threadId: randomUUID(),
          workspaceId: cmd.workspaceId,
          createdByMemberId: actor.memberId,
          createdAt: now,
          ref: null,
          turns: [],
        }
      : this.threads.find((t) => t.threadId === cmd.threadId);
    requireTeam(thread, 404);
    this.root(thread.workspaceId);
    // The runner owns references to active turns. A failed transaction must keep those objects alive.
    const before = thread.turns.map((turn) => ({ turn, previous: { ...turn } }));
    const turnId = "expectedTurnId" in cmd ? cmd.expectedTurnId : randomUUID();
    const receipt = { commandId: id, threadId: thread.threadId, turnId };
    let effect: (() => void) | undefined;
    try {
      this.repo.write(() => {
        if (cmd.type === "agent.create" || cmd.type === "agent.send") {
          requireTeam(!thread.turns.some((t) => t.status === "unknown"), 409, "team_unknown");
          requireTeam(thread.turns.filter(pending).length < 50, 429);
          const scope = uploadScope(actor, thread.workspaceId);
          const refs = attachmentIds?.map((id) => {
            const stored = this.attachments.get(id);
            requireTeam(stored?.workspaceId === scope, 404);
            return TeamAttachment.parse(stored.ref);
          });
          if (refs) this.attachments.bindToAgent(scope, thread.threadId, refs);
          if (fresh) this.threads.unshift(thread);
          thread.turns.push({
            turnId,
            at: now,
            authorMemberId: actor.memberId,
            startedByMemberId: actor.memberId,
            owner: actor,
            // Legacy team.v1 clients require a non-empty title for every prompt.
            text: cmd.text || refs?.[0]?.name || "",
            ...(refs && { attachments: refs, attachmentOnly: !cmd.text }),
            ...(cmd.selection && { selection: cmd.selection }),
            reply: "",
            requests: [],
            status: "queued",
          });
        } else {
          const turn = thread.turns.find((t) => t.turnId === turnId);
          requireTeam(turn, 409);
          requireTeam(turn.startedByMemberId === actor.memberId && this.policy.current(turn.owner), 403);
          if (cmd.type === "agent.followUp.withdraw" || cmd.type === "agent.followUp.edit") {
            requireTeam(turn.status === "queued", 409);
            if (cmd.type === "agent.followUp.edit") {
              turn.text = cmd.text;
              if (turn.attachments) turn.attachmentOnly = false;
            } else thread.turns = thread.turns.filter((t) => t !== turn);
          } else {
            const running = this.active.get(thread.threadId);
            requireTeam(running?.turn === turnId && turn.status === "running", 409);
            if (cmd.type === "agent.stop") {
              turn.status = "stopping";
              turn.requests = [];
              effect = () => {
                if (this.active.get(thread.threadId) === running) running.run.stop();
              };
            } else {
              const request = turn.requests.find((r) => r.requestId === cmd.requestId);
              const answer = cmd.answer;
              requireTeam(request && request.kind === answer.kind, 409);
              if (answer.kind === "permission") {
                requireTeam(
                  request.kind === "permission" &&
                    request.options.some(
                      (o) =>
                        o.id === answer.optionId &&
                        !o.requiresUserInput &&
                        (o.kind === "allow_once" || o.kind === "reject_once"),
                    ),
                  403,
                );
              } else {
                requireTeam(request.kind === "question" && answer.answers, 403);
                const answers = answer.answers;
                requireTeam(
                  Object.keys(answers).every((id) => request.questions.some((q) => q.id === id)),
                  400,
                );
                for (const q of request.questions) {
                  requireTeam(q.fieldKind !== "secret" && q.fieldKind !== "url" && !q.url, 403);
                  const values = Object.hasOwn(answers, q.id) ? (answers[q.id] ?? []) : [];
                  requireTeam(q.required === false || values.some((value) => value.trim()), 400);
                  requireTeam(q.multiSelect || values.length <= 1, 400);
                  if (q.options.length && !q.allowOther)
                    requireTeam(
                      values.every((value) => q.options.some((o) => o.label === value)),
                      400,
                    );
                }
              }
              turn.requests = turn.requests.filter((r) => r !== request);
              effect = () => running.run.answer(cmd.requestId, answer);
            }
          }
        }
        this.save();
        this.repo.setKv(key, {
          ...receipt,
          hash,
          authorityId: actor.authorityId,
          workspaceId: thread.workspaceId,
          memberId: actor.memberId,
          deviceId: actor.deviceId,
          action: cmd.type,
        });
      });
    } catch (err) {
      if (fresh) this.threads = this.threads.filter((t) => t !== thread);
      else thread.turns = before.map(({ turn, previous }) => Object.assign(turn, previous));
      throw err;
    }
    this.publish();
    try {
      effect?.();
    } catch {
      this.active.get(thread.threadId)?.run.stop();
      throw new TeamFault(503, "team_unknown");
    }
    this.pump(thread);
    return receipt;
  }
  private pump(thread: Thread) {
    if (this.closed || this.active.has(thread.threadId) || thread.turns.some((t) => t.status === "unknown")) return;
    const t = thread.turns.find((t) => t.status === "queued");
    if (!t) return;
    if (!this.policy.current(t.owner) || !this.visible().some((w) => w.id === thread.workspaceId)) {
      this.reconcile();
      this.pump(thread);
      return;
    }
    t.status = "running";
    this.save();
    this.publish();
    const text = new Map<string, string>();
    const event = (e: AgentEvent | null) => {
      if (this.closed || this.active.get(thread.threadId)?.turn !== t.turnId) return;
      if (!e || e.type === "turn.done") {
        t.status = e?.status ?? "unknown";
        closeChildren(t);
        t.requests = [];
        this.active.delete(thread.threadId);
        if (!e) for (const queued of thread.turns) if (queued.status === "queued") queued.status = "interrupted";
        this.save();
        this.publish();
        this.pump(thread);
        return;
      }
      if (t.status !== "running" || !this.policy.current(t.owner)) return;
      switch (e.type) {
        case "session.ref":
          thread.ref = e.ref;
          break;
        case "text.delta":
        case "text.done":
          if (e.subagentId) return;
          text.set(e.key, e.type === "text.delta" ? (text.get(e.key) ?? "") + e.delta : e.text);
          t.reply = Array.from(text.values()).join("\n").slice(0, 262144);
          break;
        case "subagent.started":
        case "subagent.updated":
        case "subagent.done": {
          // Retain hierarchy and lifecycle only, never native IDs, prompts, tools or output.
          const id = digest(e.subagentId);
          t.children ??= [];
          const children = t.children;
          let child = children.find((row) => row.id === id);
          if (!child) {
            if (children.length >= 128) return;
            child = { id, parent: null, title: "", status: "running" };
            children.push(child);
          }
          if (e.type === "subagent.started") child.parent = e.parentSubagentId ? digest(e.parentSubagentId) : null;
          if (e.title) child.title = e.title.slice(0, 160);
          if (e.type !== "subagent.started" && e.status) child.status = e.status;
          break;
        }
        case "permission.requested":
          t.requests.push({
            kind: "permission",
            requestId: e.requestId,
            title: e.title,
            detail: e.detail,
            options: e.options.filter(
              (o) => !o.requiresUserInput && (o.kind === "allow_once" || o.kind === "reject_once"),
            ),
          });
          break;
        case "question.requested":
          t.requests.push({ kind: "question", requestId: e.requestId, questions: e.questions });
          break;
        case "request.cancelled":
          t.requests = t.requests.filter((q) => q.requestId !== e.requestId);
          break;
        default:
          return;
      }
      if (e.type !== "text.delta") this.save();
      this.publish();
    };
    try {
      const run = this.runner.start(
        {
          workspaceId: thread.workspaceId,
          threadId: thread.threadId,
          turnId: t.turnId,
          text: t.attachmentOnly ? "" : t.text,
          ...(t.attachments && { attachments: t.attachments }),
          ref: thread.ref,
          ...(t.selection && { selection: t.selection }),
        },
        (e) => queueMicrotask(() => event(e)),
        t.attachments?.map((ref) => this.attachment(t.owner, thread.workspaceId, ref.id).filePath),
      );
      this.active.set(thread.threadId, { turn: t.turnId, run });
    } catch {
      t.status = "failed";
      this.save();
      this.publish();
      this.pump(thread);
    }
  }
  close() {
    this.closed = true;
    for (const task of this.active.values()) task.run.stop();
    this.active.clear();
    this.publish();
  }
}
