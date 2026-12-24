import { useEffect, useState } from "react";

/** Show feedback for a slow first read without flashing on a warm or fast local read. */
export function InspectorLoading({ label, inline }: { label: string; inline?: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 150);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  if (inline) return <span className="spin" role="status" aria-label={label} />;
  return (
    <div className="inspector-loading" role="status">
      {label}
    </div>
  );
}
