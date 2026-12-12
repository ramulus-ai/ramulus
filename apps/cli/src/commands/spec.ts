// Full `ramulus spec` CLI command family routing exclusively through @ramulus/client.
// Honors RAMULUS_SPEC_SOURCE_ID, RAMULUS_SPEC_CHANGE_ID, Pinned Agent Mode, and exit codes 0-6.
import type { HostClient } from "@ramulus/client/host-client";
import { KnowledgeScope, SpecCommentKind, SpecMode, SpecStatus } from "@ramulus/core";
import { flagBool, flagInt, flagList, flagStr, type ParsedArgs, readPayloadText } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_AUTH, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";

function requireKnowledgeClient(client: HostClient): NonNullable<HostClient["knowledge"]> {
  if (!client.knowledge) {
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: "unsupported",
      message: "The Host does not expose knowledge",
    });
  }
  return client.knowledge;
}

function requireOperatorMode(env: NodeJS.ProcessEnv, action: string): void {
  if (isAgentMode(env)) {
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "human_only",
      message: `Command "${action}" is restricted to human operators in Pinned Agent Mode.`,
    });
  }
}

function needFlagOrArg(
  parsed: ParsedArgs,
  args: string[],
  flag: string,
  argIndex: number,
  envVal: string | undefined,
  label: string,
): string {
  const value = flagStr(parsed, flag) ?? args[argIndex] ?? envVal;
  if (!value?.trim()) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: `Missing required ${label}. Pass --${flag} <id> or positional argument.`,
    });
  }
  return value.trim();
}

function readContentArg(parsed: ParsedArgs): string | undefined {
  const inline = flagStr(parsed, "content");
  if (inline !== undefined) return inline;
  const file = flagStr(parsed, "file");
  if (file) return readPayloadText(file);
  if (flagBool(parsed, "stdin")) return readPayloadText("-");
  return undefined;
}

export function registerSpecCommands(registry: CommandRegistry): void {
  // ═══════════════════════════════════════════════════════════════════════════
  // ramulus spec ...
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "spec",
    subcommand: "sources",
    summary: "List global and project Spec sources",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const list = await requireKnowledgeClient(target.client).listSources("spec");
        return {
          data: list,
          renderText: () =>
            list.length === 0
              ? "No Spec sources mounted."
              : list.map((s) => `${s.id}  [${s.scope}]  ${s.label}  (${s.docCount} docs)  ${s.rootPath}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "mount",
    summary: "Mount a project in-repo or global managed Spec source (operator-only)",
    usage:
      "ramulus spec mount --label <name> --scope <project|global_bound|global_shared> [--workspace <id>] [--subpath <rel>]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env, "spec mount");
      const label = flagStr(parsed, "label") ?? parsed.positionals[2];
      const scopeRaw = flagStr(parsed, "scope") ?? "global_bound";
      const scope = KnowledgeScope.safeParse(scopeRaw);
      if (!label || !scope.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide --label <name> and --scope <project|global_bound|global_shared>.",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("knowledge.source.mount", {
          domain: "spec",
          scope: scope.data,
          projectId: flagStr(parsed, "project") ?? null,
          workspaceId: flagStr(parsed, "workspace") ?? null,
          label,
          subPath: flagStr(parsed, "subpath") ?? "",
          externalStoreRoot: flagStr(parsed, "store-root") ?? null,
          linkedWorkspaceIds: flagList(parsed, "link-workspace"),
          linkedProjectIds: flagList(parsed, "link-project"),
          initializeIfMissing: !flagBool(parsed, "no-init"),
        });
        assertReceiptAccepted(receipt, "spec mount");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "unmount",
    summary: "Unmount a Spec source (operator-only)",
    usage: "ramulus spec unmount <sourceId> [--delete-files]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env, "spec unmount");
      const sourceId = needFlagOrArg(parsed, args, "source", 0, undefined, "sourceId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("knowledge.source.unmount", {
          sourceId,
          deleteManagedFiles: flagBool(parsed, "delete-files"),
        });
        assertReceiptAccepted(receipt, "spec unmount");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "promote",
    summary: "Promote a global Spec source into a project workspace directory (operator-only)",
    usage: "ramulus spec promote <sourceId> --workspace <id> --subpath <rel> [--dry-run] [--overwrite] [--switch]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env, "spec promote");
      const sourceId = needFlagOrArg(parsed, args, "source", 0, undefined, "sourceId");
      const workspaceId = flagStr(parsed, "workspace");
      const subPath = flagStr(parsed, "subpath");
      if (!workspaceId || !subPath) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide --workspace <id> and --subpath <rel>.",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (flagBool(parsed, "dry-run")) {
          const preview = await requireKnowledgeClient(target.client).promotePreview(sourceId, workspaceId, subPath);
          return { data: preview };
        }
        const receipt = await target.client.command("knowledge.source.promote", {
          sourceId,
          targetWorkspaceId: workspaceId,
          targetSubPath: subPath,
          overwriteExisting: flagBool(parsed, "overwrite"),
          switchToProjectScope: flagBool(parsed, "switch"),
        });
        assertReceiptAccepted(receipt, "spec promote");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "history",
    summary: "Show built-in Git snapshot history for a Spec source",
    usage: "ramulus spec history <sourceId> [--limit <n>]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const sourceId = needFlagOrArg(parsed, args, "source", 0, env.RAMULUS_SPEC_SOURCE_ID, "sourceId");
      const limit = flagInt(parsed, "limit") ?? 20;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const rows = await requireKnowledgeClient(target.client).sourceHistory(sourceId, limit);
        return {
          data: rows,
          renderText: () =>
            rows.length === 0
              ? "No Git snapshot history available."
              : rows.map((r) => `${r.shortCommit}  ${r.action ?? "commit"}  ${r.subject}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "rollback",
    summary: "Roll back a Spec source to a prior Git snapshot commit (operator-only)",
    usage: "ramulus spec rollback <sourceId> <commit>",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env, "spec rollback");
      const sourceId = needFlagOrArg(parsed, args, "source", 0, undefined, "sourceId");
      const commit = flagStr(parsed, "commit") ?? args[1];
      if (!commit) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide target <commit>." });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("knowledge.history.rollback", { sourceId, commit });
        assertReceiptAccepted(receipt, "spec rollback");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "list",
    summary: "List Spec changes, specs, or archived entries",
    usage: "ramulus spec list [--source <id>] [--seg changes|specs|archive]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, env }) => {
      const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
      const seg = flagStr(parsed, "seg");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const sources = sourceId ? [{ id: sourceId }] : await requireKnowledgeClient(target.client).listSources("spec");
        const trees = await Promise.all(sources.map((s) => requireKnowledgeClient(target.client).specTree(s.id)));
        let changes = trees.flatMap((t) => t.changes);
        if (seg) changes = changes.filter((c) => c.segment === seg);
        return {
          data: changes,
          renderText: () =>
            changes.length === 0
              ? "No Spec items found."
              : changes
                  .map(
                    (c) =>
                      `${c.id}  [${c.mode}/${c.status}]  ${c.title}  (${c.taskDone}/${c.taskTotal} tasks, ${c.openCommentCount} comments)  ${c.primaryFile}`,
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "show",
    summary: "Inspect a Spec change or read a specific Spec document / heading section",
    usage: "ramulus spec show <changeId|relPath> [--source <id>] [--section <slug>]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const idOrPath = args[0] ?? env.RAMULUS_SPEC_CHANGE_ID;
      if (!idOrPath) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <changeId> or <relPath>.",
        });
      }
      const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
      const section = flagStr(parsed, "section") ?? null;
      const workingCopyWorkspaceId = flagStr(parsed, "working-copy") ?? null;
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (sourceId && idOrPath.endsWith(".md")) {
          const doc = await requireKnowledgeClient(target.client).specDoc(sourceId, idOrPath, {
            section,
            workingCopyWorkspaceId,
          });
          return { data: doc, renderText: () => doc.content };
        }
        const change = await requireKnowledgeClient(target.client).specChange(idOrPath);
        const doc = await requireKnowledgeClient(target.client).specDoc(change.sourceId, change.primaryFile, {
          section,
          workingCopyWorkspaceId,
        });
        return { data: { change, doc }, renderText: () => doc.content };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "create",
    summary: "Create a generic, quick, or structured Spec change",
    usage:
      "ramulus spec create <title> [--source <id>] [--mode generic|quick|structured] [--slug <slug>] [--summary <text>]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const title = args[0] ?? flagStr(parsed, "title");
      const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
      if (!title || !sourceId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <title> and --source <sourceId>.",
        });
      }
      const modeParsed = SpecMode.safeParse(flagStr(parsed, "mode") ?? "quick");
      if (!modeParsed.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Invalid --mode (generic|quick|structured).",
        });
      }
      const slug = flagStr(parsed, "slug");
      const initialContent = readContentArg(parsed);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.change.create", {
          sourceId,
          title,
          ...(slug ? { slug } : {}),
          mode: modeParsed.data,
          summary: flagStr(parsed, "summary") ?? "",
          ...(initialContent !== undefined ? { initialContent } : {}),
          linkedWorkspaceId: flagStr(parsed, "workspace") ?? null,
        });
        assertReceiptAccepted(receipt, "spec create");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "save",
    summary: "Save Markdown content to a Spec document with optional optimistic expectedDigest",
    usage:
      "ramulus spec save <relPath> --source <id> (--file <path> | --content <text> | --stdin) [--expected-digest <sha>]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const relPath = args[0] ?? flagStr(parsed, "path");
      const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
      const content = readContentArg(parsed);
      if (!relPath || !sourceId || content === undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <relPath>, --source <id>, and content (--file / --content / --stdin).",
        });
      }
      const expectedDigest = flagStr(parsed, "expected-digest");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.doc.save", {
          sourceId,
          relPath,
          content,
          ...(expectedDigest ? { expectedDigest } : {}),
        });
        assertReceiptAccepted(receipt, "spec save");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "status",
    summary: "Inspect or update a Spec change lifecycle status",
    usage: "ramulus spec status <changeId> [--set <draft|review|approved|implementing|verifying|archived|abandoned>]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const changeId = needFlagOrArg(parsed, args, "change", 0, env.RAMULUS_SPEC_CHANGE_ID, "changeId");
      const setRaw = flagStr(parsed, "set");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (setRaw) {
          const parsedStatus = SpecStatus.safeParse(setRaw);
          if (!parsedStatus.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_argument",
              message: `Invalid status: ${setRaw}`,
            });
          }
          if (parsedStatus.data === "approved" || parsedStatus.data === "archived") {
            requireOperatorMode(env, `spec status --set ${parsedStatus.data}`);
          }
          const receipt = await target.client.command("spec.change.updateStatus", {
            changeId,
            status: parsedStatus.data,
          });
          assertReceiptAccepted(receipt, "spec status");
          return { receipt, data: receipt.result };
        }
        const change = await requireKnowledgeClient(target.client).specChange(changeId);
        return { data: change, renderText: () => `${change.id}  ${change.title}  [${change.mode}/${change.status}]` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "upgrade",
    summary: "Progressively upgrade a Generic or Quick Spec into a Structured Change",
    usage: "ramulus spec upgrade <changeId>",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const changeId = needFlagOrArg(parsed, args, "change", 0, env.RAMULUS_SPEC_CHANGE_ID, "changeId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.change.upgradeMode", {
          changeId,
          targetMode: "structured",
        });
        assertReceiptAccepted(receipt, "spec upgrade");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "validate",
    summary: "Run soft non-blocking validation lint on a Spec change",
    usage: "ramulus spec validate <changeId>",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const changeId = needFlagOrArg(parsed, args, "change", 0, env.RAMULUS_SPEC_CHANGE_ID, "changeId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const report = await requireKnowledgeClient(target.client).specValidate(changeId);
        return {
          data: report,
          renderText: () =>
            report.issues.length === 0
              ? `OK (${report.taskDone}/${report.taskTotal} tasks done)`
              : report.issues.map((i) => `[${i.severity}] ${i.code}: ${i.message}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "comments",
    summary: "List inline review comments on a Spec source or change",
    usage: "ramulus spec comments [changeId] [--source <id>] [--path <rel>] [--open]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const changeId = flagStr(parsed, "change") ?? args[0] ?? env.RAMULUS_SPEC_CHANGE_ID;
      const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
      const relPath = flagStr(parsed, "path");
      const onlyOpen = flagBool(parsed, "open");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const list = await requireKnowledgeClient(target.client).specComments({
          ...(sourceId ? { sourceId } : {}),
          ...(changeId ? { changeId } : {}),
          ...(relPath ? { relPath } : {}),
          onlyOpen,
        });
        return {
          data: list,
          renderText: () =>
            list.length === 0
              ? "No comments."
              : list
                  .map(
                    (c) =>
                      `${c.id}  [${c.status}/${c.kind}]  ${c.relPath}:L${c.anchor.lineStart}  "${c.anchor.quote.slice(0, 40)}" — ${c.messages[c.messages.length - 1]?.body ?? ""}`,
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "comment",
    summary: "Add, reply to, or resolve inline review comments (add | reply | resolve)",
    usage: "ramulus spec comment <add|reply|resolve> ...",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const action = args[0];
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (action === "reply") {
          const threadId = args[1] ?? flagStr(parsed, "thread");
          const body = flagStr(parsed, "body") ?? args[2];
          if (!threadId || !body) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message: "Usage: ramulus spec comment reply <threadId> --body <text>",
            });
          }
          const receipt = await target.client.command("spec.comment.reply", {
            threadId,
            body,
            resolve: flagBool(parsed, "resolve"),
          });
          assertReceiptAccepted(receipt, "spec comment reply");
          return { receipt, data: receipt.result };
        }
        if (action === "resolve") {
          const threadId = args[1] ?? flagStr(parsed, "thread");
          if (!threadId) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message: "Usage: ramulus spec comment resolve <threadId>",
            });
          }
          const receipt = await target.client.command("spec.comment.resolve", {
            threadId,
            resolved: !flagBool(parsed, "reopen"),
          });
          assertReceiptAccepted(receipt, "spec comment resolve");
          return { receipt, data: receipt.result };
        }
        if (action === "add") {
          const sourceId = flagStr(parsed, "source") ?? env.RAMULUS_SPEC_SOURCE_ID;
          const relPath = flagStr(parsed, "path");
          const body = flagStr(parsed, "body");
          const quote = flagStr(parsed, "quote") ?? body ?? "";
          const line = flagInt(parsed, "line") ?? 1;
          const kindParsed = SpecCommentKind.safeParse(flagStr(parsed, "kind") ?? "change_request");
          if (!sourceId || !relPath || !body || !kindParsed.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message:
                "Usage: ramulus spec comment add --source <id> --path <rel> --line <n> --quote <text> --body <text>",
            });
          }
          const receipt = await target.client.command("spec.comment.add", {
            sourceId,
            relPath,
            changeId: flagStr(parsed, "change") ?? env.RAMULUS_SPEC_CHANGE_ID ?? null,
            kind: kindParsed.data,
            anchor: { lineStart: line, lineEnd: flagInt(parsed, "end-line") ?? line, quote, prefix: "", suffix: "" },
            body,
          });
          assertReceiptAccepted(receipt, "spec comment add");
          return { receipt, data: receipt.result };
        }
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Expected subcommand: add | reply | resolve",
        });
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "revise",
    summary: "Dispatch a Planning Boundary Agent to address open Spec review comments",
    usage: "ramulus spec revise <changeId> [--instruction <text>] [--executor <id>] [--model <id>]",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const changeId = needFlagOrArg(parsed, args, "change", 0, env.RAMULUS_SPEC_CHANGE_ID, "changeId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.reviseWithAgent", {
          changeId,
          instruction: flagStr(parsed, "instruction") ?? "",
          executor: flagStr(parsed, "executor") ?? null,
          model: flagStr(parsed, "model") ?? null,
          effort: flagStr(parsed, "effort") ?? null,
        });
        assertReceiptAccepted(receipt, "spec revise");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "task",
    summary: "Check/uncheck a Spec checklist task or dispatch implementation (check | dispatch)",
    usage: "ramulus spec task <check|dispatch> <changeId> ...",
    mutating: true,
    requiredCapabilities: ["spec.write"],
    handler: async ({ parsed, args, env }) => {
      const sub = args[0];
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (sub === "check") {
          const changeId = args[1] ?? flagStr(parsed, "change") ?? env.RAMULUS_SPEC_CHANGE_ID;
          const taskKey = args[2] ?? flagStr(parsed, "task");
          if (!changeId || !taskKey) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message: "Usage: ramulus spec task check <changeId> <taskKey> [--done|--undone]",
            });
          }
          const checked = !flagBool(parsed, "undone");
          const receipt = await target.client.command("spec.task.toggle", { changeId, taskKey, checked });
          assertReceiptAccepted(receipt, "spec task check");
          return { receipt, data: receipt.result };
        }
        if (sub === "dispatch") {
          const changeId = args[1] ?? flagStr(parsed, "change") ?? env.RAMULUS_SPEC_CHANGE_ID;
          if (!changeId) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "missing_argument",
              message:
                "Usage: ramulus spec task dispatch <changeId> [--mode worktree_agent|single_agent|suite_dag|draft]",
            });
          }
          const modeRaw = flagStr(parsed, "mode") ?? "worktree_agent";
          if (!["single_agent", "worktree_agent", "suite_dag", "draft"].includes(modeRaw)) {
            throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: `Invalid mode: ${modeRaw}` });
          }
          const receipt = await target.client.command("spec.task.dispatch", {
            changeId,
            mode: modeRaw as "single_agent" | "worktree_agent" | "suite_dag" | "draft",
            workspaceId: flagStr(parsed, "workspace") ?? null,
            suiteName: flagStr(parsed, "suite") ?? null,
            executor: flagStr(parsed, "executor") ?? null,
            model: flagStr(parsed, "model") ?? null,
            effort: flagStr(parsed, "effort") ?? null,
            branch: flagStr(parsed, "branch") ?? null,
            extraInstructions: flagStr(parsed, "instruction") ?? "",
          });
          assertReceiptAccepted(receipt, "spec task dispatch");
          return { receipt, data: receipt.result };
        }
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Expected subcommand: check | dispatch",
        });
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "archive-preview",
    summary: "Preview Delta Spec merges before archiving",
    usage: "ramulus spec archive-preview <changeId>",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const changeId = needFlagOrArg(parsed, args, "change", 0, env.RAMULUS_SPEC_CHANGE_ID, "changeId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const preview = await requireKnowledgeClient(target.client).specArchivePreview(changeId);
        return { data: preview };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "archive",
    summary: "Merge Delta Specs and archive a completed Spec change (operator-only)",
    usage: "ramulus spec archive <changeId> [--no-merge] [--summary <text>]",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      requireOperatorMode(env, "spec archive");
      const changeId = needFlagOrArg(parsed, args, "change", 0, undefined, "changeId");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = await target.client.command("spec.change.archive", {
          changeId,
          mergeDeltas: !flagBool(parsed, "no-merge"),
          summary: flagStr(parsed, "summary") ?? "",
        });
        assertReceiptAccepted(receipt, "spec archive");
        return { receipt, data: receipt.result };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "spec",
    subcommand: "search",
    summary: "Full-text FTS5 search across Spec sources",
    usage: "ramulus spec search <query> [--source <id>] [--scope project|global_bound|global_shared] [--limit <n>]",
    requiredCapabilities: ["spec.read"],
    handler: async ({ parsed, args, env }) => {
      const query = args.join(" ").trim() || flagStr(parsed, "q") || "";
      if (!query)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide search <query>." });
      const scopeRaw = flagStr(parsed, "scope");
      const scope = scopeRaw ? KnowledgeScope.parse(scopeRaw) : undefined;
      const sourceId = flagStr(parsed, "source") ?? undefined;
      const limit = flagInt(parsed, "limit") ?? 20;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const hits = await requireKnowledgeClient(target.client).search(query, {
          domain: "spec",
          ...(scope ? { scope } : {}),
          ...(sourceId ? { sourceId } : {}),
          limit,
        });
        return {
          data: hits,
          renderText: () =>
            hits.length === 0
              ? "No matches."
              : hits.map((h) => `[${h.scope}] ${h.sourceLabel}/${h.relPath} — ${h.title}\n  ${h.snippet}`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
}
