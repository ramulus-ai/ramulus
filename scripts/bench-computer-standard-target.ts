import { setTimeout as sleep } from "node:timers/promises";
import { driverTiming, target, WindowPixels } from "./bench-computer-live-target.ts";
import type { Motion, StandardTrial } from "./bench-computer-standard-trace.ts";

/**
 * A scroll indicator, two buttons and a cursor. This window knows nothing about
 * speech, expected actions, the adapter or accepted commands. Its input log and
 * intermediate images distinguish down/up from no input and two clicks from one.
 */
export class StandardWindow extends WindowPixels {
  readonly trial: StandardTrial;
  started = 0;
  private row = 0;
  constructor(trial: StandardTrial) {
    super();
    this.trial = trial;
    this.paint(30, 64);
    this.paint(70, 64);
    this.drawIndicator();
  }

  now() {
    return Number((performance.now() - this.started).toFixed(3));
  }

  private drawIndicator() {
    for (let y = 0; y < 100; y++) this.pixels[y * 101 + 5] = y === 50 + 10 * this.row ? 0 : 255;
  }

  private observe() {
    const y = Array.from({ length: 100 }, (_, i) => i).find((i) => this.pixels[i * 101 + 5] === 0);
    const cursor = this.pixels.subarray(80 * 101 + 1, 81 * 101).indexOf(0);
    return {
      row: ((y ?? -1) - 50) / 10,
      left: this.read(30) === 0,
      right: this.read(70) === 0,
      cursor: cursor < 0 ? 0 : cursor,
    };
  }

  async input(p: Record<string, unknown>) {
    const t = this.trial;
    t.ipcInputs++;
    const x = Math.round(Number(p.nx) * 100);
    const y = Math.round(Number(p.ny) * 100);
    let motion: Motion = p.action === "click" ? "miss-click" : "invalid";
    if (
      p.actorKind === "agent" &&
      p.targetId === target.id &&
      p.sessionId === this.sessionId &&
      p.geometryEpoch === 1 &&
      (!Array.isArray(p.modifiers) || !p.modifiers.length)
    ) {
      if (p.action === "wheel" && p.dx === 0 && x === 50 && y === 50) {
        if (p.dy === 100) motion = "down";
        if (p.dy === -100) motion = "up";
      }
      if (p.action === "pointer_move" && y === 40 && x >= 0 && x < 100) motion = "move";
      if (
        p.action === "click" &&
        Math.abs(y - 40) <= 5 &&
        (p.button ?? "left") === "left" &&
        (p.clickCount ?? 1) === 1
      ) {
        if (Math.abs(x - 30) <= 5) motion = "left-click";
        if (Math.abs(x - 70) <= 5) motion = "right-click";
      }
    }

    // Driver fault injection happens below IPC, after a single valid request.
    const requested = motion;
    if (t.scenario === "wrong-direction" && (motion === "up" || motion === "down"))
      motion = motion === "up" ? "down" : "up";
    const applied: StandardTrial["actions"] = [];
    for (let i = 0; i < (t.scenario === "duplicate" ? 2 : 1); i++) {
      const a: StandardTrial["actions"][number] = { requested, motion, atMs: this.now() };
      applied.push(a);
      t.actions.push(a);
      const prior = Buffer.from(this.pixels);
      await sleep(driverTiming.paintMs);
      if (t.scenario !== "lost") {
        if (motion === "down" || motion === "up") {
          this.row += motion === "down" ? 1 : -1;
          this.drawIndicator();
        } else if (motion === "left-click" || motion === "right-click") {
          this.paint(motion === "left-click" ? 30 : 70, 0);
        } else if (motion === "move") {
          this.pixels.fill(255, 80 * 101 + 1, 81 * 101);
          this.pixels[80 * 101 + 1 + x] = 0;
        }
      }
      a.pixels = this.observe();
      if (!prior.equals(this.pixels)) a.visibleMs = this.now();
    }
    await sleep(
      (motion === "move" ? driverTiming.moveMs : driverTiming.clickMs) - applied.length * driverTiming.paintMs,
    );
    for (const a of applied) a.ackMs = this.now();
    return { effect: "confirmed" };
  }
}
