import { z } from "zod";
import { type ChangeArea, ChangedFile } from "../events.ts";

const files = z.array(ChangedFile.extend({ path: z.string().min(1).max(4096) })).max(1000);

/** The shipped ranking has a fixed input and output on every channel. */
export function rankChanges(input: readonly ChangedFile[], includeTests = false) {
  if (input.length > 1000) throw new Error("quota_exceeded");
  const rows: { path: string; area: ChangeArea; lines: number }[] = [];
  let missing = 0;
  for (const file of files.parse(input)) {
    if (!includeTests && /\.(test|spec)\.[jt]sx?$/.test(file.path)) continue;
    if (file.additions === null || file.deletions === null) {
      missing++;
      continue;
    }
    const lines = file.additions + file.deletions;
    if (!Number.isSafeInteger(lines)) throw new Error("invalid_value");
    rows.push({ path: file.path, area: file.area, lines });
  }
  rows.sort((a, b) => b.lines - a.lines);
  return { rows: rows.slice(0, 100), missing, truncated: Math.max(0, rows.length - 100) };
}

export const pluginSampleChanges: readonly ChangedFile[] = [
  { area: "staged", status: "M", path: "src/summary.ts", additions: 24, deletions: 5 },
  { area: "staged", status: "A", path: "ui/Empty.spec.tsx", additions: 6, deletions: 1 },
  { area: "unstaged", status: "M", path: "ui/Panel.tsx", additions: 12, deletions: 2 },
  { area: "unstaged", status: "A", path: "src/summary.test.ts", additions: 36, deletions: 0 },
];
