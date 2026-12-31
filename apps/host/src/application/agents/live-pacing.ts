// A native steer may restart inference. Keep observing locally while the
// model is busy, and let a tool start or finish reopen the fast path.
export class LivePacing {
  private last = -Infinity;
  private burst = 0;
  private lastWasInput = false;
  private preview = 0;
  private receipt = 0;

  // Each approved plan input can fold one changed view and its matching
  // result into the running native tool. Only successful sends spend a slot.
  planReady(step: number | undefined, result: boolean) {
    return (
      step !== undefined &&
      Number.isInteger(step) &&
      step <= 8 &&
      step > (result ? this.receipt : Math.max(this.preview, this.receipt))
    );
  }

  progress() {
    this.burst = 0;
  }

  ready(now: number, input: boolean) {
    // Give a new action receipt or settled gesture priority over motion.
    // Continuous input must also leave time for inference to finish.
    const gap = !this.burst || (input && !this.lastWasInput) ? 350 : (input ? 750 : 1500) * 2 ** (this.burst - 1);
    return now - this.last >= gap;
  }

  accepted(now: number, input: boolean, step?: number) {
    if (step !== undefined && this.planReady(step, input)) {
      if (input) this.receipt = step;
      else this.preview = step;
    }
    this.last = now;
    this.burst = input && !this.lastWasInput ? 1 : Math.min(5, this.burst + 1);
    this.lastWasInput = input;
  }
}
