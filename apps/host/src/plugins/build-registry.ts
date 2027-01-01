import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRegistry, localSnapshot, type RegistrySource, writeRegistry } from "./registry-build.ts";

type Arguments = {
  root: string;
  output: string;
  source: RegistrySource;
};

function option(args: string[], name: string) {
  const prefix = `--${name}=`;
  const value = args.find((arg) => arg.startsWith(prefix));
  return value?.slice(prefix.length);
}

function positive(name: string, value: string | undefined) {
  if (!value || !/^\d+$/.test(value)) throw Error(`invalid_${name}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw Error(`invalid_${name}`);
  return parsed;
}

function revision(value: string | undefined) {
  if (!value || !/^\d+$/.test(value)) throw Error("invalid_revision");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw Error("invalid_revision");
  return parsed;
}

/** Parse the intentionally small command used by the community repository.
 * Two positional arguments are enough for a local/offline snapshot. The
 * optional identity flags are only for the protected publication job. */
export function parseRegistryBuildArgs(argv: readonly string[]): Arguments {
  const allowed = new Set(["repository-id", "owner-id", "commit", "revision"]);
  const seen = new Set<string>();
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2).split("=", 1)[0] ?? "";
    if (!allowed.has(name) || seen.has(name) || !arg.includes("=")) throw Error("usage");
    seen.add(name);
  }
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  if (positional.length !== 2) throw Error("usage");
  const [root, output] = positional;
  if (!root || !output) throw Error("usage");
  const repository = option([...argv], "repository-id") ?? process.env.RAMULUS_REGISTRY_REPOSITORY_ID;
  const owner = option([...argv], "owner-id") ?? process.env.RAMULUS_REGISTRY_OWNER_ID;
  const commit = option([...argv], "commit") ?? process.env.RAMULUS_REGISTRY_COMMIT;
  const revisionValue = option([...argv], "revision") ?? process.env.RAMULUS_REGISTRY_REVISION;
  if (repository === undefined && owner === undefined && commit === undefined && revisionValue === undefined)
    return { root: resolve(root), output: resolve(output), source: localSnapshot };
  if (!repository || !owner || !commit || revisionValue === undefined || !/^[a-f0-9]{40}$/.test(commit))
    throw Error("invalid_identity");
  const publishedRevision = revision(revisionValue);
  if (publishedRevision === 0) throw Error("invalid_revision");
  return {
    root: resolve(root),
    output: resolve(output),
    source: {
      repositoryId: positive("repository_id", repository),
      ownerId: positive("owner_id", owner),
      commit,
      revision: publishedRevision,
    },
  };
}

export async function buildRegistryCommand(argv: readonly string[]) {
  const args = parseRegistryBuildArgs(argv);
  if (existsSync(args.output)) throw Error("output_exists");
  const snapshot = await buildRegistry(args.root, args.source);
  const parent = dirname(args.output);
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  const staging = join(parent, `.plugin-registry-${process.pid}-${Date.now()}`);
  try {
    writeRegistry(snapshot, staging);
    renameSync(staging, args.output);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return {
    digest: snapshot.digest,
    entries: snapshot.bundles.size,
    output: args.output,
    ...args.source,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await buildRegistryCommand(process.argv.slice(2))));
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : "invalid_source" }));
    process.exitCode = 2;
  }
}
