// Complete `ramulus pet` v2.0 CLI command suite routing exclusively through @ramulus/client (`client.pet` & `client.command`).
// Supports `--json`, `--pet <petId|slug>`, `--command-id <id>`, Pinned Agent Mode, and exit codes 0..6 (`EXIT_CONFLICT` on 409).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { HostClient, PetAvatarUploadPayload, PetClient, PetDelegationTarget } from "@ramulus/client";
import {
  type CommandOf,
  PetAvatarFrameMode,
  PetAvatarMotionStyle,
  PetAvatarPackManifest,
  PetCustomAvatarKind,
  type PetMatter,
  type PetMemoryConfidence,
  type PetMemoryImportance,
  type PetMemoryTier,
  PetMessageIntent,
  PetMessageRef,
  type PetRef,
  type PetSummary,
  type PetTriggerRuleInput,
  type PetTriggerSource,
} from "@ramulus/core";
import {
  flagBool,
  flagInt,
  flagList,
  flagStr,
  type ParsedArgs,
  readJsonInput,
  readPayloadText,
  readTextOption,
} from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};

function inferMimeFromPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function requirePetClient(client: HostClient): PetClient {
  if (!client.pet) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "pet_unavailable",
      message: "Connected Host client does not expose the Pet v2.0 API.",
    });
  }
  return client.pet;
}

function parseArtifactSpecs(
  parsed: ParsedArgs,
  flagName: "artifact" | "attachment",
): Array<{ path: string; name: string; mime: string }> {
  const paths = flagList(parsed, flagName);
  if (paths.length === 0) return [];
  const names = flagList(parsed, "name");
  const mimes = flagList(parsed, "mime");
  return paths.map((path, idx) => {
    const trimmed = path.trim();
    if (!trimmed) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_argument",
        message: `--${flagName} path cannot be empty`,
      });
    }
    return {
      path: trimmed,
      name: names[idx]?.trim() || basename(trimmed) || trimmed,
      mime: mimes[idx]?.trim() || inferMimeFromPath(trimmed),
    };
  });
}

function parseMessageRefs(parsed: ParsedArgs, env: NodeJS.ProcessEnv): PetMessageRef[] {
  const rawList = flagList(parsed, "ref");
  const out: PetMessageRef[] = [];
  for (const rawInput of rawList) {
    const raw = rawInput.trim();
    if (!raw) continue;
    if (raw.startsWith("{")) {
      try {
        const parsedJson = PetMessageRef.safeParse(JSON.parse(raw));
        if (!parsedJson.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_ref",
            message: `Invalid JSON --ref: ${parsedJson.error.issues.map((i) => i.message).join("; ")}`,
          });
        }
        out.push(parsedJson.data);
        continue;
      } catch (err) {
        if (err instanceof CliError) throw err;
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Invalid JSON --ref "${raw}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}". Expected <kind>:<id> (e.g. matter:pm_1, file:notes.md, coordination:c_1).`,
      });
    }
    const kind = raw.slice(0, colonIdx).trim();
    const rest = raw.slice(colonIdx + 1).trim();
    if (!rest) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}": missing identifier after "${kind}:"`,
      });
    }
    const parts = rest.split(":");
    const [p0 = "", p1, p2] = parts;
    const lastPart = parts.at(-1) ?? "";
    let refCandidate: unknown;
    switch (kind) {
      case "matter":
        refCandidate = {
          kind: "matter",
          matterId: p0,
          slug: p1 || p0,
          title: parts.slice(2).join(":") || p1 || p0,
        };
        break;
      case "coordination":
        refCandidate = { kind: "coordination", coordinationId: rest };
        break;
      case "diff":
        refCandidate = {
          kind: "diff",
          workspaceId: p0,
          ...(parts.length > 1 ? { path: parts.slice(1).join(":") } : {}),
        };
        break;
      case "file": {
        if (parts.length === 1) {
          refCandidate = { kind: "file", workspaceId: null, path: p0 };
        } else if (parts.length === 2 && p1 !== undefined && /^\d+$/.test(p1)) {
          refCandidate = { kind: "file", workspaceId: null, path: p0, line: Number.parseInt(p1, 10) };
        } else if (parts.length >= 3 && /^\d+$/.test(lastPart)) {
          refCandidate = {
            kind: "file",
            workspaceId: p0 || null,
            path: parts.slice(1, -1).join(":"),
            line: Number.parseInt(lastPart, 10),
          };
        } else {
          refCandidate = { kind: "file", workspaceId: p0 || null, path: parts.slice(1).join(":") };
        }
        break;
      }
      case "agent": {
        if (parts.length >= 3 && p1 !== undefined && p2 !== undefined) {
          refCandidate = {
            kind: "agent",
            hostId: p0,
            agentId: p1,
            workspaceId: p2,
            title: parts.slice(3).join(":") || p1,
          };
        } else {
          refCandidate = {
            kind: "agent",
            hostId: "local",
            agentId: p0,
            workspaceId: env.RAMULUS_WORKSPACE_ID || "unknown",
            title: p1 || p0,
          };
        }
        break;
      }
      case "spec": {
        if (parts.length >= 2 && p1 !== undefined) {
          refCandidate = {
            kind: "spec",
            sourceId: p0,
            relPath: p1,
            ...(p2 ? { changeId: p2 } : {}),
          };
        } else {
          refCandidate = {
            kind: "spec",
            sourceId: env.RAMULUS_SPEC_SOURCE_ID || "spec",
            relPath: p0,
          };
        }
        break;
      }
      case "delegation":
        refCandidate = {
          kind: "delegation",
          delegationId: p0,
          targetPetName: p1 || p0,
          targetHostId: p2 || "local",
        };
        break;
      default:
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_ref",
          message: `Unsupported --ref kind "${kind}". Allowed: matter, agent, file, diff, coordination, spec, delegation.`,
        });
    }

    const validated = PetMessageRef.safeParse(refCandidate);
    if (!validated.success) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid --ref "${raw}": ${validated.error.issues.map((i) => i.message).join("; ")}`,
      });
    }
    out.push(validated.data);
  }
  return out;
}

function readJsonPayloadFlag(parsed: ParsedArgs, required = false): Record<string, unknown> | undefined {
  const dataFile = flagStr(parsed, "data-file");
  if (dataFile) {
    const raw = readPayloadText(dataFile);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: `Invalid JSON in --data-file ${dataFile}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--data-file must contain a JSON object",
      });
    }
    return parsedJson as Record<string, unknown>;
  }

  const fromInput = readJsonInput(parsed);
  if (fromInput !== null) {
    if (typeof fromInput !== "object" || Array.isArray(fromInput)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--input must contain a JSON object",
      });
    }
    return fromInput as Record<string, unknown>;
  }

  const inlineData = flagStr(parsed, "data");
  if (inlineData) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(inlineData);
    } catch (err) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: `Invalid JSON in --data: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: "--data must be a JSON object",
      });
    }
    return parsedJson as Record<string, unknown>;
  }

  if (required) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Provide --data-file <json> (or --input <json> / --data <json>)",
    });
  }
  return undefined;
}

async function resolvePetId(client: HostClient, parsed: ParsedArgs, env: NodeJS.ProcessEnv): Promise<string> {
  const explicit = flagStr(parsed, "pet")?.trim();
  const petClient = requirePetClient(client);
  if (explicit) {
    if (env.RAMULUS_PET_ID && explicit === env.RAMULUS_PET_ID) {
      return explicit;
    }
    const pets = await petClient.list();
    const matched = pets.find((p) => p.petId === explicit || p.slug === explicit);
    if (!matched) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "pet_not_found",
        message: `Pet not found: ${explicit}`,
      });
    }
    return matched.petId;
  }

  if (env.RAMULUS_PET_ID?.trim()) {
    return env.RAMULUS_PET_ID.trim();
  }

  const pets = await petClient.list();
  const scopedAgentId = env.RAMULUS_AGENT_ID?.trim();
  if (scopedAgentId) {
    const byAgentScope = pets.find((p) => p.petId === scopedAgentId || p.slug === scopedAgentId);
    if (byAgentScope) return byAgentScope.petId;
  }

  const primary =
    pets.find((p) => p.isPrimary && p.status !== "archived") ?? pets.find((p) => p.status !== "archived") ?? pets[0];
  if (!primary) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "pet_not_found",
      message: "No Pet exists on this Host. Create one in Ramulus first.",
    });
  }
  return primary.petId;
}

async function resolveMatter(client: HostClient, petId: string, idOrSlug: string): Promise<PetMatter> {
  const matters = await requirePetClient(client).matters(petId);
  const found = matters.find((m) => m.matterId === idOrSlug || m.slug === idOrSlug);
  if (!found) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: `Matter not found: ${idOrSlug}`,
    });
  }
  return found;
}

async function resolveTrigger(
  client: HostClient,
  petId: string,
  idOrSlug: string,
): Promise<{ triggerId: string; slug?: string }> {
  const triggers = await requirePetClient(client).triggers(petId);
  const found = triggers.find((t) => t.triggerId === idOrSlug || t.slug === idOrSlug);
  if (!found) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: `Trigger not found: ${idOrSlug}`,
    });
  }
  return found;
}

async function resolveDelegationTarget(client: HostClient, rawTo: string): Promise<PetRef> {
  const trimmed = rawTo.trim();
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Provide --to <hostId:petId|slug>",
    });
  }
  const petClient = requirePetClient(client);
  let targets: PetDelegationTarget[] = [];
  try {
    targets = await petClient.delegationTargets();
  } catch {
    targets = [];
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const hostPart = trimmed.slice(0, colonIdx).trim();
    const petPart = trimmed.slice(colonIdx + 1).trim();
    const match = targets.find((t) => t.hostId === hostPart && (t.petId === petPart || t.slug === petPart));
    if (match) {
      return { hostId: match.hostId, dataEpoch: match.dataEpoch, petId: match.petId };
    }
    const localPets: PetSummary[] = await petClient.list().catch(() => []);
    const localMatch = localPets.find((p) => p.hostId === hostPart && (p.petId === petPart || p.slug === petPart));
    if (localMatch) {
      return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, petId: localMatch.petId };
    }
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "target_not_found",
      message: `Delegation target not found: ${rawTo}`,
    });
  }

  const exactMatches = targets.filter((t) => t.petId === trimmed || t.slug === trimmed);
  const [singleMatch] = exactMatches;
  if (exactMatches.length === 1 && singleMatch) {
    return { hostId: singleMatch.hostId, dataEpoch: singleMatch.dataEpoch, petId: singleMatch.petId };
  }
  if (exactMatches.length > 1) {
    const localMatch = exactMatches.find((t) => t.local);
    if (localMatch) {
      return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, petId: localMatch.petId };
    }
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "ambiguous_target",
      message: `Multiple Pets match "${trimmed}" across Hosts. Disambiguate with <hostId>:<petId|slug>.`,
    });
  }

  const localPets: PetSummary[] = await petClient.list().catch(() => []);
  const localMatch = localPets.find((p) => p.petId === trimmed || p.slug === trimmed);
  if (localMatch) {
    return { hostId: localMatch.hostId, dataEpoch: localMatch.dataEpoch, petId: localMatch.petId };
  }

  throw new CliError({
    exitCode: EXIT_NOT_FOUND,
    code: "target_not_found",
    message: `Delegation target not found: ${rawTo}`,
  });
}

function normalizeMemoryReadPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_path",
      message: `Invalid memory target "${raw}"`,
    });
  }
  if (trimmed.toUpperCase() === "MEMORY.MD") return "MEMORY.md";
  if (trimmed.startsWith("memory/.archive/")) {
    return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
  }
  const stem = (trimmed.startsWith("memory/") ? trimmed.slice("memory/".length) : trimmed).replace(/\.md$/i, "").trim();
  if (!stem || stem.includes("/")) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_path",
      message: `Invalid memory topic "${raw}"`,
    });
  }
  return `memory/${stem.replace(/\s+/g, "-")}.md`;
}

function splitCsvOrList(parsed: ParsedArgs, ...flagNames: string[]): string[] {
  return flagList(parsed, ...flagNames)
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

const PET_FLAG = {
  name: "pet",
  type: "string" as const,
  description: "Target Pet ID or slug (defaults to Default Pet or scoped turn Pet)",
};

export function registerPetCommands(registry: CommandRegistry): void {
  // ═══════════════════════════════════════════════════════════════════════════
  // Turn & Publish
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "turn context",
    summary: "Read private turn context (turnId, sourceKind, grantCap, outputDirectory, attachments, triggerPayload)",
    usage: "ramulus pet turn context [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const ctx = await requirePetClient(target.client).turnContext(petId);
        return {
          data: ctx,
          renderText: () =>
            `pet=${ctx.petId} turn=${ctx.turnId} role=${ctx.role} priority=${ctx.priority} source=${ctx.sourceKind} grantCap=${ctx.grantCap}\noutputDirectory=${ctx.outputDirectory}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "publish",
    summary: "Publish a Pet message (and optional artifacts, refs, choices) to the Public Message Plane",
    usage:
      "ramulus pet publish --id <opId> --intent <progress|answer|question|alert|digest> [--mood <m>] [--artifact <path> --name <n> --mime <type>]... [--ref <kind:id>]... [--choice <label>]... [--matter <id>] [--urgency normal|urgent] <text>",
    flags: [
      PET_FLAG,
      { name: "id", type: "string", required: true, description: "Idempotent publication operation ID (8..128 chars)" },
      { name: "intent", type: "string", required: true, description: "progress | answer | question | alert | digest" },
      { name: "mood", type: "string", description: "Optional Pet mood tag" },
      { name: "artifact", type: "string[]", description: "Artifact file path relative to <petDir> or outputDirectory" },
      { name: "name", type: "string[]", description: "Display filename paired with --artifact" },
      { name: "mime", type: "string[]", description: "MIME type paired with --artifact" },
      { name: "ref", type: "string[]", description: "Deep-link reference (<kind:id> or JSON PetMessageRef)" },
      { name: "choice", type: "string[]", description: "Interactive choice button label (repeatable, max 8)" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "urgency", type: "string", description: "normal (default) | urgent" },
      { name: "turn", type: "string", description: "Explicit turnId (optional; Host resolves active turn from token)" },
      { name: "text", type: "string", description: "Message text (alternative to positional <text>)" },
      { name: "body", type: "string", description: "Alias for --text" },
      { name: "text-file", type: "string", description: "Read message text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.publish"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id")?.trim();
      const rawIntent = flagStr(parsed, "intent")?.trim();
      const intentParsed = PetMessageIntent.safeParse(rawIntent);
      const text = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!opId || !intentParsed.success || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus pet publish --id <opId> --intent <progress|answer|question|alert|digest> <markdown text>",
        });
      }
      const urgencyRaw = flagStr(parsed, "urgency") ?? "normal";
      if (urgencyRaw !== "normal" && urgencyRaw !== "urgent") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--urgency must be "normal" or "urgent" (got "${urgencyRaw}")`,
        });
      }
      const artifacts = parseArtifactSpecs(parsed, "artifact");
      const refs = parseMessageRefs(parsed, env);
      const choices = flagList(parsed, "choice")
        .map((c) => c.trim())
        .filter(Boolean)
        .map((label) => {
          if (label.startsWith("{")) {
            try {
              const obj = JSON.parse(label) as { id?: string; label?: string };
              if (obj && typeof obj.label === "string") {
                return { ...(obj.id ? { id: obj.id } : {}), label: obj.label };
              }
            } catch {
              // treat as literal label
            }
          }
          return { label };
        });

      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const turnId = flagStr(parsed, "turn")?.trim() || undefined;
        const mood = flagStr(parsed, "mood") ?? null;
        const matterId = flagStr(parsed, "matter") ?? null;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.publish",
            {
              petId,
              ...(turnId !== undefined ? { turnId } : {}),
              opId,
              intent: intentParsed.data,
              text,
              mood,
              ...(artifacts.length > 0 ? { artifacts } : {}),
              ...(refs.length > 0 ? { refs } : {}),
              ...(choices.length > 0 ? { choices } : {}),
              matterId,
              urgency: urgencyRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "pet publish",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => {
            const r = receipt.result ?? {};
            return `Published ${intentParsed.data} (${r.messageId ?? "ok"}, seq=${r.seq ?? "?"}${r.deduplicated === "true" ? ", deduplicated" : ""})`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "publish receipt",
    summary: "Inspect durable publication receipt for an --id <opId> (exit 6 recovery)",
    usage: "ramulus pet publish receipt --id <opId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "id", type: "string", required: true, description: "Publication opId" }],
    requiredCapabilities: ["receipt.read"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id") ?? args[0];
      if (!opId?.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet publish receipt --id <opId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const rec = await requirePetClient(target.client).publishReceipt(petId, opId.trim());
        if (!rec) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Publish receipt not found for opId "${opId.trim()}"`,
          });
        }
        return {
          data: rec,
          renderText: () => `${rec.opId}  message=${rec.messageId}  createdAt=${rec.createdAt}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "turn silence",
    summary: "Explicitly silence a background turn without publishing to the public stream",
    usage: "ramulus pet turn silence --id <opId> --reason <text> [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "id", type: "string", required: true, description: "Idempotent operation ID (8..128 chars)" },
      { name: "reason", type: "string", required: true, description: "Audit reason for silencing the turn" },
      { name: "turn", type: "string", description: "Explicit turnId (optional; Host resolves active turn from token)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.publish"],
    handler: async ({ parsed, args, env }) => {
      const opId = flagStr(parsed, "id")?.trim();
      const reason = flagStr(parsed, "reason")?.trim() || args.join(" ").trim();
      if (!opId || !reason) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet turn silence --id <opId> --reason <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const turnId = flagStr(parsed, "turn")?.trim() || undefined;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.turn.silence",
            { petId, ...(turnId !== undefined ? { turnId } : {}), opId, reason },
            flagStr(parsed, "command-id"),
          ),
          "pet turn silence",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Turn silenced (${receipt.result?.turnId ?? opId}): ${reason}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "chat history",
    summary: "Read public message history for a Pet",
    usage:
      "ramulus pet chat history [--pet <petId|slug>] [--limit <n>] [--before-seq <n>] [--after-seq <n>] [--matter <id>] [--json]",
    flags: [
      PET_FLAG,
      { name: "limit", type: "integer", description: "Max messages to return (default 50)" },
      { name: "before-seq", type: "integer", description: "Load messages strictly older than seq" },
      { name: "after-seq", type: "integer", description: "Load messages strictly newer than seq" },
      { name: "matter", type: "string", description: "Filter by Matter ID" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const limit = flagInt(parsed, "limit");
      const beforeSeq = flagInt(parsed, "before-seq");
      const afterSeq = flagInt(parsed, "after-seq");
      const matterId = flagStr(parsed, "matter");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const page = await requirePetClient(target.client).messages(petId, {
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(matterId ? { matterId } : {}),
        });
        return {
          data: page,
          renderText: () =>
            page.messages
              .map(
                (m) => `#${m.seq} [${m.role}${m.intent ? `/${m.intent}` : ""}${m.mood ? `:${m.mood}` : ""}] ${m.text}`,
              )
              .join("\n") || "No messages.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Workers
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "worker start",
    summary: "Start an asynchronous background Pet Worker in an isolated scratch/<task>/<worker>/ dir",
    usage:
      "ramulus pet worker start --title <t> --brief <b> [--matter <id>] [--executor <id>] [--model <id>] [--effort <lvl>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "title", type: "string", required: true, description: "Short worker task title" },
      { name: "brief", type: "string", required: true, description: "Self-contained worker brief" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "task", type: "string", description: "Optional taskId grouping parallel workers" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "executor", type: "string", description: "Override executor ID" },
      { name: "model", type: "string", description: "Override model ID" },
      { name: "effort", type: "string", description: "Override reasoning effort" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.worker"],
    handler: async ({ parsed, args, env }) => {
      const title = flagStr(parsed, "title")?.trim();
      const brief = flagStr(parsed, "brief")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!title || !brief) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker start --title <t> --brief <b> [--matter <id>]",
        });
      }
      const taskId = flagStr(parsed, "task");
      const executor = flagStr(parsed, "executor");
      const model = flagStr(parsed, "model");
      const effort = flagStr(parsed, "effort");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.worker.start",
            {
              petId,
              title,
              brief,
              ...(taskId ? { taskId } : {}),
              matterId: flagStr(parsed, "matter") ?? null,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              ...(executor ? { executor } : {}),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet worker start",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () =>
            `Started worker ${receipt.result?.workerId ?? "?"} (scratch=${receipt.result?.scratchRelDir ?? ""})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker list",
    summary: "List Pet Worker sessions",
    usage: "ramulus pet worker list [--pet <petId|slug>] [--matter <id>] [--status <status>] [--json]",
    flags: [
      PET_FLAG,
      { name: "matter", type: "string", description: "Filter by Matter ID" },
      { name: "status", type: "string", description: "Filter by worker status" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const matterId = flagStr(parsed, "matter");
      const statusFilter = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const workers = await requirePetClient(target.client).workers(petId, matterId ? { matterId } : undefined);
        const filtered = statusFilter ? workers.filter((w) => w.status === statusFilter) : workers;
        return {
          data: filtered,
          renderText: () =>
            filtered
              .map((w) => `${w.workerId}  [${w.status}]  ${w.executor}  ${w.scratchRelDir}  ${w.title}`)
              .join("\n") || "No workers.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker status",
    summary: "Inspect status and report for one Pet Worker",
    usage: "ramulus pet worker status <workerId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker status <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const workers = await requirePetClient(target.client).workers(petId);
        const worker = workers.find((w) => w.workerId === workerId);
        if (!worker) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Pet worker not found: ${workerId}`,
          });
        }
        return {
          data: worker,
          renderText: () =>
            `${worker.workerId} [${worker.status}] ${worker.title}\nscratch=${worker.scratchRelDir}\nreport=${worker.reportSummary ?? worker.latestProgress ?? "—"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker send",
    summary: "Send a follow-up instruction to an active Pet Worker",
    usage: "ramulus pet worker send <workerId> <text> [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "worker", type: "string", description: "Worker ID" },
      { name: "text-file", type: "string", description: "Read follow-up text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.worker"],
    handler: async ({ parsed, args, env }) => {
      const hasPositionalId = Boolean(args[0]) && !flagStr(parsed, "worker", "id");
      const workerId = flagStr(parsed, "worker", "id") ?? args[0];
      const textFallback = (hasPositionalId ? args.slice(1) : args).join(" ").trim() || undefined;
      const text = readTextOption(parsed, textFallback);
      if (!workerId || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker send <workerId> <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.worker.send", { petId, workerId, text }, flagStr(parsed, "command-id")),
          "pet worker send",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker stop",
    summary: "Stop a running or queued Pet Worker",
    usage: "ramulus pet worker stop <workerId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    mutating: true,
    requiredCapabilities: ["pet.worker"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker stop <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.worker.stop", { petId, workerId }, flagStr(parsed, "command-id")),
          "pet worker stop",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker archive",
    summary: "Archive a stopped or idle Pet Worker",
    usage: "ramulus pet worker archive <workerId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "worker", type: "string", description: "Worker ID" }],
    mutating: true,
    requiredCapabilities: ["pet.worker"],
    handler: async ({ parsed, args, env }) => {
      const workerId = args[0] ?? flagStr(parsed, "worker", "id");
      if (!workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker archive <workerId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.worker.archive", { petId, workerId }, flagStr(parsed, "command-id")),
          "pet worker archive",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "worker report",
    summary: "Submit a private Worker report back to the Pet Main Session",
    usage:
      "ramulus pet worker report --status <done|partial|failed> --summary <s> [--artifact <path>]... [--worker <id>] [--id <opId>] [--json]",
    flags: [
      PET_FLAG,
      { name: "status", type: "string", required: true, description: "done | partial | failed" },
      { name: "summary", type: "string", required: true, description: "Concise report summary and paths" },
      { name: "artifact", type: "string[]", description: "Produced file path relative to <petDir> (repeatable)" },
      { name: "worker", type: "string", description: "Worker ID (defaults to RAMULUS_PET_WORKER_ID)" },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.worker"],
    handler: async ({ parsed, args, env }) => {
      const status = flagStr(parsed, "status")?.trim();
      const summary = flagStr(parsed, "summary")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      const workerId = flagStr(parsed, "worker") ?? env.RAMULUS_PET_WORKER_ID;
      if (!status || !["done", "partial", "failed"].includes(status) || !summary || !workerId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet worker report --status <done|partial|failed> --summary <s> [--artifact <path>]",
        });
      }
      const artifacts = flagList(parsed, "artifact")
        .map((a) => a.trim())
        .filter(Boolean);
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.worker.report",
            {
              petId,
              workerId,
              ...(opId ? { opId } : {}),
              status: status as CommandOf<"pet.worker.report">["status"],
              summary,
              ...(artifacts.length > 0 ? { artifacts } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet worker report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Delegation
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "delegate targets",
    summary: "List local and authorized Peer-Host Pet delegation targets",
    usage: "ramulus pet delegate targets [--json]",
    requiredCapabilities: ["pet.delegate"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const targets = await requirePetClient(target.client).delegationTargets();
        return {
          data: targets,
          renderText: () =>
            targets
              .map(
                (t) =>
                  `${t.hostId}:${t.petId}  (${t.slug})  [${t.status}]  ${t.local ? "local" : (t.transportModes?.join(",") ?? t.transportMode)}  ${t.eligible ? "eligible" : `ineligible: ${t.ineligibleReason ?? "no"}`}  ${t.name}`,
              )
              .join("\n") || "No delegation targets.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate start",
    summary: "Delegate a bounded task to another same-Host or Peer-Host Pet",
    usage:
      "ramulus pet delegate start --to <hostId:petId|slug> --title <t> --brief <b> [--attachment <path> --name <n> --mime <type>]... [--matter <id>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "to", type: "string", required: true, description: "Target Pet (<hostId:petId|slug> or <petId|slug>)" },
      { name: "title", type: "string", required: true, description: "Short delegation title" },
      { name: "brief", type: "string", required: true, description: "Self-contained delegation brief" },
      { name: "matter", type: "string", description: "Associated Matter ID" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "attachment", type: "string[]", description: "Attachment file path (repeatable)" },
      { name: "name", type: "string[]", description: "Display name paired with --attachment" },
      { name: "mime", type: "string[]", description: "MIME type paired with --attachment" },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.delegate"],
    handler: async ({ parsed, args, env }) => {
      const toRaw = flagStr(parsed, "to")?.trim();
      const title = flagStr(parsed, "title")?.trim();
      const brief = flagStr(parsed, "brief")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!toRaw || !title || !brief) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet delegate start --to <hostId:petId|slug> --title <t> --brief <b>",
        });
      }
      const attachments = parseArtifactSpecs(parsed, "attachment");
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const fromPetId = await resolvePetId(target.client, parsed, env);
        const toPet = await resolveDelegationTarget(target.client, toRaw);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.delegate.start",
            {
              fromPetId,
              toPet,
              ...(opId ? { opId } : {}),
              title,
              brief,
              matterId: flagStr(parsed, "matter") ?? null,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              ...(attachments.length > 0 ? { attachments } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet delegate start",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate status",
    summary: "Show current status of a Pet delegation",
    usage: "ramulus pet delegate status <delegationId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet delegate status <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const list = await requirePetClient(target.client).delegations(petId);
        const del = list.find((d) => d.delegationId === delegationId);
        if (!del) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Delegation not found: ${delegationId}`,
          });
        }
        return {
          data: del,
          renderText: () =>
            `${del.delegationId}  [${del.status}]  mode=${del.transportMode}  v${del.version}  ${del.fromPet.petId} -> ${del.toPet.hostId}:${del.toPet.petId}  ${del.title}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate result",
    summary: "Fetch summary and result artifacts of a Pet delegation",
    usage: "ramulus pet delegate result <delegationId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet delegate result <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const list = await requirePetClient(target.client).delegations(petId);
        const del = list.find((d) => d.delegationId === delegationId);
        if (!del) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Delegation not found: ${delegationId}`,
          });
        }
        const result = {
          delegationId: del.delegationId,
          status: del.status,
          resultSummary: del.resultSummary,
          needsInputPrompt: del.needsInputPrompt,
          resultArtifacts: del.resultArtifacts,
          fromPet: del.fromPet,
          toPet: del.toPet,
          updatedAt: del.updatedAt,
          endedAt: del.endedAt,
        };
        return {
          data: result,
          renderText: () =>
            `[${del.status}] ${del.resultSummary ?? del.needsInputPrompt ?? "Pending"}${del.resultArtifacts.length ? `\nArtifacts: ${del.resultArtifacts.map((a) => a.name).join(", ")}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate reply",
    summary: "Reply to a `needs_input` Pet delegation",
    usage: "ramulus pet delegate reply <delegationId> <text> [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "delegation", type: "string", description: "Delegation ID" },
      { name: "text-file", type: "string", description: "Read reply text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.delegate"],
    handler: async ({ parsed, args, env }) => {
      const hasPositionalId = Boolean(args[0]) && !flagStr(parsed, "delegation", "id");
      const delegationId = flagStr(parsed, "delegation", "id") ?? args[0];
      const textFallback = (hasPositionalId ? args.slice(1) : args).join(" ").trim() || undefined;
      const text = readTextOption(parsed, textFallback);
      if (!delegationId || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet delegate reply <delegationId> <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.delegate.reply",
            { petId, delegationId, text },
            flagStr(parsed, "command-id"),
          ),
          "pet delegate reply",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate cancel",
    summary: "Cancel a pending or active Pet delegation",
    usage: "ramulus pet delegate cancel <delegationId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "delegation", type: "string", description: "Delegation ID" }],
    mutating: true,
    requiredCapabilities: ["pet.delegate"],
    handler: async ({ parsed, args, env }) => {
      const delegationId = args[0] ?? flagStr(parsed, "delegation", "id");
      if (!delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet delegate cancel <delegationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.delegate.cancel", { petId, delegationId }, flagStr(parsed, "command-id")),
          "pet delegate cancel",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "delegate report",
    summary: "Submit a structured result or `needs_input` prompt from a delegated Pet session",
    usage:
      "ramulus pet delegate report --status <completed|failed|needs_input> --summary <s> [--needs-input <prompt>] [--artifact <path> --name <n> --mime <type>]... [--delegation <id>] [--json]",
    flags: [
      PET_FLAG,
      { name: "status", type: "string", required: true, description: "completed | failed | needs_input" },
      { name: "summary", type: "string", required: true, description: "Self-contained result summary" },
      { name: "needs-input", type: "string", description: "Clarifying question when --status needs_input" },
      { name: "artifact", type: "string[]", description: "Result artifact file path (repeatable)" },
      { name: "name", type: "string[]", description: "Display name paired with --artifact" },
      { name: "mime", type: "string[]", description: "MIME type paired with --artifact" },
      { name: "delegation", type: "string", description: "Delegation ID (defaults to RAMULUS_PET_DELEGATION_ID)" },
      { name: "id", type: "string", description: "Optional idempotent opId" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.delegate"],
    handler: async ({ parsed, args, env }) => {
      const status = flagStr(parsed, "status")?.trim();
      const summary = flagStr(parsed, "summary")?.trim() || readTextOption(parsed, args.join(" ").trim() || undefined);
      const delegationId = flagStr(parsed, "delegation") ?? env.RAMULUS_PET_DELEGATION_ID;
      const needsInputPrompt = flagStr(parsed, "needs-input")?.trim() ?? null;
      if (!status || !["completed", "failed", "needs_input"].includes(status) || !summary || !delegationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus pet delegate report --status <completed|failed|needs_input> --summary <s> [--needs-input <prompt>]",
        });
      }
      if (status === "needs_input" && !needsInputPrompt) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "--status needs_input requires --needs-input <prompt>",
        });
      }
      const artifacts = parseArtifactSpecs(parsed, "artifact");
      const opId = flagStr(parsed, "id")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.delegate.report",
            {
              petId,
              delegationId,
              ...(opId ? { opId } : {}),
              status: status as CommandOf<"pet.delegate.report">["status"],
              summary,
              needsInputPrompt,
              ...(artifacts.length > 0 ? { artifacts } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet delegate report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Matters
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "matter list",
    summary: "List Pet Matters",
    usage: "ramulus pet matter list [--pet <petId|slug>] [--status active|blocked|resolved|archived] [--json]",
    flags: [PET_FLAG, { name: "status", type: "string", description: "Filter by status" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const statusFilter = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const matters = await requirePetClient(target.client).matters(petId);
        const filtered = statusFilter ? matters.filter((m) => m.status === statusFilter) : matters;
        return {
          data: filtered,
          renderText: () =>
            filtered.map((m) => `${m.matterId}  [${m.status}]  ${m.slug}  ${m.title}`).join("\n") || "No matters.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "matter create",
    summary: "Create a persistent Matter (backed by matters/<slug>/MATTER.md)",
    usage:
      "ramulus pet matter create --title <t> [--slug <s>] [--notes <md>] [--coordination <id>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "title", type: "string", required: true, description: "Matter title" },
      { name: "slug", type: "string", description: "Optional URL-safe slug" },
      { name: "notes", type: "string", description: "Initial Markdown notes" },
      { name: "coordination", type: "string", description: "Optional orchestration coordinationId" },
      { name: "text-file", type: "string", description: "Read notes from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const title = flagStr(parsed, "title")?.trim() ?? args.join(" ").trim();
      if (!title) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet matter create --title <t>",
        });
      }
      const notes = flagStr(parsed, "notes") ?? readTextOption(parsed);
      const slug = flagStr(parsed, "slug");
      const coordinationId = flagStr(parsed, "coordination");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.matter.create",
            {
              petId,
              title,
              ...(slug ? { slug } : {}),
              ...(coordinationId ? { coordinationId } : {}),
              ...(notes !== undefined ? { notes } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet matter create",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "matter show",
    summary: "Show a Pet Matter and its MATTER.md notes",
    usage: "ramulus pet matter show <id|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "matter", type: "string", description: "Matter ID or slug" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet matter show <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, petId, idOrSlug);
        let markdown: string | null = null;
        try {
          const fileRes = await requirePetClient(target.client).files(petId, matter.fileRelPath);
          if (fileRes.kind === "file") markdown = fileRes.file.text;
        } catch {
          // notes file optional if unavailable
        }
        return {
          data: { ...matter, markdown },
          renderText: () =>
            `${matter.matterId} (${matter.slug}) [${matter.status}] ${matter.title}\nfile=${matter.fileRelPath}${markdown ? `\n\n${markdown}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "matter update",
    summary: "Update a Pet Matter title, status, or notes",
    usage:
      "ramulus pet matter update <id|slug> [--title <t>] [--status active|blocked|resolved|archived] [--notes <md>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "matter", type: "string", description: "Matter ID or slug" },
      { name: "title", type: "string", description: "New title" },
      { name: "status", type: "string", description: "active | blocked | resolved | archived" },
      { name: "notes", type: "string", description: "Replacement Markdown notes" },
      { name: "text-file", type: "string", description: "Read notes from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet matter update <id|slug> [--title <t>] [--status <s>] [--notes <md>]",
        });
      }
      const title = flagStr(parsed, "title");
      const status = flagStr(parsed, "status");
      if (status && !["active", "blocked", "resolved", "archived"].includes(status)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--status must be active, blocked, resolved, or archived (got "${status}")`,
        });
      }
      const notes = flagStr(parsed, "notes") ?? readTextOption(parsed);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.matter.update",
            {
              petId,
              matterId: matter.matterId,
              ...(title !== undefined ? { title } : {}),
              ...(status ? { status: status as PetMatter["status"] } : {}),
              ...(notes !== undefined ? { notes } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet matter update",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "matter resolve",
    summary: "Resolve a Pet Matter with an optional summary",
    usage: "ramulus pet matter resolve <id|slug> [--summary <text>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "matter", type: "string", description: "Matter ID or slug" },
      { name: "summary", type: "string", description: "Resolution summary appended to MATTER.md" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet matter resolve <id|slug> [--summary <text>]",
        });
      }
      const summary = flagStr(parsed, "summary") ?? (args.slice(1).join(" ").trim() || undefined);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.matter.resolve",
            { petId, matterId: matter.matterId, ...(summary ? { summary } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "pet matter resolve",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "matter archive",
    summary: "Archive a Pet Matter",
    usage: "ramulus pet matter archive <id|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "matter", type: "string", description: "Matter ID or slug" }],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "matter", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet matter archive <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const matter = await resolveMatter(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.matter.archive",
            { petId, matterId: matter.matterId },
            flagStr(parsed, "command-id"),
          ),
          "pet matter archive",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Three-Tier Memory
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "memory list",
    summary: "List parsed three-tier Pet memory entries",
    usage: "ramulus pet memory list [--tier hot|warm|archive] [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "tier", type: "string", description: "Filter by tier: hot | warm | archive" }],
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, env }) => {
      const tier = flagStr(parsed, "tier");
      if (tier && !["hot", "warm", "archive"].includes(tier)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--tier must be hot, warm, or archive (got "${tier}")`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const entries = await requirePetClient(target.client).memory(
          petId,
          tier ? { tier: tier as PetMemoryTier } : undefined,
        );
        return {
          data: entries,
          renderText: () =>
            entries
              .map((e) => `${e.id}  [${e.tier}/${e.importance}${e.pinned ? "/pin" : ""}]  (${e.topic})  ${e.text}`)
              .join("\n") || "No memory entries.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory search",
    summary: "Search Pet memories across hot, warm, and archive tiers",
    usage: "ramulus pet memory search <query> [--tier hot|warm|archive] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "q", type: "string", description: "Search query (alias --query)" },
      { name: "tier", type: "string", description: "Filter by tier: hot | warm | archive" },
    ],
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const q = flagStr(parsed, "q", "query")?.trim() || args.join(" ").trim();
      if (!q) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet memory search <query>",
        });
      }
      const tier = flagStr(parsed, "tier");
      if (tier && !["hot", "warm", "archive"].includes(tier)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--tier must be hot, warm, or archive (got "${tier}")`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const entries = await requirePetClient(target.client).memory(petId, {
          q,
          ...(tier ? { tier: tier as PetMemoryTier } : {}),
        });
        return {
          data: entries,
          renderText: () =>
            entries.map((e) => `${e.id}  [${e.tier}/${e.topic}]  ${e.text}`).join("\n") || "No matching memories.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory read",
    summary: "Read MEMORY.md or a topic Markdown file (memory/<topic>.md)",
    usage: "ramulus pet memory read <topic|MEMORY.md> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "topic", type: "string", description: "Topic name or MEMORY.md" }],
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const rawTarget = args[0] ?? flagStr(parsed, "topic", "path");
      if (!rawTarget) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet memory read <topic|MEMORY.md>",
        });
      }
      const relPath = normalizeMemoryReadPath(rawTarget);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const res = await requirePetClient(target.client).files(petId, relPath);
        if (res.kind !== "file") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_path",
            message: `${relPath} is a directory, not a memory file`,
          });
        }
        return {
          data: res.file,
          renderText: () => res.file.text ?? "",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory upsert",
    summary: "Insert or supersede a Pet memory entry (enforces secret scanner & L1 4 KiB cap)",
    usage:
      "ramulus pet memory upsert --topic <t> --text <...> [--tier hot|warm] [--imp critical|high|normal|ephemeral] [--expires YYYY-MM-DD] [--supersedes <memId>] [--pin] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "topic", type: "string", required: true, description: "Memory topic slug" },
      { name: "text", type: "string", required: true, description: "Concise memory fact" },
      { name: "tier", type: "string", description: "hot (MEMORY.md) | warm (default, memory/<topic>.md)" },
      { name: "imp", type: "string", description: "critical | high | normal (default) | ephemeral" },
      { name: "conf", type: "string", description: "user_confirmed | observed (default) | inferred" },
      { name: "expires", type: "string", description: "Optional expiration date YYYY-MM-DD" },
      { name: "supersedes", type: "string", description: "Explicit memory ID to supersede in place" },
      { name: "pin", type: "boolean", description: "Pin this memory entry against compaction sweep" },
      { name: "text-file", type: "string", description: "Read memory text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const topic = flagStr(parsed, "topic")?.trim();
      const text = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!topic || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet memory upsert --topic <t> --text <...>",
        });
      }
      const tierRaw = flagStr(parsed, "tier") ?? "warm";
      if (!["hot", "warm", "archive"].includes(tierRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--tier must be hot or warm (got "${tierRaw}")`,
        });
      }
      const impRaw = flagStr(parsed, "imp", "importance") ?? "normal";
      if (!["critical", "high", "normal", "ephemeral"].includes(impRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--imp must be critical, high, normal, or ephemeral (got "${impRaw}")`,
        });
      }
      const confRaw = flagStr(parsed, "conf", "confidence") ?? "observed";
      if (!["user_confirmed", "observed", "inferred"].includes(confRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--conf must be user_confirmed, observed, or inferred (got "${confRaw}")`,
        });
      }
      const expiresDate = flagStr(parsed, "expires") ?? null;
      if (expiresDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiresDate)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--expires must be YYYY-MM-DD (got "${expiresDate}")`,
        });
      }
      const supersedes = flagStr(parsed, "supersedes") ?? null;
      const pinned = flagBool(parsed, "pin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.memory.upsert",
            {
              petId,
              topic,
              text,
              tier: tierRaw as PetMemoryTier,
              importance: impRaw as PetMemoryImportance,
              confidence: confRaw as PetMemoryConfidence,
              expiresDate,
              supersedes,
              ...(pinned ? { pinned: true } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "pet memory upsert",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory pin",
    summary: "Pin (or --unpin) a Pet memory entry",
    usage: "ramulus pet memory pin <memId> [--unpin] [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "unpin", type: "boolean", description: "Unpin the memory entry" }],
    mutating: true,
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const memoryId = args[0] ?? flagStr(parsed, "id");
      if (!memoryId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet memory pin <memId> [--unpin]",
        });
      }
      const pinned = !flagBool(parsed, "unpin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.memory.pin", { petId, memoryId, pinned }, flagStr(parsed, "command-id")),
          "pet memory pin",
        );
        return { data: receipt.result ?? { memoryId, pinned }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory forget",
    summary: "Remove a Pet memory entry by ID",
    usage: "ramulus pet memory forget <memId> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    mutating: true,
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const memoryId = args[0] ?? flagStr(parsed, "id");
      if (!memoryId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet memory forget <memId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.memory.forget", { petId, memoryId }, flagStr(parsed, "command-id")),
          "pet memory forget",
        );
        return { data: receipt.result ?? { memoryId, forgotten: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "memory compact",
    summary: "Run, preview (--dry-run), apply (--apply), or rollback (--rollback <id>) memory compaction",
    usage:
      "ramulus pet memory compact [--dry-run | --apply [--proposal <id>] | --rollback <proposalId>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "dry-run", type: "boolean", description: "Run zero-LLM preview without mutating memory files" },
      { name: "apply", type: "boolean", description: "Apply an existing proposal (or run and apply)" },
      { name: "proposal", type: "string", description: "Existing compaction proposalId for --apply" },
      { name: "rollback", type: "string", description: "Roll back a previously applied compaction proposalId" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.memory"],
    handler: async ({ parsed, args, env }) => {
      const rollbackId = flagStr(parsed, "rollback")?.trim();
      const applyFlag = flagBool(parsed, "apply");
      const dryRun = flagBool(parsed, "dry-run");
      if (rollbackId && (applyFlag || dryRun)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: "Cannot combine --rollback with --apply or --dry-run",
        });
      }
      if (applyFlag && dryRun) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: "Cannot combine --apply and --dry-run",
        });
      }

      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        if (rollbackId) {
          const receipt = assertReceiptAccepted(
            await target.client.command(
              "pet.memory.compact.rollback",
              { petId, proposalId: rollbackId },
              flagStr(parsed, "command-id"),
            ),
            "pet memory compact",
          );
          return { data: receipt.result, receipt };
        }

        if (applyFlag) {
          let proposalId = flagStr(parsed, "proposal", "id")?.trim() ?? args[0];
          if (!proposalId) {
            const runReceipt = assertReceiptAccepted(
              await target.client.command("pet.memory.compact.run", { petId, dryRun: false }),
              "pet memory compact",
            );
            proposalId = runReceipt.result?.proposalId;
            if (!proposalId) {
              throw new CliError({
                exitCode: EXIT_NOT_FOUND,
                code: "proposal_missing",
                message: "Compaction run did not return a proposalId",
              });
            }
          }
          const receipt = assertReceiptAccepted(
            await target.client.command(
              "pet.memory.compact.apply",
              { petId, proposalId },
              flagStr(parsed, "command-id"),
            ),
            "pet memory compact",
          );
          return { data: receipt.result, receipt };
        }

        const receipt = assertReceiptAccepted(
          await target.client.command("pet.memory.compact.run", { petId, dryRun }, flagStr(parsed, "command-id")),
          "pet memory compact",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Watches & Triggers
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "watch list",
    summary: "List event and filesystem Watch triggers for a Pet",
    usage: "ramulus pet watch list [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const triggers = await requirePetClient(target.client).triggers(petId);
        const watches = triggers.filter((t) => t.source.type === "ramulus_event" || t.source.type === "filesystem");
        return {
          data: watches,
          renderText: () =>
            watches
              .map(
                (w) =>
                  `${w.triggerId}  ${w.enabled ? "ON " : "OFF"}  [${w.source.type}/${w.health}]  ${w.slug}  ${w.title}`,
              )
              .join("\n") || "No watches.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "watch add",
    summary: "Create or update a Ramulus Event or Filesystem Watch trigger",
    usage:
      "ramulus pet watch add --type <ramulus_event|filesystem> --title <t> [--event-types a,b | --base-path <dir> --globs '*.md'] [--brief <text>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "type", type: "string", required: true, description: "ramulus_event | filesystem" },
      { name: "title", type: "string", required: true, description: "Watch rule title" },
      { name: "slug", type: "string", description: "Optional trigger slug" },
      {
        name: "event-types",
        type: "string[]",
        description: "Comma-separated or repeatable event types (ramulus_event)",
      },
      { name: "project", type: "string[]", description: "Filter by Project ID (repeatable)" },
      { name: "workspace", type: "string[]", description: "Filter/scope by Workspace ID (repeatable)" },
      { name: "tag", type: "string[]", description: "Filter by event tag (repeatable)" },
      { name: "base-path", type: "string", description: "Directory to watch (filesystem)" },
      { name: "globs", type: "string[]", description: "Glob patterns to watch (filesystem, comma or repeatable)" },
      { name: "filter", type: "string", description: "JSON filter predicate object" },
      { name: "fields", type: "string[]", description: "Whitelisted payload fields (comma or repeatable)" },
      { name: "brief", type: "string", description: "Instruction brief passed to Pet turn" },
      { name: "grant-cap", type: "string", description: "readonly_triage (default) | standard" },
      { name: "debounce", type: "integer", description: "Debounce window in ms" },
      { name: "coalesce", type: "integer", description: "Coalesce window in seconds" },
      { name: "cooldown", type: "integer", description: "Cooldown window in seconds" },
      { name: "overlap", type: "string", description: "queue | merge (default) | skip" },
      { name: "quiet-hours", type: "string", description: "defer_digest (default) | silence | urgent_breakthrough" },
      { name: "disabled", type: "boolean", description: "Create disabled" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, env }) => {
      const type = flagStr(parsed, "type")?.trim();
      const title = flagStr(parsed, "title")?.trim();
      if (!type || !["ramulus_event", "filesystem"].includes(type) || !title) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet watch add --type <ramulus_event|filesystem> --title <t> ...",
        });
      }

      const workspaceIds = splitCsvOrList(parsed, "workspace");
      const projectIds = splitCsvOrList(parsed, "project");
      const tags = splitCsvOrList(parsed, "tag");

      let source: PetTriggerSource;
      if (type === "ramulus_event") {
        const eventTypes = splitCsvOrList(parsed, "event-types", "event-type");
        if (eventTypes.length === 0) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_argument",
            message: "--type ramulus_event requires --event-types <e1,e2>",
          });
        }
        source = {
          type: "ramulus_event",
          eventTypes,
          ...(projectIds.length > 0 ? { projectIds } : {}),
          ...(workspaceIds.length > 0 ? { workspaceIds } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        };
      } else {
        const basePath = flagStr(parsed, "base-path")?.trim() ?? ".";
        const globs = splitCsvOrList(parsed, "globs", "glob");
        if (globs.length === 0) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_argument",
            message: "--type filesystem requires --globs <pattern>",
          });
        }
        source = {
          type: "filesystem",
          workspaceId: workspaceIds[0] ?? null,
          basePath,
          globs,
        };
      }

      const filterRaw = flagStr(parsed, "filter");
      let filter: Record<string, unknown> | undefined;
      if (filterRaw) {
        try {
          const parsedFilter = JSON.parse(filterRaw);
          if (!parsedFilter || typeof parsedFilter !== "object" || Array.isArray(parsedFilter)) {
            throw new Error("must be a JSON object");
          }
          filter = parsedFilter as Record<string, unknown>;
        } catch (err) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_argument",
            message: `Invalid --filter JSON: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      const fields = splitCsvOrList(parsed, "fields", "field");
      const grantCapRaw = flagStr(parsed, "grant-cap") ?? "readonly_triage";
      if (grantCapRaw !== "readonly_triage" && grantCapRaw !== "standard") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--grant-cap must be readonly_triage or standard`,
        });
      }
      const overlapRaw = flagStr(parsed, "overlap") ?? "merge";
      if (!["queue", "merge", "skip"].includes(overlapRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--overlap must be queue, merge, or skip`,
        });
      }
      const qhRaw = flagStr(parsed, "quiet-hours") ?? "defer_digest";
      if (!["defer_digest", "silence", "urgent_breakthrough"].includes(qhRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--quiet-hours must be defer_digest, silence, or urgent_breakthrough`,
        });
      }

      const slug = flagStr(parsed, "slug");
      const debounceMs = flagInt(parsed, "debounce") ?? 1000;
      const coalesceWindowSec = flagInt(parsed, "coalesce") ?? 0;
      const cooldownSec = flagInt(parsed, "cooldown") ?? 0;
      const instructionBrief = flagStr(parsed, "instruction-brief", "brief") ?? "";

      const trigger: PetTriggerRuleInput = {
        ...(slug ? { slug } : {}),
        title,
        enabled: !flagBool(parsed, "disabled"),
        source,
        ...(filter ? { filter } : {}),
        fields,
        debounceMs,
        coalesceWindowSec,
        cooldownSec,
        overlap: overlapRaw as PetTriggerRuleInput["overlap"],
        quietHoursPolicy: qhRaw as PetTriggerRuleInput["quietHoursPolicy"],
        untrustedSource: type === "filesystem",
        grantCap: grantCapRaw,
        notificationMode: "inherit",
        instructionBrief,
      };

      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.trigger.upsert", { petId, trigger }, flagStr(parsed, "command-id")),
          "pet watch add",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "watch remove",
    summary: "Remove a Watch or Trigger rule",
    usage: "ramulus pet watch remove <triggerId|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet watch remove <triggerId|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.trigger.remove",
            { petId, triggerId: trig.triggerId },
            flagStr(parsed, "command-id"),
          ),
          "pet watch remove",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, removed: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger list",
    summary: "List all declarative triggers for a Pet",
    usage: "ramulus pet trigger list [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const triggers = await requirePetClient(target.client).triggers(petId);
        return {
          data: triggers,
          renderText: () =>
            triggers
              .map(
                (t) =>
                  `${t.triggerId}  ${t.enabled ? "ON " : "OFF"}  [${t.source.type}/${t.health}]  ${t.slug}  ${t.title}`,
              )
              .join("\n") || "No triggers.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger show",
    summary: "Inspect a declarative trigger rule",
    usage: "ramulus pet trigger show <id|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet trigger show <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        return { data: trig };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger preview",
    summary: "Dry-run filter predicate and whitelist field extraction against a sample payload",
    usage: "ramulus pet trigger preview <id|slug> --data-file <json> [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "trigger", type: "string", description: "Trigger ID or slug" },
      { name: "data-file", type: "string", required: true, description: "JSON payload file (or - for stdin)" },
    ],
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet trigger preview <id|slug> --data-file <json>",
        });
      }
      const payload = readJsonPayloadFlag(parsed, true) ?? {};
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        const res = await requirePetClient(target.client).triggerPreview(petId, trig.triggerId, payload);
        return {
          data: res,
          renderText: () =>
            `trigger=${res.triggerId} matched=${res.matched} wouldOutcome=${res.wouldOutcome} grantCap=${res.grantCap}${res.reason ? ` reason=${res.reason}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger test",
    summary: "Execute a trigger through the 5-stage pipeline (recording TriggerRun & enqueuing turn if accepted)",
    usage: "ramulus pet trigger test <id|slug> [--data-file <json>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "trigger", type: "string", description: "Trigger ID or slug" },
      { name: "data-file", type: "string", description: "Optional JSON payload file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet trigger test <id|slug> [--data-file <json>]",
        });
      }
      const payload = readJsonPayloadFlag(parsed, false);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.trigger.test",
            { petId, triggerId: trig.triggerId, ...(payload ? { payload } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "pet trigger test",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger enable",
    summary: "Enable a declarative trigger rule",
    usage: "ramulus pet trigger enable <id|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet trigger enable <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.trigger.enable",
            { petId, triggerId: trig.triggerId, enabled: true },
            flagStr(parsed, "command-id"),
          ),
          "pet trigger enable",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, enabled: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger disable",
    summary: "Disable a declarative trigger rule",
    usage: "ramulus pet trigger disable <id|slug> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "trigger", type: "string", description: "Trigger ID or slug" }],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      if (!idOrSlug) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet trigger disable <id|slug>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, idOrSlug);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.trigger.enable",
            { petId, triggerId: trig.triggerId, enabled: false },
            flagStr(parsed, "command-id"),
          ),
          "pet trigger disable",
        );
        return { data: receipt.result ?? { triggerId: trig.triggerId, enabled: false }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "trigger history",
    summary: "Inspect TriggerRun audit history for a Pet or specific trigger",
    usage: "ramulus pet trigger history [<id|slug>] [--limit <n>] [--pet <petId|slug>] [--json]",
    flags: [
      PET_FLAG,
      { name: "trigger", type: "string", description: "Optional trigger ID or slug" },
      { name: "limit", type: "integer", description: "Max runs to return" },
    ],
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const idOrSlug = args[0] ?? flagStr(parsed, "trigger", "id");
      const limit = flagInt(parsed, "limit");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const triggerId = idOrSlug ? (await resolveTrigger(target.client, petId, idOrSlug)).triggerId : undefined;
        const runs = await requirePetClient(target.client).triggerRuns(petId, {
          ...(triggerId ? { triggerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          data: runs,
          renderText: () =>
            runs
              .map(
                (r) => `${r.runId}  [${r.outcome}]  trigger=${r.triggerId}  turn=${r.turnId ?? "—"}  ${r.reason ?? ""}`,
              )
              .join("\n") || "No trigger runs.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Introspection & Ingress
  // ═══════════════════════════════════════════════════════════════════════════

  registry.register({
    family: "pet",
    subcommand: "list",
    summary: "List all Pets on the target Host",
    usage: "ramulus pet list [--json]",
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const pets = await requirePetClient(target.client).list();
        return {
          data: pets,
          renderText: () =>
            pets
              .map(
                (p) =>
                  `${p.petId}  ${p.isPrimary ? "*" : " "}  [${p.status}/${p.nativeSessionState}]  ${p.slug}  ${p.name}  ${p.workspacePath}`,
              )
              .join("\n") || "No Pets.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "status",
    summary: "Show detailed status, configuration, and directory binding for a Pet",
    usage: "ramulus pet status [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const pet = await requirePetClient(target.client).get(petId);
        return {
          data: pet,
          renderText: () =>
            `${pet.persona.name} (${pet.slug}, ${pet.petId})${pet.isPrimary ? " [DEFAULT]" : ""}\nstatus=${pet.status} native=${pet.nativeSessionState} dir=${pet.workspacePath}${pet.isCustomDirectory ? " (custom)" : ""}\nrevision=${pet.workspaceRevision ?? "—"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "capabilities",
    summary: "Show instruction byte budget, 5-level discovered Skills, and effective workspace grants",
    usage: "ramulus pet capabilities [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const caps = await requirePetClient(target.client).capabilities(petId);
        return {
          data: caps,
          renderText: () => {
            const b = caps.instructionBudget;
            const lines = [
              `Pet:      ${caps.petId}  revision=${caps.workspaceRevision ?? "—"}`,
              `Budget:   ${b.usedBytes}/${b.limitBytes} bytes (${Math.round(b.ratio * 100)}%, ${b.status})`,
              `Mode:     ${caps.effectiveGrants.permissionMode} · default=${caps.effectiveGrants.defaultWorkspacePolicy} · workspaceGrants=${caps.effectiveGrants.workspaceGrants.length}`,
              `Skills (${caps.discoveredSkills.length}):`,
              ...caps.discoveredSkills.map(
                (s) =>
                  `  - ${s.name} [${s.source}/${s.level}]${s.nativePath ? ` (${s.nativePath})` : ""}${s.conflictReason ? ` — ${s.conflictReason}` : ""}`,
              ),
            ];
            return lines.join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "send",
    summary: "Send a user message to a Pet (queues or steers Main Session)",
    usage: "ramulus pet send [--pet <petId|slug>] [--mode queue|steer] [--matter <id>] [--ref <kind:id>]... <text>",
    flags: [
      PET_FLAG,
      { name: "mode", type: "string", description: "queue (default) | steer" },
      { name: "matter", type: "string", description: "Optional Matter ID" },
      { name: "ref", type: "string[]", description: "Optional deep-link reference (<kind:id>)" },
      { name: "text-file", type: "string", description: "Read message text from file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const text = readTextOption(parsed, flagStr(parsed, "body") ?? (args.join(" ").trim() || undefined));
      if (!text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet send [--pet <id>] <text>",
        });
      }
      const modeRaw = flagStr(parsed, "mode") ?? "queue";
      if (modeRaw !== "queue" && modeRaw !== "steer") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--mode must be queue or steer (got "${modeRaw}")`,
        });
      }
      const refs = parseMessageRefs(parsed, env);
      const matterId = flagStr(parsed, "matter") ?? null;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.send",
            {
              petId,
              text,
              ...(refs.length > 0 ? { refs } : {}),
              matterId,
              mode: modeRaw,
            },
            flagStr(parsed, "command-id"),
          ),
          "pet send",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () =>
            `Sent to ${petId} (message=${receipt.result?.messageId ?? "?"}, turn=${receipt.result?.turnId ?? "?"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "poke",
    summary: "Poke a Pet by firing a trigger immediately with an optional JSON payload",
    usage: "ramulus pet poke --pet <petId|slug> --trigger <id|slug> [--data-file <json>] [--json]",
    flags: [
      PET_FLAG,
      { name: "trigger", type: "string", required: true, description: "Trigger ID or slug" },
      { name: "data-file", type: "string", description: "Optional JSON payload file (or - for stdin)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.trigger"],
    handler: async ({ parsed, args, env }) => {
      const triggerRef = flagStr(parsed, "trigger", "id") ?? args[0];
      if (!triggerRef) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet poke --pet <id> --trigger <id> [--data-file <json>]",
        });
      }
      const payload = readJsonPayloadFlag(parsed, false);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const trig = await resolveTrigger(target.client, petId, triggerRef);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.trigger.test",
            { petId, triggerId: trig.triggerId, ...(payload ? { payload } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "pet poke",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "pin",
    summary: "Pin or unpin a Pet at the top of the Pet list",
    usage: "ramulus pet pin [--pet <petId|slug>] [--unpin] [--json]",
    flags: [PET_FLAG, { name: "unpin", type: "boolean", description: "Unpin instead of pinning" }],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, env }) => {
      const pinned = !flagBool(parsed, "unpin");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.configure", { petId, patch: { pinned } }, flagStr(parsed, "command-id")),
          "pet pin",
        );
        return {
          data: { petId, pinned, result: receipt.result },
          receipt,
          renderText: () => `${pinned ? "Pinned" : "Unpinned"} ${petId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "read",
    summary: "Mark a Pet's conversation stream read up to the latest (or given) sequence",
    usage: "ramulus pet read [--pet <petId|slug>] [--seq <n>] [--json]",
    flags: [
      PET_FLAG,
      { name: "seq", type: "integer", description: "Explicit lastReadSeq (defaults to latest stream seq)" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, env }) => {
      const explicitSeq = flagInt(parsed, "seq");
      if (explicitSeq !== undefined && explicitSeq < 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "--seq must be a non-negative integer",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        let lastReadSeq = explicitSeq;
        if (lastReadSeq === undefined) {
          const page = await requirePetClient(target.client).messages(petId, { limit: 1 });
          lastReadSeq = page.newestSeq ?? page.messages.at(-1)?.seq ?? 0;
        }
        const resolvedSeq = lastReadSeq ?? 0;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.markRead",
            { petId, lastReadSeq: resolvedSeq },
            flagStr(parsed, "command-id"),
          ),
          "pet read",
        );
        return {
          data: { petId, lastReadSeq: resolvedSeq, result: receipt.result },
          receipt,
          renderText: () => `Marked ${petId} read up to seq ${resolvedSeq}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "session reset",
    summary: "Reset a Pet's persistent native executor session continuity (keeps chat history and memory)",
    usage: "ramulus pet session reset [--pet <petId|slug>] [--reason <text>] [--json]",
    flags: [
      PET_FLAG,
      { name: "reason", type: "string", description: "Optional reason recorded for the session reset" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, env }) => {
      const reason = flagStr(parsed, "reason")?.trim();
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.session.reset",
            { petId, ...(reason ? { reason } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "pet session reset",
        );
        return {
          data: { petId, result: receipt.result },
          receipt,
          renderText: () => `Reset native session continuity for ${petId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "turn retry",
    summary: "Retry a failed, cancelled, or timed-out Pet turn",
    usage: "ramulus pet turn retry [--pet <petId|slug>] <turnId> [--json]",
    flags: [PET_FLAG],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet turn retry [--pet <id>] <turnId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.turn.retry", { petId, turnId }, flagStr(parsed, "command-id")),
          "pet turn retry",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Retried turn ${turnId} -> ${receipt.result?.turnId ?? "queued"}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "turn check",
    summary: "Inspect and reconcile an unknown-outcome or stalled Pet turn",
    usage: "ramulus pet turn check [--pet <petId|slug>] <turnId> [--json]",
    flags: [PET_FLAG],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet turn check [--pet <id>] <turnId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command("pet.turn.check", { petId, turnId }, flagStr(parsed, "command-id")),
          "pet turn check",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Checked turn ${turnId} (status=${receipt.result?.status ?? "unknown"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "turn cancel",
    summary: "Cancel a running or queued Pet turn (optionally withdrawing the queued user message)",
    usage: "ramulus pet turn cancel [--pet <petId|slug>] [--withdraw] <turnId> [--json]",
    flags: [
      PET_FLAG,
      { name: "withdraw", type: "boolean", description: "Withdraw the queued user message from the stream" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const turnId = flagStr(parsed, "turn", "id") ?? args[0];
      if (!turnId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet turn cancel [--pet <id>] [--withdraw] <turnId>",
        });
      }
      const withdrawMessage = flagBool(parsed, "withdraw");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.turn.cancel",
            { petId, turnId, ...(withdrawMessage ? { withdrawMessage: true } : {}) },
            flagStr(parsed, "command-id"),
          ),
          "pet turn cancel",
        );
        return {
          data: receipt.result,
          receipt,
          renderText: () => `Cancelled turn ${turnId}${withdrawMessage ? " (message withdrawn)" : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "permissions",
    summary: "List pending native tool permission requests waiting for human approval",
    usage: "ramulus pet permissions [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const permissions = await requirePetClient(target.client).permissions(petId);
        return {
          data: { petId, permissions },
          renderText: () =>
            permissions.length === 0
              ? `No pending permissions for ${petId}.`
              : permissions
                  .map(
                    (p) =>
                      `${p.requestId}  turn=${p.turnId}  risk=${p.risk?.riskTier ?? "normal"}  ${p.action}${p.detail ? ` — ${p.detail}` : ""}`,
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "permission answer",
    summary: "Approve or deny a pending native tool permission request (human operator only)",
    usage:
      "ramulus pet permission answer [--pet <petId|slug>] [--turn <turnId>] --decision allow|allow_always|deny <requestId> [--json]",
    flags: [
      PET_FLAG,
      { name: "turn", type: "string", description: "Turn ID (auto-resolved from pending permissions if omitted)" },
      { name: "decision", type: "string", required: true, description: "allow | allow_always | deny" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.manage"],
    handler: async ({ parsed, args, env }) => {
      const requestId = flagStr(parsed, "request", "id") ?? args[0];
      const rawDecision = (flagStr(parsed, "decision") ?? "").replaceAll("-", "_");
      if (!requestId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet permission answer [--pet <id>] --decision allow|allow_always|deny <requestId>",
        });
      }
      if (rawDecision !== "allow" && rawDecision !== "allow_always" && rawDecision !== "deny") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `--decision must be allow, allow_always, or deny (got "${rawDecision}")`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        let turnId = flagStr(parsed, "turn");
        if (!turnId) {
          const pending = await requirePetClient(target.client).permissions(petId);
          const match = pending.find((item) => item.requestId === requestId);
          if (!match) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "permission_not_found",
              message: `Pending permission not found: ${requestId}`,
            });
          }
          turnId = match.turnId;
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.permission.answer",
            { petId, turnId, requestId, decision: rawDecision },
            flagStr(parsed, "command-id"),
          ),
          "pet permission answer",
        );
        return {
          data: { petId, turnId, requestId, decision: rawDecision, result: receipt.result },
          receipt,
          renderText: () => `Answered permission ${requestId} (${rawDecision})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "artifacts",
    summary: "List published artifacts for a Pet (optionally filtered by turn or message)",
    usage: "ramulus pet artifacts [--pet <petId|slug>] [--turn <turnId>] [--message <messageId>] [--json]",
    flags: [
      PET_FLAG,
      { name: "turn", type: "string", description: "Filter by turnId" },
      { name: "message", type: "string", description: "Filter by messageId" },
    ],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const turnId = flagStr(parsed, "turn");
      const messageId = flagStr(parsed, "message");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const artifacts = await requirePetClient(target.client).artifacts(petId, {
          ...(turnId ? { turnId } : {}),
          ...(messageId ? { messageId } : {}),
        });
        return {
          data: { petId, artifacts },
          renderText: () =>
            artifacts.length === 0
              ? `No artifacts for ${petId}.`
              : artifacts.map((a) => `${a.artifactId}  ${a.name}  (${a.mime}, ${a.sizeBytes} B)`).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── Custom Pet Avatar Pack Commands ──

  registry.register({
    family: "pet",
    subcommand: "avatar inspect",
    summary: "Inspect a Pet's current appearance, accessories, motion temperament, and custom avatar metadata",
    usage: "ramulus pet avatar inspect [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const config = await requirePetClient(target.client).get(petId);
        return {
          data: { petId, name: config.persona.name, appearance: config.appearance },
          renderText: () => {
            const a = config.appearance;
            const custom = a.customAvatar
              ? `custom:${a.customAvatar.kind} (${a.customAvatar.assetId}, slots: ${a.customAvatar.slots.join(", ")})`
              : a.customImage
                ? `legacy:${a.customImageKind ?? "still"}`
                : `builtin:${a.speciesId}/${a.colorwayId}`;
            return `${config.persona.name} (${petId})  ${custom}  motion=${a.motionStyle ?? "poised"}`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "avatar import",
    summary:
      "Import and apply a custom Pet avatar from a .rmpet pack, directory (with or without manifest.json), or image",
    usage:
      "ramulus pet avatar import <path> [--pet <petId|slug>] [--kind still|stickers|spritesheet|layered_svg] [--frame cutout|medallion|squircle] [--motion poised|floaty|bouncy|still] [--glow #rrggbb] [--label <name>] [--no-apply] [--json]",
    flags: [
      PET_FLAG,
      { name: "kind", type: "string", description: "Avatar kind override (still|stickers|spritesheet|layered_svg)" },
      { name: "frame", type: "string", description: "Frame mode (cutout|medallion|squircle)" },
      { name: "motion", type: "string", description: "Motion temperament (poised|floaty|bouncy|still)" },
      { name: "glow", type: "string", description: "Dominant stage glow hex (#rrggbb)" },
      { name: "label", type: "string", description: "Optional display label for the custom avatar" },
      { name: "no-apply", type: "boolean", description: "Upload asset pack without updating Pet configuration" },
      { name: "command-id", type: "string", description: "Idempotent command ID for pet.configure" },
    ],
    mutating: true,
    requiredCapabilities: ["pet.write"],
    handler: async ({ parsed, args, env }) => {
      const sourcePathRaw = args[0] ?? flagStr(parsed, "path", "dir", "pack", "file");
      if (!sourcePathRaw) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus pet avatar import <path-to-.rmpet-or-dir-or-image> [--pet <id>]",
        });
      }
      const sourcePath = resolve(sourcePathRaw);
      if (!existsSync(sourcePath)) {
        throw new CliError({
          exitCode: EXIT_NOT_FOUND,
          code: "not_found",
          message: `Avatar source not found: ${sourcePath}`,
        });
      }

      const kindFlag = flagStr(parsed, "kind");
      const frameFlag = flagStr(parsed, "frame");
      const motionFlag = flagStr(parsed, "motion");
      const glowFlag = flagStr(parsed, "glow");
      const labelFlag = flagStr(parsed, "label");
      const shouldApply = !flagBool(parsed, "no-apply");

      const parsedKind = kindFlag ? PetCustomAvatarKind.safeParse(kindFlag) : null;
      if (parsedKind && !parsedKind.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --kind "${kindFlag}". Expected still, stickers, spritesheet, or layered_svg.`,
        });
      }
      const parsedFrame = frameFlag ? PetAvatarFrameMode.safeParse(frameFlag) : null;
      if (parsedFrame && !parsedFrame.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --frame "${frameFlag}". Expected cutout, medallion, or squircle.`,
        });
      }
      const parsedMotion = motionFlag ? PetAvatarMotionStyle.safeParse(motionFlag) : null;
      if (parsedMotion && !parsedMotion.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: `Invalid --motion "${motionFlag}". Expected poised, floaty, bouncy, or still.`,
        });
      }

      const st = statSync(sourcePath);
      let uploadPayload: PetAvatarUploadPayload | null = null;
      let directParametricPatch: Record<string, unknown> | null = null;

      if (st.isDirectory()) {
        const manifestFile = join(sourcePath, "manifest.json");
        if (existsSync(manifestFile)) {
          let rawJson: unknown;
          try {
            rawJson = JSON.parse(readFileSync(manifestFile, "utf8"));
          } catch {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_manifest",
              message: `Invalid JSON in ${manifestFile}`,
            });
          }
          const manifestParsed = PetAvatarPackManifest.safeParse(rawJson);
          if (!manifestParsed.success) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_manifest",
              message: `Invalid manifest.json: ${manifestParsed.error.issues.map((i) => i.message).join("; ")}`,
            });
          }
          const m = manifestParsed.data;
          if (m.kind === "parametric") {
            if (!m.parametric) {
              throw new CliError({
                exitCode: EXIT_USAGE,
                code: "invalid_manifest",
                message: 'Parametric manifest is missing the "parametric" object',
              });
            }
            directParametricPatch = {
              ...m.parametric,
              customAvatar: null,
              customImage: null,
              customImageKind: null,
            };
          } else {
            const files: Record<string, { data: Uint8Array; mime?: string; name?: string }> = {};
            for (const [slot, relPath] of Object.entries(m.files)) {
              const abs = resolve(sourcePath, relPath);
              if (!abs.startsWith(`${sourcePath}/`) && abs !== sourcePath) {
                throw new CliError({
                  exitCode: EXIT_USAGE,
                  code: "invalid_path",
                  message: `Manifest file "${relPath}" escapes source directory`,
                });
              }
              if (!existsSync(abs)) {
                throw new CliError({
                  exitCode: EXIT_NOT_FOUND,
                  code: "not_found",
                  message: `Asset file "${relPath}" referenced by slot "${slot}" not found`,
                });
              }
              files[slot] = {
                data: new Uint8Array(readFileSync(abs)),
                mime: inferMimeFromPath(abs),
                name: basename(abs),
              };
            }
            const effectiveLabel = labelFlag ?? m.label;
            uploadPayload = {
              kind: parsedKind?.success ? parsedKind.data : m.kind,
              ...(effectiveLabel ? { label: effectiveLabel } : {}),
              frameMode: parsedFrame?.success ? parsedFrame.data : m.frameMode,
              crop: m.crop,
              motionStyle: parsedMotion?.success ? parsedMotion.data : m.motionStyle,
              dominantGlow: glowFlag ?? m.dominantGlow,
              showEffects: m.showEffects,
              allowAccessories: m.allowAccessories,
              ...(m.spriteSheet ? { spriteSheet: m.spriteSheet } : {}),
              ...(m.pivots ? { pivots: m.pivots } : {}),
              ...(m.patLines ? { patLines: m.patLines } : {}),
              files,
            };
          }
        } else {
          // Auto-discover `<slot>.(png|webp|gif|jpg|jpeg|svg)` files in directory
          const imgExts = new Set([".png", ".webp", ".gif", ".jpg", ".jpeg", ".svg"]);
          const files: Record<string, { data: Uint8Array; mime?: string; name?: string }> = {};
          for (const entry of readdirSync(sourcePath)) {
            const ext = extname(entry).toLowerCase();
            if (!imgExts.has(ext)) continue;
            const slot = entry.slice(0, -ext.length).toLowerCase();
            const full = join(sourcePath, entry);
            if (!statSync(full).isFile()) continue;
            files[slot] = {
              data: new Uint8Array(readFileSync(full)),
              mime: inferMimeFromPath(full),
              name: entry,
            };
          }
          const keys = Object.keys(files).filter((k) => k !== "thumb");
          if (keys.length === 0) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "empty_directory",
              message: `No image files found in ${sourcePath}`,
            });
          }
          const inferredKind: PetCustomAvatarKind = parsedKind?.success
            ? parsedKind.data
            : keys.includes("body") || keys.includes("head")
              ? "layered_svg"
              : keys.includes("sheet")
                ? "spritesheet"
                : keys.length > 1
                  ? "stickers"
                  : "still";
          uploadPayload = {
            kind: inferredKind,
            ...(labelFlag ? { label: labelFlag } : { label: basename(sourcePath) }),
            ...(parsedFrame?.success ? { frameMode: parsedFrame.data } : {}),
            ...(parsedMotion?.success ? { motionStyle: parsedMotion.data } : {}),
            ...(glowFlag ? { dominantGlow: glowFlag } : {}),
            files,
          };
        }
      } else {
        const ext = extname(sourcePath).toLowerCase();
        const bytes = new Uint8Array(readFileSync(sourcePath));
        if (ext === ".rmpet" || ext === ".zip") {
          uploadPayload = { pack: bytes, name: basename(sourcePath) };
        } else {
          const kind: PetCustomAvatarKind = parsedKind?.success ? parsedKind.data : "still";
          const slot = kind === "spritesheet" ? "sheet" : "idle";
          uploadPayload = {
            kind,
            ...(labelFlag ? { label: labelFlag } : { label: basename(sourcePath, ext) }),
            ...(parsedFrame?.success ? { frameMode: parsedFrame.data } : {}),
            ...(parsedMotion?.success ? { motionStyle: parsedMotion.data } : {}),
            ...(glowFlag ? { dominantGlow: glowFlag } : {}),
            files: {
              [slot]: { data: bytes, mime: inferMimeFromPath(sourcePath), name: basename(sourcePath) },
            },
          };
        }
      }

      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const petClient = requirePetClient(target.client);
        let appearancePatch: Record<string, unknown>;
        let importedSummary: unknown;

        if (directParametricPatch) {
          appearancePatch = directParametricPatch;
          importedSummary = { kind: "parametric", parametric: directParametricPatch };
        } else {
          if (!petClient.uploadAvatar || !uploadPayload) {
            throw new CliError({
              exitCode: EXIT_NOT_FOUND,
              code: "pet_avatar_unavailable",
              message: "Connected Host client does not support Pet avatar uploads.",
            });
          }
          const imported = await petClient.uploadAvatar(petId, uploadPayload);
          importedSummary = imported;
          if (imported.kind === "parametric") {
            appearancePatch = {
              ...imported.parametric,
              customAvatar: null,
              customImage: null,
              customImageKind: null,
            };
          } else {
            appearancePatch = {
              customAvatar: imported.customAvatar,
              customImage: null,
              customImageKind: null,
              ...(imported.customAvatar.motionStyle ? { motionStyle: imported.customAvatar.motionStyle } : {}),
            };
          }
        }

        let receipt: ReturnType<typeof assertReceiptAccepted> | undefined;
        if (shouldApply) {
          receipt = assertReceiptAccepted(
            await target.client.command(
              "pet.configure",
              { petId, patch: { configured: true, appearance: appearancePatch } },
              flagStr(parsed, "command-id"),
            ),
            "pet avatar import",
          );
        }

        return {
          data: { petId, applied: shouldApply, imported: importedSummary },
          ...(receipt ? { receipt } : {}),
          renderText: () =>
            shouldApply
              ? `Imported and applied custom avatar to ${petId}.`
              : `Uploaded custom avatar asset for ${petId} (--no-apply).`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "avatar export",
    summary: "Export a Pet's current appearance or custom avatar as a self-contained .rmpet pack",
    usage: "ramulus pet avatar export <output.rmpet> [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG],
    mutating: false,
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const petClient = requirePetClient(target.client);
        if (!petClient.exportAvatar) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "pet_avatar_unavailable",
            message: "Connected Host client does not support Pet avatar export.",
          });
        }
        const { blob, filename } = await petClient.exportAvatar(petId);
        const outPath = resolve(args[0] ?? filename);
        mkdirSync(dirname(outPath), { recursive: true });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        writeFileSync(outPath, bytes);
        return {
          data: { petId, path: outPath, sizeBytes: bytes.byteLength },
          renderText: () => `Exported ${outPath} (${bytes.byteLength} B)`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "pet",
    subcommand: "avatar clear",
    summary: "Clear a Pet's custom uploaded avatar and restore its built-in layered species appearance",
    usage: "ramulus pet avatar clear [--pet <petId|slug>] [--json]",
    flags: [PET_FLAG, { name: "command-id", type: "string", description: "Idempotent command ID" }],
    mutating: true,
    requiredCapabilities: ["pet.write"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const petId = await resolvePetId(target.client, parsed, env);
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "pet.configure",
            {
              petId,
              patch: {
                appearance: {
                  customAvatar: null,
                  customImage: null,
                  customImageKind: null,
                },
              },
            },
            flagStr(parsed, "command-id"),
          ),
          "pet avatar clear",
        );
        return {
          data: { petId, cleared: true },
          receipt,
          renderText: () => `Restored built-in appearance for ${petId}.`,
        };
      } finally {
        target.close();
      }
    },
  });
}
