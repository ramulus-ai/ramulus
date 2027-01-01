import type { RelayHostStateSnapshot } from "@ramulus/relay-transport";

type Snapshot = RelayHostStateSnapshot;
const sourcePolicy = new WeakMap<Request, AbortSignal>();
const restricted = AbortSignal.abort();

/** Only a Host-owned transport can supply this binding. It never crosses an HTTP boundary. */
export function relayRequestMetered(request: Request): boolean | undefined {
  return sourcePolicy.get(request)?.aborted;
}

/** One non-renewable allowance per uninterrupted unmetered registration.
 * A later upgrade can only apply to newly admitted requests. */
export function relayBudgetSignal(request: Request) {
  return sourcePolicy.get(request);
}

function metered(snapshot: Snapshot) {
  return (
    !snapshot.connected ||
    (snapshot.tier !== "self_hosted" && snapshot.tier !== "pro") ||
    snapshot.quotaState === "near_limit" ||
    snapshot.quotaState === "limited"
  );
}

export class RelayRegions {
  private readonly slots: { value: Snapshot; epoch: number; budget: AbortController | undefined; reported: boolean }[];
  private retired = false;
  private notified: string | undefined;

  constructor(count: number) {
    this.slots = Array.from({ length: count }, () => ({
      epoch: 0,
      budget: undefined,
      reported: false,
      value: { state: "connecting", connected: false, error: null },
    }));
  }

  update(index: number, snapshot: Snapshot, initial = false): boolean {
    const slot = this.slots[index];
    if (this.retired || !slot || (initial && slot.reported)) return false;
    const generation = snapshot.generation ?? slot.epoch + Number(snapshot.connected && !slot.value.connected);
    if (generation < slot.epoch || slot.value.state === "closed" || slot.value.superseded) return false;
    if (
      generation === slot.epoch &&
      snapshot.generation !== undefined &&
      slot.value.state === "error" &&
      snapshot.connected
    )
      return false;
    const replaced = slot.epoch !== generation;
    slot.reported = true;
    slot.epoch = generation;
    slot.value =
      snapshot.connected && snapshot.state === "connected"
        ? { ...snapshot, error: null }
        : {
            state: snapshot.state === "connected" ? "connecting" : snapshot.state,
            connected: false,
            error: snapshot.error,
            ...(snapshot.superseded ? { superseded: true } : {}),
            ...(snapshot.quotaState === "limited"
              ? { quotaState: snapshot.quotaState, quotaResetAt: snapshot.quotaResetAt ?? null }
              : {}),
          };
    if (replaced || metered(slot.value)) {
      const previous = slot.budget;
      slot.budget = undefined;
      previous?.abort();
    }
    return true;
  }

  get current(): Snapshot {
    if (this.retired) return { state: "closed", connected: false, error: null };
    const values = this.slots.map((slot) => slot.value);
    return (
      values.find((s) => s.connected) ??
      values.find((s) => s.state === "connecting") ??
      values.find((s) => s.state === "error") ?? { state: "closed", connected: false, error: null }
    );
  }

  get primary() {
    return this.registration(0);
  }

  private registration(index: number) {
    const slot = this.slots[index];
    if (!slot) throw new RangeError("Missing relay registration");
    return slot;
  }

  get diagnostics() {
    return this.slots.map(({ value: s, epoch }, index) => ({
      index,
      generation: epoch,
      ...(s.superseded ? { superseded: true } : {}),
      state: s.state,
      edgeRegion: s.edgeRegion ?? null,
      edgeRttMs: s.edgeRttMs ?? null,
      tier: s.tier ?? null,
      quotaState: s.quotaState ?? null,
      quotaResetAt: s.quotaResetAt ?? null,
    }));
  }

  routesChanged(): boolean {
    const key = JSON.stringify(this.slots.map(({ value: s }) => (s.connected ? [s.edgeRegion ?? null] : null)));
    if (key === this.notified) return false;
    this.notified = key;
    return true;
  }

  allowsFrequentCredits(index: number) {
    const slot = this.slots[index];
    return !this.retired && !!slot && !metered(slot.value);
  }

  bind(request: Request, index: number) {
    const slot = this.registration(index);
    if (this.retired || metered(slot.value) || sourcePolicy.has(request)) {
      sourcePolicy.set(request, restricted);
    } else {
      slot.budget ??= new AbortController();
      sourcePolicy.set(request, slot.budget.signal);
    }
    return request;
  }

  close() {
    this.retired = true;
    for (const slot of this.slots) slot.budget?.abort();
  }
}
