/** xterm parses asynchronously. Wait for all writes already handed to it before
 * requesting replay, including a stream that ended below the high water mark. */
export function terminalBacklog() {
  let units = 0;
  let writes = 0;
  let resume: (() => void) | undefined;
  let drained: Promise<void> | undefined;
  function release() {
    resume?.();
    resume = undefined;
    drained = undefined;
  }
  function drain() {
    if (!writes) return;
    drained ??= new Promise<void>((resolve) => {
      resume = resolve;
    });
    return drained;
  }
  return {
    enqueue(length: number, write: (ack: () => void) => void, hidden: boolean) {
      units += length;
      writes++;
      const ack = () => {
        units -= length;
        if (--writes === 0) release();
      };
      try {
        write(ack);
      } catch (error) {
        ack();
        throw error;
      }
      if (units >= (hidden ? 32768 : 131072) || writes >= 512) return drain();
    },
    drain,
    cancel: release,
  };
}
