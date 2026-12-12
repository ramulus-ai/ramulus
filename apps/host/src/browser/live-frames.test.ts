import { expect, it, vi } from "vitest";
import { browserLiveFrames } from "./live-frames.ts";

it("reports replaced captures and disposes a late subscription after cancellation", async () => {
  const unregister = vi.fn();
  const remove = vi.fn();
  let resolve!: (unsubscribe: () => void) => void;
  const pending = new Promise<() => void>((done) => {
    resolve = done;
  });
  let lifetime!: AbortSignal;
  const stream = browserLiveFrames(
    new AbortController().signal,
    (push, signal) => {
      lifetime = signal;
      const frame = { dataBase64: "AQ==", mime: "image/jpeg", width: 100, height: 100, timestamp: 1 };
      expect(push(frame)).toBe(true);
      expect(push(frame)).toBe(false);
      return pending;
    },
    () => unregister,
    () => true,
  );
  await stream.cancel();
  expect(unregister).toHaveBeenCalledOnce();
  expect(lifetime.aborted).toBe(true);
  resolve(remove);
  await pending;
  expect(remove).toHaveBeenCalledOnce();
});
