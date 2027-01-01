import { z } from "zod";

const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const utf8 = new TextEncoder();

export const PluginLocalId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const PluginRef = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const PluginDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const PluginText = z
  .string()
  .max(16384)
  .refine((value) => utf8.encode(value).length <= 16384);
export const PluginPath = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (path) =>
      path.normalize("NFC") === path &&
      !/[:\\]/.test(path) &&
      Array.from(path).every((char) => char.charCodeAt(0) >= 32) &&
      path.split("/").every((part) => !!part && part !== "." && part !== ".." && !/[ .]$/.test(part)),
  );

export function boundedJson(value: unknown, maxDepth: number, maxNodes: number, maxBytes: number) {
  let remaining = maxNodes;
  const visit = (item: unknown, depth: number): boolean => {
    if (depth > maxDepth || --remaining < 0) return false;
    if (item === null || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (typeof item === "string") return item.length <= maxBytes;
    if (!item || typeof item !== "object") return false;
    if (Array.isArray(item)) return item.every((child) => visit(child, depth + 1));
    const proto = Object.getPrototypeOf(item);
    return (
      (proto === null || proto === Object.prototype) &&
      Object.entries(item).every(([key, child]) => !forbidden.has(key) && visit(child, depth + 1))
    );
  };
  return visit(value, 0) && utf8.encode(JSON.stringify(value)).length <= maxBytes;
}

/** Generate a valid, deterministic synthetic input. Never copy arguments from
 * a previous run or fill a field with real user data. */
export function examplePluginValue(schema: PluginValueSchema): unknown {
  switch (schema.kind) {
    case "optional":
      return undefined;
    case "nullable":
      return null;
    case "boolean":
      return false;
    case "string":
      return "";
    case "integer":
    case "number": {
      const min = schema.min ?? -Infinity;
      const max = schema.max ?? Infinity;
      const sample = Math.max(min, Math.min(max, 0));
      return schema.kind === "integer" ? (sample < 0 ? Math.floor(sample) : Math.ceil(sample)) : sample;
    }
    case "array":
      return [];
    case "enum":
      return schema.values[0];
    case "object":
      return Object.fromEntries(
        Object.entries(schema.properties)
          .filter(([, field]) => field.kind !== "optional")
          .map(([key, field]) => [key, examplePluginValue(field)]),
      );
  }
}

/** Check object keys before JSON.parse erases duplicates, including escaped spellings. */
export function decodePluginJson<T>(raw: string, schema: z.ZodType<T>, maxBytes = 256 * 1024): T {
  if (raw.length > maxBytes || utf8.encode(raw).length > maxBytes) throw new Error("quota_exceeded");
  const stack: Array<Set<string> | null> = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
  for (const match of raw.matchAll(tokens)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (stack.length >= 48) throw new Error("quota_exceeded");
      stack.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") stack.pop();
    else {
      const keys = stack.at(-1);
      if (!keys) continue;
      let pos = match.index + token.length;
      while (pos < raw.length && /\s/.test(raw.charAt(pos))) pos++;
      if (raw[pos] !== ":") continue;
      const key: string = JSON.parse(token);
      if (keys.has(key) || forbidden.has(key)) throw new Error("invalid_key");
      keys.add(key);
    }
  }
  const parsed: unknown = JSON.parse(raw);
  if (!boundedJson(parsed, 48, 65536, maxBytes)) throw new Error("invalid_value");
  return schema.parse(parsed);
}

export type PluginValueSchema =
  | { kind: "boolean" }
  | { kind: "string"; maxBytes?: number | undefined }
  | { kind: "integer" | "number"; min?: number | undefined; max?: number | undefined }
  | { kind: "enum"; values: string[] }
  | { kind: "array"; items: PluginValueSchema; maxItems?: number | undefined }
  | { kind: "optional" | "nullable"; inner: PluginValueSchema }
  | { kind: "object"; properties: Record<string, PluginValueSchema> };

const limits = { min: z.number().optional(), max: z.number().optional() };
const field = z
  .string()
  .regex(/^[A-Za-z][a-zA-Z0-9_-]{0,63}$/)
  .refine((k) => !forbidden.has(k));
const value: z.ZodType<PluginValueSchema> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("boolean") }),
    z.strictObject({ kind: z.literal("string"), maxBytes: z.int().min(0).max(16384).optional() }),
    z
      .strictObject({ kind: z.enum(["integer", "number"]), ...limits })
      .refine((s) => s.min === undefined || s.max === undefined || s.min <= s.max),
    z.strictObject({ kind: z.literal("enum"), values: z.array(PluginText).min(1).max(128) }),
    z.strictObject({ kind: z.literal("array"), items: value, maxItems: z.int().min(0).max(1000).optional() }),
    z.strictObject({ kind: z.enum(["optional", "nullable"]), inner: value }),
    z.strictObject({ kind: z.literal("object"), properties: z.record(field, value) }),
  ]),
);

function depthAllowed(schema: PluginValueSchema, depth = 1): boolean {
  if (depth > 8) return false;
  if (schema.kind === "object") return Object.values(schema.properties).every((s) => depthAllowed(s, depth + 1));
  if (schema.kind === "array") return depthAllowed(schema.items, depth + 1);
  if ("inner" in schema) return depthAllowed(schema.inner, depth + 1);
  return true;
}
export const PluginValueSchema = z
  .unknown()
  .refine((v) => boundedJson(v, 18, 2048, 65536))
  .pipe(value)
  .refine((s) => depthAllowed(s));

function matches(schema: PluginValueSchema, data: unknown): boolean {
  switch (schema.kind) {
    case "boolean":
      return typeof data === "boolean";
    case "string":
      return typeof data === "string" && utf8.encode(data).length <= (schema.maxBytes ?? 16384);
    case "integer":
    case "number":
      return (
        typeof data === "number" &&
        Number.isFinite(data) &&
        (schema.kind === "number" || Number.isSafeInteger(data)) &&
        (schema.min === undefined || data >= schema.min) &&
        (schema.max === undefined || data <= schema.max)
      );
    case "enum":
      return typeof data === "string" && schema.values.includes(data);
    case "array":
      return (
        Array.isArray(data) &&
        data.length <= (schema.maxItems ?? 1000) &&
        data.every((item) => matches(schema.items, item))
      );
    case "optional":
      return data === undefined || matches(schema.inner, data);
    case "nullable":
      return data === null || matches(schema.inner, data);
    case "object": {
      if (!data || typeof data !== "object" || Array.isArray(data)) return false;
      const record = data as Record<string, unknown>;
      return (
        Object.keys(record).every((k) => Object.hasOwn(schema.properties, k)) &&
        Object.entries(schema.properties).every(([key, child]) =>
          matches(child, Object.hasOwn(record, key) ? record[key] : undefined),
        )
      );
    }
  }
}

export function acceptsPluginValue(schema: PluginValueSchema, data: unknown) {
  return boundedJson(data, 8, 8192, 256 * 1024) && matches(schema, data);
}

export function pluginCanonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}
