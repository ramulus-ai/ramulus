// Delayed pending-state gate: suppresses loading skeletons and spinners on fast local Host reads
// (<150ms by default) so warm/near-instant transitions never flash empty chrome, while resetting
// synchronously on render the instant `pending` clears.
import { useEffect, useState } from "react";

export function useDelayedPending(pending: boolean, delayMs = 150): boolean {
  const [armed, setArmed] = useState(() => pending && delayMs <= 0);

  useEffect(() => {
    if (!pending) {
      setArmed(false);
      return;
    }
    if (delayMs <= 0) {
      setArmed(true);
      return;
    }
    const timer = setTimeout(() => setArmed(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, pending]);

  return pending && (delayMs <= 0 || armed);
}
