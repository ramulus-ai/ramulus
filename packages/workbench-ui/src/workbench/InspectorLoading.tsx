import { type CSSProperties, useEffect, useState } from "react";

/** Show feedback for a slow first read without flashing on a warm or fast local read. */
export function InspectorLoading({ label, depth = 0 }: { label: string; depth?: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return shown ? (
    <div className="inspector-loading" role="status" style={{ "--d": depth } as CSSProperties}>
      {label}
    </div>
  ) : null;
}
