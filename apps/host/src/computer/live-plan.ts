import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";

const MAX_STEPS = 8;
const MAX_BYTES = 16 * 1024;
const MAX_TEXT = 256;
const MAX_WAIT_MS = 5_000;
const MAX_WHEEL = 600;
const coordinate = z.number().min(0).max(1);
const point = { nx: coordinate, ny: coordinate };
const distance = z.number().min(-MAX_WHEEL).max(MAX_WHEEL);
const navigationKey = z.enum([
  "Tab",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

// Match the exact labels projected by visibleLiveControls. Do not trim a
// provider's selector into a match or accept native accessibility tokens.
const label = z
  .string()
  .min(1)
  .max(64)
  .refine((s) => s === s.replace(/\s+/gu, " ").trim() && !/https?:\/\/|[\p{Cc}\p{Cf}\p{Cs}]/iu.test(s));
const control = { role: label, name: label };
const stepSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pointer_move"), ...point }),
  z.strictObject({ kind: z.literal("wheel"), ...point, dx: distance, dy: distance }),
  z.strictObject({ kind: z.literal("click"), ...point }),
  z.strictObject({ kind: z.literal("click_control"), ...control }),
  z.strictObject({
    kind: z.literal("wait_control"),
    ...control,
    timeoutMs: z.int().min(1).max(MAX_WAIT_MS).optional(),
    selected: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("text"),
    text: z
      .string()
      .min(1)
      .max(MAX_TEXT)
      .refine((s) => !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)),
  }),
  z.strictObject({ kind: z.literal("key_press"), key: navigationKey }),
]);
export type LivePlanStep = z.infer<typeof stepSchema>;
const fields = [...new Set(stepSchema.options.flatMap((schema) => Object.keys(schema.shape)))];

// The Realtime adapters share one parameters schema. Keep the wire format
// flat and enforce each kind's exact set of properties in the Host.
export const livePlanTool = {
  name: "computer_plan" as const,
  description:
    "In Live Act, give 1–8 ordered steps. Use only the fields for each kind. " +
    "pointer_move and single left click take normalized nx,ny. wheel also requires dx,dy. " +
    "click_control and wait_control take exact visible role,name. wait_control waits for enabled by default. Add selected only for explicit selection checks. " +
    "text takes short single-line text. key_press takes one navigation key. " +
    "Leading moves, waits and one small scroll can start while you stream. After a scroll use fresh named controls.",
  inputSchema: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: MAX_STEPS,
        items: {
          type: "object",
          required: ["kind"],
          properties: {
            kind: { type: "string", enum: stepSchema.options.map((s) => s.shape.kind.value) },
            nx: { type: "number", minimum: 0, maximum: 1 },
            ny: { type: "number", minimum: 0, maximum: 1 },
            dx: { type: "number", minimum: -MAX_WHEEL, maximum: MAX_WHEEL },
            dy: { type: "number", minimum: -MAX_WHEEL, maximum: MAX_WHEEL },
            role: { type: "string", minLength: 1, maxLength: 64 },
            name: { type: "string", minLength: 1, maxLength: 64 },
            timeoutMs: { type: "integer", minimum: 1, maximum: MAX_WAIT_MS },
            selected: {
              type: "boolean",
              description:
                "Omit for availability, including a button becoming enabled. Only set for an explicit selected or deselected state, such as a tab.",
            },
            text: { type: "string", minLength: 1, maxLength: MAX_TEXT },
            key: { type: "string", enum: navigationKey.options },
          },
        },
      },
    },
  },
};

// Realtime can stream a shorter representation without changing the
// schema that the Standard native tool presents for approval. Keep the
// shared provider schema flat. The decoder requires exactly one array.
export const realtimePlanTool = {
  name: livePlanTool.name,
  description:
    "For a sequence of moves and left clicks on an unchanged image prefer path alone. " +
    "For anything else use steps alone. " +
    livePlanTool.description,
  inputSchema: {
    type: "object",
    properties: {
      ...livePlanTool.inputSchema.properties,
      path: {
        type: "array",
        minItems: 1,
        maxItems: MAX_STEPS,
        description:
          'One string per action. M moves, C clicks once. X,Y are integers from 0 to 1000 measured from the top left of the full image. "M250,500" moves to 25% across and 50% down. "C250,500" clicks there. No spaces or leading zeros.',
        items: { type: "string", minLength: 4, maxLength: 10 },
      },
    },
  },
};

type PlanKey = "steps" | "path";

function check(ok: unknown): asserts ok {
  // Validation errors may reach a tool receipt. Never quote screen labels,
  // typed text or parser diagnostics containing the original arguments.
  if (!ok) throw new Error("Invalid or inconsistent computer_plan arguments");
}

function parsePoint(value: unknown): LivePlanStep {
  check(typeof value === "string" && value.length <= 10);
  const parts = /^([MC])(0|[1-9]\d{0,2}|1000),(0|[1-9]\d{0,2}|1000)$/.exec(value);
  check(parts);
  return {
    kind: parts[1] === "M" ? "pointer_move" : "click",
    nx: Number(parts[2]) / 1000,
    ny: Number(parts[3]) / 1000,
  };
}

function parseStep(value: unknown): LivePlanStep {
  const result = stepSchema.safeParse(value);
  check(result.success);
  return result.data;
}

// Only accept plain JSON data, including on adapters which pass a parsed
// object. Never invoke accessors or allow stringify to erase extra fields.
function checkRecord(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !types.isProxy(value));
  const proto = Object.getPrototypeOf(value);
  check(proto === null || proto === Object.prototype);
  for (const key of Reflect.ownKeys(value)) {
    const prop = Object.getOwnPropertyDescriptor(value, key);
    check(typeof key === "string" && prop?.enumerable && prop.value !== undefined);
  }
}

function parsedSteps(args: unknown, realtime: boolean): { key: PlanKey; steps: LivePlanStep[] } {
  checkRecord(args);
  const key = Object.hasOwn(args, "steps") ? "steps" : "path";
  check(Object.keys(args).length === 1 && Object.hasOwn(args, key) && (key === "steps" || realtime));
  const steps = args[key];
  check(Array.isArray(steps) && !types.isProxy(steps) && steps.length >= 1 && steps.length <= MAX_STEPS);
  check(Reflect.ownKeys(steps).length === steps.length + 1);
  const result: LivePlanStep[] = [];
  for (let i = 0; i < steps.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(steps, i);
    check(entry?.enumerable);
    if (key === "path") {
      result.push(parsePoint(entry.value));
      continue;
    }
    checkRecord(entry.value);
    for (const field of Object.values(entry.value)) {
      check(
        typeof field === "string" ? field.length <= MAX_TEXT : typeof field === "number" || typeof field === "boolean",
      );
    }
    result.push(parseStep(entry.value));
  }
  check(Buffer.byteLength(JSON.stringify({ steps: result })) <= MAX_BYTES);
  return { key, steps: result };
}

// A parsed completion loses the original numeric spelling. A delta may
// stop anywhere in 2.500e-1, even though the final value prints as 0.25.
function matchesScalar(token: string, value: unknown) {
  if (typeof value === "boolean") return String(value).startsWith(token);
  if (typeof value !== "number") return false;
  if (String(value).startsWith(token)) return true;
  if (token === "-") return value === 0;
  const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d*))?(?:[eE]([+-]?\d*))?$/.exec(token);
  if (!parts) return false;
  const [, sign, whole = "", fraction, exponent] = parts;
  if (fraction === "" && exponent !== undefined) return false;
  if (Number(token) === value) return true;
  if (value !== 0 && (sign === "-") !== value < 0) return false;

  const digits = whole + (fraction ?? "");
  const start = digits.search(/[1-9]/);
  if (start < 0) return value === 0 || exponent === undefined;
  const [mantissa = "", power] = Math.abs(value).toExponential().split("e");
  if (exponent === undefined)
    return mantissa
      .replace(".", "")
      .padEnd(digits.length - start, "0")
      .startsWith(digits.slice(start));

  // Once "e" arrives, only the exponent can be extended. Account for
  // where the provider put the decimal point and any leading zeros.
  const needed = Number(power) + start + 1 - whole.length;
  if (Number(`${token.split(/[eE]/)[0]}e${needed}`) !== value) return false;
  if (exponent && needed !== 0 && exponent.startsWith("-") !== needed < 0) return false;
  return String(Math.abs(needed)).startsWith(exponent.replace(/^[+-]?0*/, ""));
}

type Position =
  | "root"
  | "steps"
  | "colon"
  | "array"
  | "step"
  | "key"
  | "assign"
  | "value"
  | "fieldEnd"
  | "stepEnd"
  | "arrayEnd"
  | "done";

/** One append-only argument stream per tool call. Discard on cancellation,
 * error or finish. A closed step is a proposal, never authority to act. */
export class LivePlanDecoder {
  private readonly realtime: boolean;
  private planKey?: PlanKey;

  constructor(mode: "standard" | "realtime" = "standard") {
    this.realtime = mode === "realtime";
  }

  private closed = false;
  private raw = "";
  private bytes = 0;
  private highSurrogate = false;
  private position: Position = "root";
  private readonly steps: LivePlanStep[] = [];
  private step: Record<string, unknown> = {};
  private key = "";
  private token = "";
  private reading: "string" | "scalar" | null = null;
  private escape = "";

  push(delta: string): LivePlanStep[] {
    check(!this.closed);
    this.closed = true;
    const emitted = this.append(delta);
    this.closed = false;
    return emitted;
  }

  private append(delta: string) {
    check(typeof delta === "string" && delta.length <= MAX_BYTES);
    if (delta.length) {
      // Buffer.byteLength counts a surrogate pair split by the transport
      // as two replacements (six bytes) instead of one code point (four).
      this.bytes += Buffer.byteLength(delta) - (this.highSurrogate && /^[\uDC00-\uDFFF]/.test(delta) ? 2 : 0);
      check(this.bytes <= MAX_BYTES);
      this.highSurrogate = /[\uD800-\uDBFF]$/.test(delta);
    }
    const start = this.steps.length;
    for (let i = 0; i < delta.length; i++) this.consume(delta.charAt(i));
    if (this.position === "steps") check(this.matchesString("steps") || (this.realtime && this.matchesString("path")));
    if (this.position === "key") check(fields.some((name) => this.matchesString(name)));
    this.raw += delta;
    // Keep the prefix independent of any changes the executor makes.
    return this.steps.slice(start).map((step) => ({ ...step }));
  }

  private consume(c: string) {
    if (this.reading === "string") {
      this.readString(c);
      return;
    }
    const space = c === " " || c === "\r" || c === "\n" || c === "\t";
    if (this.reading === "scalar") {
      if (!space && c !== "," && c !== "}") {
        check(/[0-9.eE+trufals-]/.test(c));
        if (this.token === "0" || this.token === "-0") check(/[eE.]/.test(c));
        this.token += c;
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(this.token);
      } catch {
        check(false);
      }
      this.complete(value);
    }
    if (space) return;
    switch (this.position) {
      case "root":
        check(c === "{");
        this.position = "steps";
        break;
      case "steps":
      case "key":
      case "value":
        if (c === '"') this.reading = "string";
        else {
          check(this.position === "value" && /[tf0-9-]/.test(c));
          this.reading = "scalar";
          this.token = c;
        }
        break;
      case "colon":
      case "assign":
        check(c === ":");
        this.position = this.position === "colon" ? "array" : "value";
        break;
      case "array":
        check(c === "[");
        this.position = "step";
        break;
      case "step":
        if (this.planKey === "path") {
          check(c === '"');
          this.reading = "string";
        } else {
          check(c === "{");
          this.position = "key";
        }
        break;
      case "fieldEnd":
        if (c === ",") this.position = "key";
        else {
          check(c === "}");
          this.steps.push(parseStep(this.step));
          this.step = {};
          this.position = "stepEnd";
        }
        break;
      case "stepEnd":
        if (c === "]") this.position = "arrayEnd";
        else {
          check(c === "," && this.steps.length < MAX_STEPS);
          this.position = "step";
        }
        break;
      case "arrayEnd":
        check(c === "}");
        this.position = "done";
        break;
      case "done":
        check(false);
    }
  }

  private readString(c: string) {
    if (this.escape) {
      if (this.escape === "\\" && c === "u") {
        this.escape += c;
        return;
      }
      if (this.escape === "\\") check(/["\\/bfnrt]/.test(c));
      else {
        check(/[a-f0-9]/i.test(c));
        if (this.escape.length < 5) {
          this.escape += c;
          return;
        }
      }
      this.token += JSON.parse(`"${this.escape}${c}"`);
      this.escape = "";
    } else if (c === "\\") this.escape = c;
    else if (c === '"') this.complete(this.token);
    else {
      check(c >= " ");
      this.token += c;
    }
  }

  private complete(value: unknown) {
    if (this.position === "steps") {
      check(value === "steps" || (this.realtime && value === "path"));
      this.planKey = value;
      this.position = "colon";
    } else if (this.position === "step") {
      this.steps.push(parsePoint(value));
      this.position = "stepEnd";
    } else if (this.position === "key") {
      check(typeof value === "string" && fields.includes(value) && !Object.hasOwn(this.step, value));
      this.key = value;
      this.position = "assign";
    } else {
      this.step[this.key] = value;
      this.position = "fieldEnd";
    }
    this.reading = null;
    this.token = "";
  }

  finish(args: unknown): LivePlanStep[] {
    check(!this.closed);
    this.closed = true;
    // The usual raw completion includes the deltas verbatim. Continue the
    // same parser through the tail, even across escape or exponent splits.
    if (typeof args === "string" && args.startsWith(this.raw)) {
      const remaining = this.append(args.slice(this.raw.length));
      check(this.position === "done");
      return remaining;
    }

    // A re-serialized completion can change whitespace and key order.
    // Check it independently, including duplicate keys in any raw input.
    const { key, steps: final } = this.completion(args);
    if (this.planKey) check(this.planKey === key);
    if (this.position === "steps") check(this.matchesString(key));

    const count = this.steps.length;
    check(isDeepStrictEqual(this.steps, final.slice(0, count)));
    if (this.position === "done" || this.position === "arrayEnd") check(final.length === count);
    else if (this.position !== "stepEnd") this.checkPending(final[count]);
    return final.slice(count);
  }

  private completion(args: unknown): { key: PlanKey; steps: LivePlanStep[] } {
    if (typeof args !== "string") return parsedSteps(args, this.realtime);
    const decoder = new LivePlanDecoder(this.realtime ? "realtime" : "standard");
    const steps = decoder.finish(args);
    check(decoder.planKey);
    return { key: decoder.planKey, steps };
  }

  // A provider can omit the last deltas. Check any unfinished step
  // against the full final arguments, independent of field order.
  private checkPending(step: LivePlanStep | undefined) {
    check(step);
    if (this.planKey === "path") {
      check(step.kind === "pointer_move" || step.kind === "click");
      // Each normalized point has exactly one accepted spelling.
      const op = step.kind === "pointer_move" ? "M" : "C";
      check(this.matchesString(`${op + Math.round(step.nx * 1000)},${Math.round(step.ny * 1000)}`));
      return;
    }
    const next: Record<string, unknown> = step;
    for (const [key, value] of Object.entries(this.step)) check(next[key] === value);
    if (this.position === "key")
      check(Object.keys(next).some((key) => !Object.hasOwn(this.step, key) && this.matchesString(key)));
    if (this.position === "assign" || this.position === "value") {
      check(Object.hasOwn(next, this.key));
      const value = next[this.key];
      if (this.reading === "string") check(typeof value === "string" && this.matchesString(value));
      if (this.reading === "scalar") check(matchesScalar(this.token, value));
    }
  }

  private matchesString(value: string) {
    if (!value.startsWith(this.token)) return false;
    if (!this.escape) return true;
    const next = value.charAt(this.token.length);
    if (!next) return false;
    if (this.escape === "\\") return true;
    return next.charCodeAt(0).toString(16).padStart(4, "0").startsWith(this.escape.slice(2).toLowerCase());
  }
}
