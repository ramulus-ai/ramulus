import type { NativeToolId } from "@ramulus/core";

// Transparent, theme-aware marks. Keep the silhouette legible at row and
// option-card sizes without a tile behind it.
type ToolIconId = NativeToolId | "rg" | "jq";
const shapes: Record<ToolIconId, string> = {
  gh: "M9 21v-3c-4 1-4-2-6-2m12 5v-3.5c0-1-.3-1.6-1-2 4-.5 6-2.5 6-6 0-1.6-.6-3-1.7-4 .4-1.1.3-2.2-.2-3.5-1.4.1-2.7.7-4 1.6a14 14 0 0 0-4.2 0C8.6 2.7 7.3 2.1 5.9 2c-.5 1.3-.6 2.4-.2 3.5C4.6 6.5 4 7.9 4 9.5c0 3.5 2 5.5 6 6-.7.4-1 1.1-1 2V18",
  delta: "m12 3 10 17H2L12 3Zm-5 9h10",
  rg: "M3 5h15M3 10h6M3 15h4m12-1.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0Zm-1.2 3.3L22 21",
  jq: "M9 3c-3 0-3 2-3 4v2q0 3-3 3 3 0 3 3v2c0 2 0 4 3 4m6-18c3 0 3 2 3 4v2q0 3 3 3-3 0-3 3v2c0 2 0 4-3 4M12 9v.3m0 5v.3",
  android: "M2 16a10 10 0 0 1 20 0H2ZM5 3l3 4m11-4-3 4m-8 5v.3m8-.3v.3M7 20h10",
  adb: "M8 3v5m8-5v5M5 8h14v2a7 7 0 0 1-14 0V8Zm7 9v5m-3-10h6",
  emulator:
    "M10 17H4a2 2 0 0 1-2-2V5q0-2 2-2h14q2 0 2 2M6 21h4M8 17v4m7-13h5q2 0 2 2v10q0 2-2 2h-5q-2 0-2-2V10q0-2 2-2Zm2 11h1",
  simctl: "M7 3h7a2 2 0 0 1 2 2v10q0 2-2 2H6q-2 0-2-2V6q0-3 3-3Zm13 4v12q0 2-2 2H9m0-7h2",
  devicectl: "M11 21H6q-2 0-2-2V5q0-2 2-2h9q2 0 2 2v5M8 3v2h5V3m-1 13 3 3 6-7",
  axe: "M4 20 16 5m-5 0 3-3 8 6-4 6q-1-6-7-9ZM4 14l-2 3m5 5 2-2",
};

export function NativeToolIcon({ id }: { id: ToolIconId }) {
  return (
    <svg
      className="native-tool-icon"
      data-tool={id}
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={shapes[id]} />
    </svg>
  );
}
