// Opt-in, process-local startup sample. Keep renderer arguments, URLs, window
// identities, filenames and patch contents out of this diagnostic.
export interface PatchSample {
  archiveBytes: number;
  verifiedBytes: number;
  verifiedFiles: number;
}
type Outcome = "bundled" | "verified" | "fallback";
interface WindowSample {
  background: boolean;
  loadMs: number;
  paintReadyMs?: number;
  interactiveMs?: number;
  calls: number;
  callsBeforePrimaryReady: number;
}

export function startupProbe(
  workingSetKiB: () => number,
  emit: (line: string) => void,
  clock = () => Math.round(process.uptime() * 1000),
) {
  const patch: PatchSample = { archiveBytes: 0, verifiedBytes: 0, verifiedFiles: 0 };
  const windows: WindowSample[] = [];
  const samples = new WeakMap<object, WindowSample>();
  let sampledWorkingSetPeakKiB: number | undefined;
  let stopped = false;
  const sample = () => {
    try {
      sampledWorkingSetPeakKiB = Math.max(sampledWorkingSetPeakKiB ?? 0, workingSetKiB());
    } catch {
      // Some platforms cannot provide app-wide process metrics.
    }
  };
  const interval = setInterval(sample, 250);
  interval.unref?.();
  const cutoff = setTimeout(finish, 45_000);
  cutoff.unref?.();
  let outcome: Outcome = "bundled";
  let selectionMs: number | undefined;
  let selectionStart = clock();
  function finish() {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    clearTimeout(cutoff);
    sample();
    emit(
      JSON.stringify({
        outcome,
        selectionMs,
        ...patch,
        windows,
        sampledWorkingSetPeakKiB,
        mainPeakRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  }
  return {
    patch,
    beginSelection() {
      selectionStart = clock();
    },
    selected(result: Outcome) {
      selectionMs = clock() - selectionStart;
      outcome = result;
    },
    fallback() {
      outcome = "fallback";
    },
    load(win: object, background: boolean) {
      if (stopped || windows.length >= 32) return;
      const row = { background, loadMs: clock(), calls: 0, callsBeforePrimaryReady: 0 };
      windows.push(row);
      samples.set(win, row);
    },
    paintReady(win: object) {
      const row = samples.get(win);
      if (row && !stopped) row.paintReadyMs ??= clock();
    },
    interactive(win: object) {
      const row = samples.get(win);
      if (row && !stopped) row.interactiveMs ??= clock();
    },
    ipc(win: object) {
      const row = samples.get(win);
      if (!row || stopped) return;
      row.calls++;
      if (windows[0]?.interactiveMs === undefined) row.callsBeforePrimaryReady++;
    },
    finish,
  };
}
