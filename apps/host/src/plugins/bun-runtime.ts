import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acceptsPluginValue } from "@ramulus/core";
import {
  restartDelay,
  type TrustedCall,
  type TrustedFailures,
  type TrustedRuntime,
  type TrustedSwap,
  type TrustedUpdate,
} from "../application/plugins/trusted-runtime.ts";
import { localBun, release, resolveBun, verify } from "./bun-install.ts";
import { BunProcess } from "./bun-process.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
type Waiting = {
  call: TrustedCall;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  abort: () => void;
};
type Group = {
  workspace: string;
  directory: string;
  services: Set<string>;
  jobs: Map<string, Waiting[]>;
  active: Map<string, number>;
  process?: Promise<BunProcess>;
  switching?: boolean;
  candidate?: BunProcess;
  draining?: BunProcess;
  inFlight: Map<BunProcess, number>;
  idle?: ReturnType<typeof setTimeout>;
};
type Options = { failures?: TrustedFailures; root: string; workspace: (workspace: string) => string; idleMs?: number };
export async function prepareBun(mode?: "start" | "doctor") {
  const binary = mode ? await resolveBun(mode) : localBun();
  if (!mode) await verify(binary);
  const bytes = release.bytes;
  const principal = String(userInfo().uid);
  const identity = { version: release.version, digest: release.digest, bytes, principal };
  return (options: Options): TrustedRuntime => new SharedBun(options, binary, identity);
}
class SharedBun implements TrustedRuntime {
  readonly identity: TrustedRuntime["identity"];
  readonly #binary: string;
  readonly #options: Options;
  readonly #groups = new Map<string, Group>();
  readonly #crashes = new Map<string, number[]>();
  #recoveryUnavailable = false;
  #failures(group: Group, key: string) {
    if (this.#recoveryUnavailable) throw Error("isolation_unavailable");
    try {
      return this.#options.failures?.read(group.workspace, key) ?? this.#crashes.get(key) ?? [];
    } catch {
      // A corrupt or unavailable durable restart budget makes automatic
      // recovery unsafe. Enter the same process-wide safe state used when a
      // crash cannot be recorded, and require an operator repair before any
      // trusted group can start again.
      this.#recoveryUnavailable = true;
      throw Error("isolation_unavailable");
    }
  }
  #crashed(group: Group, key: string) {
    if (this.#groups.get(key) !== group) return;
    try {
      const now = Date.now();
      const times = [...this.#failures(group, key).filter((t) => t > now - 300_000), now].slice(-3);
      if (this.#options.failures) this.#options.failures.save(group.workspace, key, times);
      else this.#crashes.set(key, times);
    } catch {
      this.#recoveryUnavailable = true;
    }
  }
  #closed = false;
  constructor(options: Options, binary: string, identity: TrustedRuntime["identity"]) {
    this.#options = options;
    this.#binary = binary;
    this.identity = Object.freeze(identity);
  }
  // One setup per loaded generation, shared by concurrent first calls.
  async #dataDirectory(key: string, installation: string) {
    const directory = join(this.#options.root, "data", key, sha(installation));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  }
  #scope(call: Pick<TrustedCall, "hostId" | "dataEpoch" | "operator" | "workspace">) {
    const directory = this.#options.workspace(call.workspace);
    const key = sha(
      JSON.stringify([
        call.hostId,
        call.dataEpoch,
        this.identity.principal,
        call.operator,
        call.workspace,
        this.identity.digest,
        directory,
      ]),
    );
    return { key, directory };
  }

  /** Stage only modules already loaded in this group. The old process keeps
   * serving them until the caller commits the installation transaction. */
  async stage(update: TrustedUpdate): Promise<TrustedSwap> {
    const { key, directory } = this.#scope(update);
    const group = this.#groups.get(key);
    const active = group?.process;
    const current = () => {
      update.check();
      if (
        this.#closed ||
        this.#groups.get(key) !== group ||
        active !== group?.process ||
        this.#options.workspace(update.workspace) !== directory
      )
        throw Error("scope_changed");
    };
    current();
    if ((group?.services.size && !update.releaseServices) || group?.switching || group?.draining)
      throw Error("generation_conflict");
    if (!group || !active) return { check: current, commit: () => {}, discard: () => {} };
    group.switching = true;
    clearTimeout(group.idle);
    let child: BunProcess | undefined;
    let done = false;
    const deadline = Date.now() + 30000;
    const timer = setTimeout(() => discard(), 30000);
    const discard = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child?.stop();
      delete group.candidate;
      group.switching = false;
      this.#pump(key, group);
    };
    try {
      const old = await active;
      const check = () => {
        current();
        if (done || old.stopped || child?.stopped || Date.now() >= deadline) throw Error("generation_conflict");
      };
      check();
      const prior = old.loaded.get(update.installation);
      // A group may already be warm for another trusted installation while
      // the installation being activated has never been loaded in it. There
      // is nothing to stage in that case. Release the temporary switching
      // lock immediately so a cancelled or superseded activation cannot
      // strand the whole trust group for the 30-second candidate deadline.
      if (!prior) {
        discard();
        return { check: current, commit: () => {}, discard: () => {} };
      }
      if (prior.generation !== update.expectedGeneration || prior.digest !== update.previousDigest)
        throw Error("generation_conflict");
      const members = [...old.loaded].map(([installation, { generation, digest }]) => ({
        installation,
        generation,
        digest,
      }));
      await Promise.all([...old.loaded.values()].map((entry) => entry.ready));
      check();
      await verify(this.#binary);
      check();
      let replacement: Promise<BunProcess> | undefined;
      const next: BunProcess = new BunProcess(
        { root: this.#options.root, binary: this.#binary, version: this.identity.version },
        () => {
          if (replacement && group.process === replacement) {
            delete group.process;
            this.#crashed(group, key);
          }
        },
      );
      replacement = Promise.resolve(next);
      group.candidate = child = next;
      await next.ready;
      check();
      for (const member of members) {
        const module = update.resolve(member);
        const replacing = member.installation === update.installation;
        if (
          module.installation !== member.installation ||
          module.generation !== (replacing ? member.generation + 1 : member.generation) ||
          module.digest !== (replacing ? update.digest : member.digest)
        )
          throw Error("scope_changed");
        await next.load({ ...module, check, dispatch: () => update.starting(module) }, directory, () =>
          this.#dataDirectory(key, member.installation),
        );
        check();
      }
      // Factories only register handlers. A lease is released once every
      // candidate member is healthy, before the single routing commit.
      if (group.services.size) {
        if (!update.releaseServices) throw Error("generation_conflict");
        check();
        await update.releaseServices();
        check();
        if (group.services.size) throw Error("generation_conflict");
      }
      const commit = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        delete group.candidate;
        group.process = replacement;
        group.switching = false;
        group.draining = old;
        const limit = setTimeout(() => old.stop(), 30000);
        limit.unref();
        void old.exited.then(() => {
          clearTimeout(limit);
          if (group.draining === old) delete group.draining;
        });
        if (!group.inFlight.get(old)) void old.dispose();
        this.#pump(key, group);
      };
      return { check, commit, discard };
    } catch (error) {
      discard();
      throw error;
    }
  }
  async execute(call: TrustedCall) {
    const handler = call.action.entries[0];
    const service = handler?.kind === "host" && handler.service;
    const remaining = call.serviceExpiresAt === undefined ? 30000 : call.serviceExpiresAt - Date.now();
    if (
      !!service !== (call.serviceExpiresAt !== undefined) ||
      !Number.isSafeInteger(remaining) ||
      remaining <= 0 ||
      remaining > 3600000
    )
      throw Error("permission_denied");
    call = { ...call, signal: AbortSignal.any([call.signal, AbortSignal.timeout(remaining)]) };
    call.signal.throwIfAborted();
    call.check();
    if (this.#closed || call.action.entries[0]?.kind !== "host" || !acceptsPluginValue(call.action.input, call.input))
      throw Error("permission_denied");
    const { directory, key } = this.#scope(call);
    let group = this.#groups.get(key);
    if (!group) {
      if (this.#groups.size >= 4) throw Error("quota_exceeded");
      group = {
        workspace: call.workspace,
        directory,
        services: new Set(),
        inFlight: new Map(),
        jobs: new Map(),
        active: new Map(),
      };
      this.#groups.set(key, group);
    }
    const entry = group;
    const queue = group.jobs.get(call.installation) ?? [];
    const waiting = [...group.jobs.values()].reduce((n, list) => n + list.length, 0);
    if (queue.length >= 16 || waiting >= 64) throw Error("quota_exceeded");
    // A live service holds its slot through the worker's stop acknowledgement.
    // Staging cannot duplicate an exclusive listener in a candidate process.
    const lease = JSON.stringify([call.installation, call.action.id]);
    if (service) {
      if (group.switching || group.services.has(lease)) throw Error("generation_conflict");
      if (group.services.size >= 2) throw Error("quota_exceeded");
      group.services.add(lease);
    }
    clearTimeout(group.idle);
    return new Promise<unknown>((resolve, reject) => {
      const item: Waiting = {
        call,
        resolve,
        reject,
        abort: () => {
          const i = queue.indexOf(item);
          if (i >= 0) queue.splice(i, 1);
          if (!queue.length && entry.jobs.get(call.installation) === queue) entry.jobs.delete(call.installation);
          reject(call.signal.reason);
          this.#pump(key, entry);
        },
      };
      queue.push(item);
      entry.jobs.set(call.installation, queue);
      call.signal.addEventListener("abort", item.abort, { once: true });
      this.#pump(key, entry);
    }).finally(() => {
      if (service) entry.services.delete(lease);
    });
  }
  #pump(key: string, group: Group) {
    if (this.#groups.get(key) !== group) return;
    while ([...group.active.values()].reduce((n, v) => n + v, 0) < 4) {
      const pair = [...group.jobs].find(([id]) => (group.active.get(id) ?? 0) < 2);
      if (!pair) break;
      const [id, queue] = pair;
      const item = queue.shift();
      group.jobs.delete(id);
      if (queue.length) group.jobs.set(id, queue);
      if (!item) continue;
      item.call.signal.removeEventListener("abort", item.abort);
      group.active.set(id, (group.active.get(id) ?? 0) + 1);
      void this.#execute(key, group, item.call)
        .then(item.resolve, item.reject)
        .finally(() => {
          const count = (group.active.get(id) ?? 1) - 1;
          if (count) group.active.set(id, count);
          else group.active.delete(id);
          this.#pump(key, group);
        });
    }
    if (!group.switching && !group.active.size && !group.jobs.size) {
      clearTimeout(group.idle);
      group.idle = setTimeout(() => this.#retire(key, group, true), this.#options.idleMs ?? 300000);
      group.idle.unref();
    }
  }
  async #execute(key: string, group: Group, call: TrustedCall) {
    const check = () => {
      call.signal.throwIfAborted();
      if (
        this.#closed ||
        this.#groups.get(key) !== group ||
        this.#options.workspace(call.workspace) !== group.directory
      )
        throw Error("scope_changed");
      call.check();
    };
    check();
    if (!group.process) {
      const wait = restartDelay(this.#failures(group, key), Date.now());
      const pending = (wait ? delay(wait) : Promise.resolve())
        .then(() => {
          if (this.#groups.get(key) !== group || !group.active.size) throw Error("scope_changed");
          return verify(this.#binary);
        })
        .then(() => {
          if (this.#groups.get(key) !== group) throw Error("scope_changed");
          const child = new BunProcess(
            { root: this.#options.root, binary: this.#binary, version: this.identity.version },
            () => {
              if (group.process === pending) {
                delete group.process;
                this.#crashed(group, key);
              }
            },
          );
          return child;
        });
      group.process = pending;
      void pending.catch(() => {
        if (group.process === pending) delete group.process;
      });
    }
    const route = group.process;
    const proc = await route;
    check();
    if (group.process !== route || (group.switching && !proc.loaded.has(call.installation)))
      throw Error("generation_conflict");
    group.inFlight.set(proc, (group.inFlight.get(proc) ?? 0) + 1);
    try {
      await proc.load({ ...call, check }, group.directory, () => this.#dataDirectory(key, call.installation));
      check();
      if (group.process !== route) throw Error("scope_changed");
      const value = await proc.invoke({ ...call, check });
      check();
      if (!acceptsPluginValue(call.action.output, value)) throw Error("incompatible_contract");
      return value;
    } finally {
      const left = (group.inFlight.get(proc) ?? 1) - 1;
      if (left) group.inFlight.set(proc, left);
      else {
        group.inFlight.delete(proc);
        if (group.draining === proc) void proc.dispose();
      }
    }
  }
  #retire(key: string, group: Group, idle: boolean) {
    if (this.#groups.get(key) !== group) return;
    this.#groups.delete(key);
    group.candidate?.stop();
    group.draining?.stop();
    clearTimeout(group.idle);
    for (const list of group.jobs.values())
      for (const item of list) {
        item.call.signal.removeEventListener("abort", item.abort);
        item.reject(Error("scope_changed"));
      }
    group.jobs.clear();
    void group.process?.then(
      (child) => (idle ? child.dispose() : child.stop()),
      () => {},
    );
  }
  retire(workspace: string, installation?: string) {
    for (const [key, group] of this.#groups) {
      if (group.workspace !== workspace) continue;
      if (installation && !group.active.has(installation) && !group.jobs.has(installation)) {
        void group.process?.then(
          (child) => {
            if (child.loaded.has(installation)) this.#retire(key, group, false);
          },
          () => {},
        );
      } else this.#retire(key, group, false);
    }
  }
  close() {
    this.#closed = true;
    for (const [key, group] of this.#groups) this.#retire(key, group, false);
  }
}
