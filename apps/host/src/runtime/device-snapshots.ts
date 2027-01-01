import { type NativeDeviceAction, type NativeResult, NativeSnapshotName, NativeSnapshots } from "@ramulus/core";

type Action = Extract<NativeDeviceAction, { kind: "snapshot" }>;
type Console = (...args: string[]) => Promise<string>;

// Snapshot names may contain spaces in third-party tools. Do not split
// on whitespace and accidentally offer an action on a different snapshot.
export function parseSnapshots(output: string): NativeSnapshots {
  const rows = output.replaceAll("\r", "").trim().split("\n");
  if (rows.pop() !== "OK") throw new Error("unavailable");
  if (rows.length === 1 && /^There is no snapshot available\.?$/.test(rows[0] ?? "")) return { snapshots: [] };
  if (!rows.shift()?.startsWith("List of snapshots") || !/^ID\s+TAG\s+VM SIZE/.test(rows.shift() ?? ""))
    throw new Error("unavailable");
  const snapshots: NativeSnapshots["snapshots"] = [];
  for (const line of rows) {
    const match = /^\s*(?:--|\d+)\s+(.+?)\s+\d+(?:\.\d+)?[KMGT]?\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+/.exec(
      line,
    );
    if (!match) throw new Error("unavailable");
    const name = NativeSnapshotName.safeParse(match[1]);
    if (!name.success) continue;
    // The local emulator console prints a wall clock in the Host time zone.
    const savedAt = Date.parse(`${match[2]}T${match[3]}`);
    snapshots.push({ name: name.data, ...(savedAt >= 0 ? { savedAt } : {}) });
  }
  snapshots.sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
  return NativeSnapshots.parse({ snapshots });
}

export async function changeSnapshot(action: Action, command: Console): Promise<NativeResult["state"]> {
  const { name, operation } = action;
  if (!NativeSnapshotName.safeParse(name).success) return "unavailable";
  const before = parseSnapshots(await command("list")).snapshots;
  if (
    operation === "save"
      ? before.some((s) => s.name.toLowerCase() === name.toLowerCase())
      : !before.some((s) => s.name === name)
  )
    return "unavailable";
  try {
    const response = await command(operation, name);
    if (/^KO:/m.test(response)) return "failed";
    if (response.trim() !== "OK") return "unknown";
    if (operation === "load") {
      const result = (await command("get")).trim().split(/\r?\n/);
      return result[0] === name && result[1] === "OK" ? "ok" : "unknown";
    }
    const after = parseSnapshots(await command("list")).snapshots;
    return after.some((s) => s.name === name) === (operation === "save") ? "ok" : "unknown";
  } catch {
    // The console can disconnect after accepting a mutation. Never replay it.
    return "unknown";
  }
}
