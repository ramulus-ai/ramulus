// Shared JSON Schema form parser and response encoder for ACP & MCP elicitations.
import type { QuestionSpec } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

export interface ElicitationFieldMeta {
  /** Primary JSON Schema property key. */
  key: string;
  /** Primitive/array schema type ("string" | "number" | "integer" | "boolean" | "array"). */
  type: string;
  /** True when the primary property expects an array of strings. */
  multiSelect: boolean;
  /** Maps displayed option label -> wire const value (for titled oneOf/anyOf/enumNames). */
  labelToValue: Map<string, string>;
  /** Set of valid wire const values for detecting custom free-text vs offered options. */
  knownValues: Set<string>;
  /** Paired companion optional property key for "Other" free-text answers. */
  otherKey?: string;
  /** Sentinel wire const value representing "Other" in the primary enum/oneOf when declared. */
  otherOptionValue?: string;
}

interface ParsedOption {
  label: string;
  value: string;
  description: string | null;
}

const OTHER_TITLE_RE = /^(?:other|\u5176\u4ed6|\u5176\u5b83)(?:\s*[\uff08(][^\uff09)]*[\uff09)])?$/i;
const OTHER_SENTINEL_VALUE_RE = /^_*(?:other|custom)_*$/i;
const SECRET_KEY_RE =
  /secret|token|pass(?:word|wd|phrase)|credential|bearer|cookie|authorization|(?:api|secret|access|private|auth|signing)[_-]?key/i;

function parseTitledVariants(rawList: unknown[]): ParsedOption[] {
  const out: ParsedOption[] = [];
  for (const entry of rawList) {
    const rec = obj(entry);
    const singleEnum = arr(rec.enum);
    const value = str(rec.const) || (singleEnum.length === 1 ? str(singleEnum[0]) : "");
    if (!value) continue;
    const title = str(rec.title).trim();
    const desc = str(rec.description).trim();
    out.push({
      label: title || value,
      value,
      description: desc && desc !== title && desc !== value ? desc : null,
    });
  }
  return out;
}

function parseUntitledEnum(rawEnum: unknown[], rawNames: unknown[]): ParsedOption[] {
  const out: ParsedOption[] = [];
  for (let i = 0; i < rawEnum.length; i++) {
    const value = str(rawEnum[i]);
    if (!value) continue;
    const name = str(rawNames[i]).trim();
    out.push({
      label: name || value,
      value,
      description: null,
    });
  }
  return out;
}

function extractPropertyOptions(prop: JsonObject, type: string): { options: ParsedOption[]; multiSelect: boolean } {
  if (type === "array") {
    const items = obj(prop.items);
    const titled = parseTitledVariants(arr(items.anyOf).length > 0 ? arr(items.anyOf) : arr(items.oneOf));
    if (titled.length > 0) return { options: titled, multiSelect: true };
    const untitled = parseUntitledEnum(arr(items.enum), arr(items.enumNames));
    return { options: untitled, multiSelect: true };
  }

  const rawVariants = arr(prop.oneOf).length > 0 ? arr(prop.oneOf) : arr(prop.anyOf);
  if (rawVariants.length > 0) {
    const titled = parseTitledVariants(rawVariants);
    if (titled.length > 0) return { options: titled, multiSelect: false };
    // Unwrap nullable enum patterns like anyOf: [{ type: "string", enum: [...] }, { type: "null" }].
    for (const variant of rawVariants) {
      const rec = obj(variant);
      if (str(rec.type) === "null") continue;
      const nested = extractPropertyOptions(rec, str(rec.type) || "string");
      if (nested.options.length > 0) return nested;
    }
  }

  const untitled = parseUntitledEnum(arr(prop.enum), arr(prop.enumNames));
  return { options: untitled, multiSelect: false };
}

function deduplicateOptionLabels(options: ParsedOption[]): ParsedOption[] {
  const counts = new Map<string, number>();
  for (const o of options) counts.set(o.label, (counts.get(o.label) ?? 0) + 1);
  const seen = new Set<string>();
  return options.map((o) => {
    let label = o.label;
    if ((counts.get(label) ?? 0) > 1 && o.value !== label) {
      label = `${label} (${o.value})`;
    }
    while (seen.has(label)) {
      label = `${label} · ${o.value}`;
    }
    seen.add(label);
    return { ...o, label };
  });
}

function trailingIndex(key: string): string | null {
  const m = /(\d+)$/.exec(key);
  return m?.[1] ?? null;
}

function isCompanionOtherKey(prevKey: string, key: string): boolean {
  const pk = prevKey.toLowerCase();
  const k = key.toLowerCase();
  if (
    k === `${pk}_other` ||
    k === `${pk}-other` ||
    k === `${pk}.other` ||
    k === `${pk}other` ||
    k === `other_${pk}` ||
    k === `other-${pk}` ||
    k === `other.${pk}` ||
    k === `other${pk}`
  ) {
    return true;
  }
  const prevIdx = trailingIndex(pk);
  const curIdx = trailingIndex(k);
  if (prevIdx !== null && prevIdx === curIdx && /^(?:q\d*_|question_?\d*_)?other(?:_?\d+)?$/.test(k)) {
    return true;
  }
  return false;
}

function isCompanionOtherField(
  prevQuestion: QuestionSpec | undefined,
  prevMeta: ElicitationFieldMeta | undefined,
  key: string,
  prop: JsonObject,
  type: string,
  hasOptions: boolean,
  isRequired: boolean,
): boolean {
  if (!prevQuestion || !prevMeta) return false;
  if (prevQuestion.options.length === 0 || prevMeta.otherKey) return false;
  if (isRequired || hasOptions || type !== "string") return false;
  if (isCompanionOtherKey(prevMeta.key, key)) return true;
  const title = str(prop.title).trim();
  if (title && OTHER_TITLE_RE.test(title)) return true;
  return false;
}

/**
 * Parse an ACP/MCP JSON Schema form elicitation into structured Ramulus `QuestionSpec[]`
 * alongside lossless serialization metadata for `buildElicitationContent`.
 */
export function parseElicitationForm(
  schema: JsonObject,
  opts: { header: string | null; message: string },
): { questions: QuestionSpec[]; fields: ElicitationFieldMeta[] } {
  const properties = obj(schema.properties);
  const required = new Set(arr(schema.required).map(str));
  const questions: QuestionSpec[] = [];
  const fields: ElicitationFieldMeta[] = [];

  for (const [key, rawProp] of Object.entries(properties)) {
    const prop = obj(rawProp);
    const type =
      str(prop.type) || (arr(prop.items).length > 0 || Object.keys(obj(prop.items)).length > 0 ? "array" : "string");
    const { options: rawParsedOptions, multiSelect } = extractPropertyOptions(prop, type);
    const parsedOptions = deduplicateOptionLabels(rawParsedOptions);
    const isRequired = required.has(key);

    // Pair companion optional "Other" text fields back into the preceding choice question.
    const prevQuestion = questions.at(-1);
    const prevMeta = fields.at(-1);
    if (
      prevQuestion &&
      prevMeta &&
      isCompanionOtherField(prevQuestion, prevMeta, key, prop, type, parsedOptions.length > 0, isRequired)
    ) {
      prevMeta.otherKey = key;
      prevQuestion.allowOther = true;
      // Strip a redundant sentinel "Other" button if the choice schema also included one,
      // while recording its wire `const` value so submission remains schema-conformant.
      const lastOpt = prevQuestion.options.at(-1);
      if (lastOpt) {
        const wireVal = prevMeta.labelToValue.get(lastOpt.label) ?? lastOpt.label;
        if (OTHER_SENTINEL_VALUE_RE.test(wireVal) || OTHER_TITLE_RE.test(lastOpt.label)) {
          prevMeta.otherOptionValue = wireVal;
          prevQuestion.options = prevQuestion.options.slice(0, -1);
          prevMeta.labelToValue.delete(lastOpt.label);
        }
      }
      continue;
    }

    const format = str(prop.format);
    const fieldKind: QuestionSpec["fieldKind"] =
      parsedOptions.length > 0
        ? "choice"
        : type === "boolean"
          ? "boolean"
          : type === "integer" || type === "number"
            ? "number"
            : format === "password" || SECRET_KEY_RE.test(key)
              ? "secret"
              : "text";

    const labelToValue = new Map<string, string>();
    const knownValues = new Set<string>();
    for (const o of parsedOptions) {
      labelToValue.set(o.label, o.value);
      knownValues.add(o.value);
    }

    const options =
      fieldKind === "boolean"
        ? [
            { label: "true", description: "Yes" },
            { label: "false", description: "No" },
          ]
        : parsedOptions.map((o) => ({ label: o.label, description: o.description }));

    const title = str(prop.title).trim();
    const desc = str(prop.description).trim();
    const prompt = title || desc || `${opts.message} (${key})`;
    const description = title && desc && desc !== title ? desc : null;

    questions.push({
      id: key,
      header: opts.header,
      prompt,
      ...(description ? { description } : {}),
      options,
      multiSelect,
      allowOther: fieldKind !== "boolean" && parsedOptions.length === 0,
      fieldKind,
      required: isRequired,
    });
    fields.push({
      key,
      type,
      multiSelect,
      labelToValue,
      knownValues,
    });
  }

  return { questions, fields };
}

/** Encode Ramulus `QuestionAnswer.answers` back into schema-typed ACP/MCP elicitation `content`. */
export function buildElicitationContent(
  fields: readonly ElicitationFieldMeta[],
  answers: Record<string, string[]>,
): JsonObject {
  const content: JsonObject = {};

  for (const field of fields) {
    const rawValues = (answers[field.key] ?? []).map((v) => v.trim()).filter(Boolean);
    const directOther = field.otherKey ? (answers[field.otherKey] ?? []).map((v) => v.trim()).filter(Boolean) : [];

    if (field.otherKey) {
      const selectedValues: string[] = [];
      const customTexts: string[] = [...directOther];

      for (const item of rawValues) {
        const mapped = field.labelToValue.get(item);
        if (mapped !== undefined) {
          if (!selectedValues.includes(mapped)) selectedValues.push(mapped);
        } else if (field.knownValues.has(item)) {
          if (!selectedValues.includes(item)) selectedValues.push(item);
        } else {
          customTexts.push(item);
        }
      }

      if (customTexts.length > 0 && field.otherOptionValue && !selectedValues.includes(field.otherOptionValue)) {
        selectedValues.push(field.otherOptionValue);
      }

      const firstSelected = selectedValues[0];
      if (firstSelected !== undefined) {
        content[field.key] = field.multiSelect ? selectedValues : firstSelected;
      }
      if (customTexts.length > 0) {
        content[field.otherKey] = customTexts.join(", ");
      }
      continue;
    }

    const first = rawValues[0];
    if (first === undefined) continue;

    if (field.multiSelect) {
      content[field.key] = rawValues.map((v) => field.labelToValue.get(v) ?? v);
      continue;
    }

    if (field.type === "boolean") {
      content[field.key] = first.toLowerCase() === "true";
    } else if (field.type === "integer" || field.type === "number") {
      const parsed = Number(first);
      if (Number.isFinite(parsed) && (field.type !== "integer" || Number.isInteger(parsed))) {
        content[field.key] = parsed;
      }
    } else {
      content[field.key] = field.labelToValue.get(first) ?? first;
    }
  }

  return content;
}
