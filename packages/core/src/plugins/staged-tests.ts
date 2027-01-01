import { z } from "zod";
import { PluginPath } from "./values.ts";

/** Only an operator may pick these paths. A test never resolves imports
 * against a project directory or asks the Host to fetch another file. */
export const stagedHelperLimit = 4;
export const PluginTestTarget = z.strictObject({
  test: PluginPath,
  helpers: z.array(PluginPath).max(stagedHelperLimit),
});
export type PluginTestTarget = z.infer<typeof PluginTestTarget>;

function sourceName(path: string) {
  const name = path.split("/").pop();
  return (
    !!name &&
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.[jt]s$/.test(name) &&
    !/\.(test|spec|d)\.[jt]s$/i.test(name) &&
    PluginPath.safeParse(path).success
  );
}

export function stagedTestPaths(subject: string) {
  if (!sourceName(subject)) return [];
  const base = subject.slice(0, -3);
  const same = subject.slice(-2);
  const other = same === "ts" ? "js" : "ts";
  return [same, other]
    .flatMap((ext) => ["test", "spec"].map((kind) => `${base}.${kind}.${ext}`))
    .filter((file) => PluginPath.safeParse(file).success);
}

export function stagedHelperAllowed(subject: string, file: string) {
  return (
    sourceName(file) &&
    file.toLowerCase() !== subject.toLowerCase() &&
    subject.slice(0, subject.lastIndexOf("/") + 1) === file.slice(0, file.lastIndexOf("/") + 1)
  );
}

export function validTestTarget(subject: string, target: PluginTestTarget) {
  return (
    stagedTestPaths(subject).includes(target.test) &&
    target.helpers.length <= stagedHelperLimit &&
    target.helpers.every((file) => stagedHelperAllowed(subject, file)) &&
    new Set(target.helpers.map((file) => file.toLowerCase())).size === target.helpers.length
  );
}
