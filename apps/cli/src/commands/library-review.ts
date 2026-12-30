import type { HostClient } from "@ramulus/client/host-client";
import {
  changeLibraryTarget,
  type LibraryEntry,
  type LibraryTarget,
  libraryProfileAddress,
  resolveLibraryTarget,
  validLibraryTargetChange,
} from "@ramulus/core";
import { flagStr, type ParsedArgs } from "../framework/args.ts";
import { CliError, EXIT_CONFLICT, EXIT_USAGE } from "../framework/envelope.ts";
import { cliText as t } from "../i18n.ts";
import { invalid, missing } from "./manage.ts";

export function revisionFlag(parsed: ParsedArgs, name: "pin" | "if-revision" | "revision" = "if-revision") {
  if (!parsed.flags.has(name)) return undefined;
  const raw = flagStr(parsed, name);
  if (
    parsed.flags.get(name)?.length !== 1 ||
    !raw ||
    !/^[0-9]+$/.test(raw) ||
    !Number.isSafeInteger(Number(raw)) ||
    (name !== "pin" && Number(raw) === 0)
  )
    invalid(`--${name}`);
  return Number(raw);
}

export function removalEntry(entries: LibraryEntry[], ref: string, exact: boolean) {
  const byId = entries.find((e) => e.id === ref);
  if (byId || exact) return byId;
  const matches = entries.filter((e) => e.resource.name === ref);
  if (matches.length > 1) {
    const candidates = matches.map(({ id, resource, revision }) => ({ entryId: id, kind: resource.kind, revision }));
    throw new CliError({
      code: "ambiguous_entry",
      exitCode: EXIT_USAGE,
      message:
        t("Multiple entries share this name. Choose an ID.", "存在同名条目，请按 ID 选择。") +
        " " +
        candidates.map((e) => `${e.kind} ${e.entryId}`).join(", "),
      detail: { candidates },
      hint: "ramulus library remove <entryId> --if-revision <revision> --dry-run --json",
    });
  }
  return matches[0];
}

/** A stale snapshot is expected after success. Only the Host can match the original request and actor. */
export async function reviewSelection(
  client: HostClient,
  selection: { entry: LibraryEntry | undefined; revision: number | undefined }[],
  commandId: string | undefined,
): Promise<boolean> {
  const stale = selection.find(
    ({ entry, revision }) => !entry || (revision !== undefined && revision !== entry.revision),
  );
  if (!stale) return false;
  if (commandId && stale.revision !== undefined && (await client.getReceipt?.(commandId))) return true;
  if (!stale.entry) missing("entry");
  throw new CliError({
    code: "library_changed",
    exitCode: EXIT_CONFLICT,
    message: t("Review the latest revision.", "请核对最新修订。"),
    detail: { entryId: stale.entry.id, revision: stale.entry.revision },
    ...(commandId ? { hint: `ramulus receipt get ${commandId} --json` } : {}),
  });
}

export function reviewTarget(
  entry: LibraryEntry,
  target: LibraryTarget,
  enabled: boolean,
  inherit: boolean | undefined,
  executors: readonly { id: string }[],
) {
  const { executor, workspaceId } = target;
  if (!validLibraryTargetChange(target, enabled, inherit)) invalid("workspace | inherit | pin");
  if (entry.resource.kind === "suite" && (inherit || enabled)) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "launch_only",
      message: t("Choose a Suite when launching a session.", "请在启动会话时选择套件。"),
    });
  }
  const targets = changeLibraryTarget(entry.targets, target, enabled, inherit);
  const after = resolveLibraryTarget({ targets }, workspaceId, executor);
  const executorId = libraryProfileAddress(executor)?.executor ?? executor;
  const registered = executors.some((item) => item.id === executorId);
  return {
    entryId: entry.id,
    revision: entry.revision,
    executor,
    changed: targets !== entry.targets,
    before: resolveLibraryTarget({ targets: entry.targets }, workspaceId, executor),
    after,
    disabled: !!entry.disabled,
    offHere: !!entry.offHere,
    registered,
    assignment: !after.enabled
      ? "unassigned"
      : entry.disabled || entry.offHere
        ? "paused"
        : !registered
          ? "unregistered"
          : "assigned",
  };
}
