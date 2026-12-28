import type { PeerHostSummary } from "@ramulus/core";
import type { PeerHostManager } from "../../connections/peers.ts";
import { CommandError } from "../command-error.ts";

const CONCURRENCY = 4;
const READ_TIMEOUT_MS = 2_000;
const FIRST_RESULTS_MS = 350;
const FRESH_MS = 5_000;
const MAX_AGE_MS = 5 * 60_000;

type Catalog = Awaited<ReturnType<PeerHostManager["listPeerCompanions"]>> & {
  scope: object;
  updatedAt: number;
  stale: boolean;
};
interface Pending {
  scope: object;
  controller: AbortController;
  done: Promise<void>;
  invalidated: boolean;
  eventRefresh: boolean;
}

/** Host-local directory snapshots are display hints, never dispatch grants. */
export class PeerCatalogs {
  readonly #cache = new Map<string, Catalog>();
  readonly #pending = new Map<string, Pending>();
  readonly #queue = new Set<() => void>();
  #active = 0;
  #closed = false;

  private readonly peers: PeerHostManager;
  private readonly now: () => number;

  constructor(peers: PeerHostManager, now: () => number) {
    this.peers = peers;
    this.now = now;
  }

  private request(peer: PeerHostSummary, refresh: boolean, checkPolicy = false) {
    const { hostId, dataEpoch } = peer;
    const scope =
      peer.enabled &&
      peer.connection !== "disabled" &&
      peer.connection !== "unauthorized" &&
      this.peers.companionCatalogScope(hostId, dataEpoch);
    const cached = this.#cache.get(hostId);
    const previous = this.#pending.get(hostId);
    if (previous && previous.scope !== scope) previous.controller.abort();
    if (cached && (cached.scope !== scope || this.now() - cached.updatedAt > MAX_AGE_MS)) this.#cache.delete(hostId);
    if (this.#closed || !scope) return;
    if (cached && (refresh || this.now() - cached.updatedAt > FRESH_MS)) cached.stale = true;
    if (previous && previous.scope === scope) {
      if (refresh) previous.invalidated = true;
      return previous.done;
    }
    // Policy can change before SSE is live. Always check it when opening the picker,
    // but keep the member list on its original TTL and coalesce concurrent requests.
    const reusable = cached?.scope === scope && !cached.stale ? cached : undefined;
    if (reusable && !checkPolicy) return;
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const item: Pending = { scope, controller, done, invalidated: false, eventRefresh: refresh };
    this.#pending.set(hostId, item);
    let deadline: NodeJS.Timeout | undefined;
    const run = () => {
      this.#queue.delete(run);
      if (controller.signal.aborted || this.#closed) return;
      if (this.peers.companionCatalogScope(hostId, dataEpoch) !== scope) {
        controller.abort();
        this.#queue.values().next().value?.();
        return;
      }
      this.#active++;
      deadline = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
      deadline.unref();
      void this.peers
        .listPeerCompanions(hostId, controller.signal, reusable?.companions)
        .then((catalog) => {
          if (
            controller.signal.aborted ||
            item.invalidated ||
            this.peers.companionCatalogScope(hostId, dataEpoch) !== scope
          )
            return;
          this.#cache.delete(hostId);
          if (this.#cache.size >= 64) {
            const oldest = this.#cache.keys().next();
            if (!oldest.done) this.#cache.delete(oldest.value);
          }
          this.#cache.set(hostId, { ...catalog, scope, updatedAt: reusable?.updatedAt ?? this.now(), stale: false });
        })
        .catch((err) => {
          if (err instanceof CommandError && err.code === "forbidden" && this.#cache.get(hostId)?.scope === scope)
            this.#cache.delete(hostId);
        })
        .finally(() => {
          this.#active--;
          controller.abort();
          if (item.invalidated && !this.#closed && this.peers.companionCatalogScope(hostId, dataEpoch) === scope)
            void this.request(peer, true);
          if (this.#active >= CONCURRENCY) return;
          this.#queue.values().next().value?.();
        });
    };
    controller.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(deadline);
        if (reusable && this.#cache.get(hostId) === reusable) reusable.stale = true;
        this.#queue.delete(run);
        if (this.#pending.get(hostId) === item) this.#pending.delete(hostId);
        finish();
      },
      { once: true },
    );
    if (this.#active < CONCURRENCY) run();
    else this.#queue.add(run);
    return done;
  }

  refresh(peer: PeerHostSummary) {
    // Event delivery does not wait for remote reads. The picker observes
    // the pending completion signal under its own deadline.
    void this.request(peer, true);
  }

  async list(peers: PeerHostSummary[], waitForPeers = false) {
    let pending = peers.map((peer) => {
      const task = this.request(peer, false, true);
      return !waitForPeers && this.#cache.get(peer.hostId)?.stale ? undefined : task;
    });
    // A cached or local result may be used even if a peer is unreachable.
    // Cold slow peers can populate their own cache after this response.
    if (pending.some(Boolean)) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<false>((resolve) => {
          // Only an explicit retry may wait out a slow policy check.
          timer = setTimeout(() => resolve(false), waitForPeers ? READ_TIMEOUT_MS : FIRST_RESULTS_MS);
          timer.unref();
        });
        // A defaults event may replace a completed read while another peer
        // is still pending. Follow only event refreshes inside this deadline.
        while (await Promise.race([Promise.all(pending).then(() => true), timeout])) {
          pending = peers.map((peer) => {
            const current = this.#pending.get(peer.hostId);
            return current?.eventRefresh ? current.done : undefined;
          });
          if (!pending.some(Boolean)) break;
        }
      } finally {
        clearTimeout(timer);
        for (const peer of peers) {
          const cached = this.#cache.get(peer.hostId);
          if (cached && this.#pending.has(peer.hostId)) cached.stale = true;
        }
      }
    }
    const results = new Map<string, Catalog>();
    for (const peer of peers) {
      const cached = this.#cache.get(peer.hostId);
      if (cached && cached.scope === this.peers.companionCatalogScope(peer.hostId, peer.dataEpoch))
        results.set(peer.hostId, cached);
    }
    return results;
  }

  close() {
    this.#closed = true;
    for (const item of this.#pending.values()) item.controller.abort();
    this.#cache.clear();
  }
}
