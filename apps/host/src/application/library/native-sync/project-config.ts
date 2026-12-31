import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { NativeAppliedRecord } from "../../ports.ts";
import { configText, formatConfigText } from "./config-text.ts";
import { sha256Hex } from "./markers.ts";
import {
  atDestination,
  type ProjectDelivery,
  type ProjectItem,
  projectConflict,
  projectDestination,
  projectFailure,
  projectRecord,
} from "./project-ownership.ts";
import { extractCodexMcpSection, removeCodexMcpSection, upsertCodexMcpSection } from "./toml-edit.ts";

type Field = "toml" | "mcp" | "mcpServers" | "tools" | "disable" | "deny" | "hook";
type Slot = { field: Field; key: string };
export type ProjectSetting = ProjectItem & Slot & { value: unknown };

function readFile(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.size > 8 * 1024 * 1024) throw new Error("Expected a regular project configuration file");
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

function replaceFile(
  root: string,
  path: string,
  original: string | null,
  next: string | null,
  backup: (file: string) => boolean,
) {
  const destination = projectDestination(root, path);
  if (original !== null && !backup(path)) throw new Error("Could not back up project configuration");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    if (next !== null)
      writeFileSync(tmp, next, { flag: "wx", mode: original !== null ? lstatSync(path).mode & 0o777 : 0o600 });
    if (projectDestination(root, path) !== destination || readFile(path) !== original)
      throw new Error("Project configuration changed during sync");
    if (next === null) rmSync(path);
    else if (original === null) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Unexpected project configuration format");
  return value as Record<string, unknown>;
}

function digest(value: unknown) {
  return sha256Hex(JSON.stringify(value));
}

/** Interact with a single key or exact list member. Never claim a pre-existing member by value. */
class SettingsDocument {
  readonly json: Record<string, unknown>;
  readonly raw: string | null;
  readonly toml: boolean;
  text: string;
  changed = false;
  constructor(path: string, toml: boolean) {
    this.toml = toml;
    this.raw = readFile(path);
    this.text = this.raw ?? "";
    this.json = toml ? {} : object(JSON.parse(this.text.trim() || "{}"));
  }

  field({ field, key }: Slot, hash: string) {
    if (field === "toml") {
      const current = extractCodexMcpSection(this.text, key);
      return {
        actual: current === null ? null : digest(current),
        set: (next?: unknown) => {
          this.text =
            next === undefined
              ? removeCodexMcpSection(this.text, key)
              : upsertCodexMcpSection(this.text, key, String(next));
          this.changed = true;
        },
      };
    }
    const section = field === "disable" ? null : field === "deny" ? "permissions" : field === "hook" ? "hooks" : field;
    const container = section === null ? this.json : object(this.json[section]);
    const prop = field === "disable" ? "disabledMcpServers" : field === "deny" ? "deny" : key;
    const current = Object.hasOwn(container, prop) ? container[prop] : undefined;
    const list = field === "hook" || field === "disable" || field === "deny";
    if (list && current !== undefined && !Array.isArray(current)) throw new Error("Invalid project configuration list");
    const members: unknown[] = list && Array.isArray(current) ? current : [];
    const matches = members.filter((x) => digest(x) === hash);
    if (matches.length > 1) throw new Error("Ambiguous duplicate project configuration entries");
    return {
      actual: list ? (matches.length ? hash : null) : current === undefined ? null : digest(current),
      set: (next?: unknown) => {
        const values = members.filter((x) => digest(x) !== hash);
        if (list && next !== undefined) values.push(next);
        if (list ? !values.length : next === undefined) delete container[prop];
        else
          Object.defineProperty(container, prop, {
            value: list ? values : next,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        if (section !== null) {
          if (Object.keys(container).length > 0) this.json[section] = container;
          else delete this.json[section];
        }
        this.changed = true;
      },
    };
  }

  serialize(created: boolean) {
    const empty = this.toml ? !configText(this.text).trim() : !Object.keys(this.json).length;
    if (created && empty) return null;
    return formatConfigText(this.raw, this.toml ? this.text : `${JSON.stringify(this.json, null, 2)}\n`);
  }
}

function slot(record: NativeAppliedRecord): Slot {
  const field = record.meta?.field as Field;
  const key = record.meta?.key;
  if (!key || !["toml", "mcp", "mcpServers", "tools", "disable", "deny", "hook"].includes(field))
    throw new Error("Unknown project record");
  return { field, key };
}

export function verifiedProjectConfig(record: NativeAppliedRecord) {
  try {
    const root = record.meta?.root;
    if (!root || !atDestination(record, root, record.path)) return false;
    const target = slot(record);
    const doc = new SettingsDocument(record.path, target.field === "toml");
    return doc.field(target, record.hash).actual === record.hash;
  } catch {
    return false;
  }
}

export function syncProjectSettings(
  ctx: ProjectDelivery,
  executor: string,
  kind: "mcp" | "hook",
  file: string,
  settings: ProjectSetting[],
  options: { toml?: boolean; requireServer?: Set<string> } = {},
) {
  const records = ctx.repo.nativeApplied(`ws:${ctx.workspaceId}:${executor}`).filter((r) => r.kind === kind);
  const applied = new Set<string>();
  if (!settings.length && !records.length) return applied;
  for (const root of ctx.roots) {
    const path = join(root, file);
    const prior = records.filter((r) => resolve(r.path) === path);
    const entries = ctx.activeRoots.has(root) ? settings : [];
    if (!prior.length && !entries.length) continue;
    let item: ProjectItem = entries[0] ?? { kind, entryId: null, entryKey: file, name: file };
    try {
      projectDestination(root, path);
      const doc = new SettingsDocument(path, !!options.toml);
      const previous = prior.filter((r) => atDestination(r, root, path));
      const created = doc.raw === null || previous.some((r) => r.meta?.created === "true");
      const saved: NativeAppliedRecord[] = [];
      const present = new Set<string>();
      const remove = new Set(prior.map((r) => r.id));
      const live = new Map<string, NativeAppliedRecord>();
      for (const prev of previous) {
        const target = slot(prev);
        const wanted = entries.find(
          (e) => e.field === target.field && e.key === target.key && (kind !== "hook" || e.entryKey === prev.entryKey),
        );
        const field = doc.field(target, prev.hash);
        if (wanted && wanted.entryId === prev.entryId && field.actual === prev.hash) {
          if (kind === "hook" && digest(wanted.value) !== prev.hash) field.set();
          else live.set(wanted.entryKey, prev);
        } else if (!wanted && field.actual === prev.hash) {
          field.set();
        } else if (!wanted && field.actual !== null) {
          projectConflict(
            ctx,
            executor,
            { ...prev, name: target.key },
            path,
            "user_modified",
            field.actual,
            null,
            "Project settings were edited and kept.",
          );
        }
      }
      for (const next of entries) {
        item = { ...next, executors: [executor] };
        const key = `${root}:${next.entryId}`;
        if (
          (next.field === "deny" && !options.requireServer?.has(key)) ||
          (next.field === "tools" && !present.has(key))
        ) {
          const priorSetting = previous.find((r) => r.entryKey === next.entryKey);
          if (priorSetting) remove.delete(priorSetting.id);
          continue;
        }
        const hash = digest(next.value);
        const field = doc.field(next, hash);
        const prev = live.get(next.entryKey);
        if (field.actual !== null && !prev) {
          const modified = previous.find((r) => r.entryKey === next.entryKey);
          // Keep the last good fingerprint for a later review, but never project it as a current write.
          if (modified) remove.delete(modified.id);
          if (
            !projectConflict(
              ctx,
              executor,
              item,
              path,
              modified ? "user_modified" : "user_owned_clash",
              field.actual,
              hash,
              "The project already has a setting at this key. It was kept.",
              {
                replace: next.field === "toml" || next.field === "mcp" || next.field === "mcpServers",
                changes: [next.key],
              },
            )
          )
            continue;
        }
        if (field.actual !== hash || !prev) field.set(next.value);
        const record = projectRecord(ctx, root, executor, next, path, hash, {
          field: next.field,
          key: next.key,
          created: String(created),
        });
        if (doc.field(next, hash).actual !== hash) throw new Error("Unable to verify generated project settings");
        saved.push(record);
        remove.delete(record.id);
        present.add(key);
      }
      if (doc.changed) replaceFile(root, path, doc.raw, doc.serialize(created), ctx.backup);
      for (const id of remove) ctx.repo.deleteNativeApplied(id);
      for (const record of saved) {
        const old = live.get(record.entryKey);
        if (!old || old.id !== record.id || old.hash !== record.hash || old.meta?.revision !== record.meta?.revision)
          ctx.repo.saveNativeApplied(record);
      }
      for (const key of present) applied.add(key);
      if (saved.length && root === ctx.primary) ctx.exclude.add(file);
    } catch (error) {
      projectFailure(ctx, executor, item, path, error);
    }
  }
  return applied;
}
