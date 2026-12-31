import { describe, expect, it } from "vitest";
import { LivePlanDecoder, type LivePlanStep, livePlanTool, realtimePlanTool } from "./live-plan.ts";

const move = { kind: "pointer_move", nx: 0.25, ny: 0.75 } as const;
const wheel = { kind: "wheel", nx: 1, ny: 0, dx: -600, dy: 600 } as const;
const button = { kind: "click_control", role: "menuButton", name: "文件" } as const;
const wait = { kind: "wait_control", role: "tab", name: "项目", selected: false, timeoutMs: 5000 } as const;
const text = { kind: "text", text: '你好 👩‍💻 ]}, {"kind":"click"} \\" } [' } as const;
const tab = { kind: "key_press", key: "Tab" } as const;
const steps: LivePlanStep[] = [move, wheel, { kind: "click", nx: 1, ny: 0 }, button, wait, text, tab, tab];
const start = '{"steps":[';
const first = start + JSON.stringify(move);

describe("Realtime pointer paths", () => {
  const plan = { path: ["M250,750", "M0,1000", "C0,1000"] };
  const expected = [move, { kind: "pointer_move", nx: 0, ny: 1 }, { kind: "click", nx: 0, ny: 1 }];
  const startPath = '{"path":["M250,750"';
  const decoder = () => new LivePlanDecoder("realtime");

  it("keeps Standard object-only and accepts its original shape in Realtime", () => {
    expect(livePlanTool.inputSchema.properties).not.toHaveProperty("path");
    expect(realtimePlanTool.inputSchema.properties.steps).toEqual(livePlanTool.inputSchema.properties.steps);
    expect(realtimePlanTool.inputSchema.properties.path).toMatchObject({ minItems: 1, maxItems: 8 });
    expect(decoder().finish({ steps })).toEqual(steps);
    expect(() => new LivePlanDecoder().finish(plan)).toThrow();
    expect(() => new LivePlanDecoder().push(startPath)).toThrow();
  });

  it("seals only at a closing quote and preserves identical actions", () => {
    const d = decoder();
    expect(d.push(startPath.slice(0, -1))).toEqual([]);
    expect(d.push('"')).toEqual([move]);
    expect(d.push(',"M250,750","C0,1000"')).toEqual([move, expected[2]]);
    expect(d.finish({ path: ["M250,750", "M250,750", "C0,1000"] })).toEqual([]);
  });

  it("matches every escaped prefix against a raw or parsed completion", () => {
    const raw = JSON.stringify(plan).replace("path", "p\\u0061th").replace("M250", "\\u004d25\\u0030");
    for (const args of [raw, JSON.stringify(plan, null, 2), plan]) {
      for (let cut = 0; cut <= raw.length; cut++) {
        const d = decoder();
        expect([...d.push(raw.slice(0, cut)), ...d.finish(args)]).toEqual(expected);
      }
    }
  });

  it.each(
    [
      [],
      ["m1,2"],
      ["M-1,2"],
      ["M0,1001"],
      ["M1001,0"],
      ["M00,1"],
      ["C1,01"],
      ["M.5,2"],
      ["M0,1 "],
      ["M0,0\n"],
      ["M0,0,C0,0"],
      ["X0,1"],
      ["M0,0", move],
      [null],
      [1],
      [["M0,0"]],
      Array(9).fill("M0,0"),
    ].map((path) => ({ path })),
  )("rejects malformed coordinates or counts %#", (args) => {
    expect(() => decoder().finish(args)).toThrow();
    expect(() => decoder().finish(JSON.stringify(args))).toThrow();
  });

  it("never reads an accessor or permits duplicate or mixed arrays", () => {
    const get = () => {
      throw new Error("accessor");
    };
    const path = Object.defineProperty(["M250,750"], "0", { get });
    expect(() => decoder().finish({ path })).toThrow(/^Invalid or inconsistent/);
    expect(() => decoder().finish({ ...plan, steps })).toThrow();
    expect(() => decoder().finish(`${startPath}],"path":["C0,1"]}`)).toThrow();
    expect(() => decoder().finish(`${startPath}],"steps":[]}`)).toThrow();
    expect(() => decoder().push(`${startPath},${JSON.stringify(move)}`)).toThrow();
  });

  it.each([
    ['{"pa', { steps: [move] }],
    ['{"st', plan],
    [first, plan],
    [startPath, { steps: [move] }],
    [startPath, { path: ["C250,750"] }],
    [`${startPath},"M1`, plan],
    [`${startPath},"M0,\\u0032`, plan],
    [`${startPath},"C`, plan],
    [`${startPath}]`, plan],
  ] as const)("rejects changed representation, prefix or suffix %#", (prefix, args) => {
    for (const final of [args, JSON.stringify(args)]) {
      const d = decoder();
      d.push(prefix);
      expect(() => d.finish(final)).toThrow();
    }
  });
});

describe("computer_plan", () => {
  it("offers one flat step shape with a kind and a bounded steps array", () => {
    expect(livePlanTool.name).toBe("computer_plan");
    expect(livePlanTool.inputSchema).toMatchObject({
      type: "object",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            required: ["kind"],
            properties: { kind: { enum: [...new Set(steps.map(({ kind }) => kind))] } },
          },
        },
      },
    });
    expect(JSON.stringify(livePlanTool.inputSchema)).not.toMatch(/"(?:oneOf|anyOf|additionalProperties|\$ref|const)"/);
  });

  it("yields a step at its own closing brace, including consecutive identical steps", () => {
    const decoder = new LivePlanDecoder();
    expect(decoder.push(' \t{\n"steps" : [')).toEqual([]);
    for (const [i, step] of steps.entries()) {
      const body = (i ? "," : "") + JSON.stringify(step);
      for (const c of body.slice(0, -1).split("")) expect(decoder.push(c)).toEqual([]);
      expect(decoder.push("}")).toEqual([step]);
      expect(decoder.push("")).toEqual([]);
    }
    expect(decoder.push(" ]\r\n} \t")).toEqual([]);
    expect(decoder.finish({ steps })).toEqual([]);
    expect(() => decoder.finish({ steps })).toThrow();
    expect(() => decoder.push("")).toThrow();
  });

  it("yields multiple newly closed steps in one delta and only the remaining suffix at finish", () => {
    const decoder = new LivePlanDecoder();
    expect(decoder.push(`${first},${JSON.stringify(wheel)},{"ki`)).toEqual([move, wheel]);
    expect(decoder.finish({ steps })).toEqual(steps.slice(2));
  });

  it("accepts every cut, including inside decoded keys, strings, escapes, booleans and numbers", () => {
    const raw = JSON.stringify({ steps }, null, 2)
      .replace('"steps"', '"st\\u0065ps"')
      .replace('"kind"', '"\\u006bind"')
      .replace("你好", "\\u4F60好")
      .replace("👩", "\\uD83D\\uDC69");
    const args = JSON.parse(raw);
    for (let cut = 0; cut <= raw.length; cut++) {
      const decoder = new LivePlanDecoder();
      const emitted = decoder.push(raw.slice(0, cut));
      expect([...emitted, ...decoder.finish(args)]).toEqual(steps);
    }
  });

  it("handles raw and parsed finish-only arguments without coercion or field ordering requirements", () => {
    const plan = {
      steps: [
        { kind: "wait_control", role: "button", name: "打开" },
        { kind: "key_press", key: "ArrowDown" },
      ],
    };
    expect(new LivePlanDecoder().finish(plan)).toEqual(plan.steps);
    expect(new LivePlanDecoder().finish(JSON.stringify(plan))).toEqual(plan.steps);
    const decoder = new LivePlanDecoder();
    const emitted = decoder.push('{"steps":[{"ny":7.5e-1,"nx":0.250,"kind":"pointer_move"}');
    expect(emitted).toEqual([move]);
    Object.assign(emitted[0] ?? {}, { nx: 0.9 });
    expect(decoder.finish(JSON.stringify({ steps: [move, tab] }))).toEqual([tab]);
  });

  it("accepts valid numeric spellings split at any position", () => {
    const raw = '{"steps":[{"nx":2.500e-1,"kind":"pointer_move","ny":75E-02}]}';
    for (let cut = 0; cut <= raw.length; cut++) {
      for (const args of [raw, { steps: [move] }]) {
        const decoder = new LivePlanDecoder();
        const emitted = decoder.push(raw.slice(0, cut));
        expect([...emitted, ...decoder.finish(args)]).toEqual([move]);
      }
    }
  });

  it("counts UTF-8 bytes including whitespace, even across split surrogate pairs", () => {
    const raw = JSON.stringify({ steps: [text] });
    const atLimit = raw.padStart(16 * 1024 - Buffer.byteLength(raw) + raw.length);
    const cut = atLimit.indexOf("👩") + 1;
    const decoder = new LivePlanDecoder();
    expect(decoder.push(atLimit.slice(0, cut))).toEqual([]);
    expect(decoder.push("")).toEqual([]);
    expect(decoder.push(atLimit.slice(cut))).toEqual([text]);
    expect(() => decoder.push(" ")).toThrow();
    expect(new LivePlanDecoder().finish(atLimit)).toEqual([text]);
    expect(() => new LivePlanDecoder().finish(` ${atLimit}`)).toThrow();
    expect(() => new LivePlanDecoder().push("汉".repeat(6000))).toThrow();
  });

  it("refuses a ninth step before a new object can start", () => {
    const decoder = new LivePlanDecoder();
    expect(decoder.push(JSON.stringify({ steps }).slice(0, -2))).toEqual(steps);
    expect(() => decoder.push(",")).toThrow();
    expect(() => new LivePlanDecoder().finish({ steps: [...steps, tab] })).toThrow();
  });

  it.each([
    "[]",
    "stale",
    '{"str',
    '{"steps":[{"invalid',
    '{"steps":[{"nx":00',
    ' {"plan"',
    '{"steps":{',
    '{"steps":[null',
    '{"steps":[[',
    '{"steps":[]',
    '{"steps":[{}',
    '{"steps":[,',
    '{"steps": [ {"other"',
    '{"steps":[{"kind":{',
    '{"steps":[{"kind":"text","text":"\\x',
    '{"steps":[{"kind":"text","text":"\\u00G',
    '{"steps":[{"kind":"text","text":"\n',
    '{"steps":[{"nx":1e,',
    '{"steps":[{"nx":01,',
    '{"steps":[{"kind":"text","text":"x",}',
    `${first},]`,
    `${first}${JSON.stringify(move)}`,
    `${first}],"extra":true}`,
    `${first}]} trailing`,
    `${first}]}\u00a0`,
  ])("rejects a malformed fragment %j and permanently retires the call", (fragment) => {
    const decoder = new LivePlanDecoder();
    expect(() => decoder.push(fragment)).toThrow();
    expect(() => decoder.push(first)).toThrow();
    expect(() => decoder.finish({ steps: [move] })).toThrow();
  });

  it.each([
    "",
    " ",
    first,
    `${first},`,
    `${first}]`,
    `${first}]}{}`,
    `${first}],"steps":[${JSON.stringify(move)}]}`,
    '{"steps":[{"kind":"text","kind":"text","text":"hello"}]}',
    '{"steps":[{"kind":"text","k\\u0069nd":"text","text":"hello"}]}',
    '{"steps":[{"nx":0.2,"ny":0.3,"kind":"pointer_move","nx":0.4}]}',
    '{"steps":[{"kind":"click","nx":0,"ny":0,"__proto__":{"button":"right"}}]}',
  ])("refuses truncated or duplicate raw arguments %j", (raw) => {
    expect(() => new LivePlanDecoder().finish(raw)).toThrow();
  });

  it("rejects a changed final and never leaks or replays the rejected arguments", () => {
    const decoder = new LivePlanDecoder();
    expect(decoder.push(first)).toEqual([move]);
    const changed = { steps: [{ kind: "text", text: "private message" }] };
    expect(() => decoder.finish(changed)).toThrow(/^Invalid or inconsistent computer_plan arguments$/);
    expect(() => decoder.finish({ steps: [move] })).toThrow();
    expect(() => decoder.push("]}")).toThrow();
  });

  it("checks decoded duplicate keys across chunks before emitting anything", () => {
    const decoder = new LivePlanDecoder();
    expect(decoder.push('{"steps":[{"kind":"pointer_move","nx":0.5,"ny":0.5,"n\\u0')).toEqual([]);
    expect(() => decoder.push('078":0.2}]}')).toThrow();
  });

  it.each([
    null,
    [],
    { steps: [] },
    { steps: move },
    { steps: [move], frame: 1 },
    { other: { steps: [move] } },
    { steps: [null] },
    { steps: new Array(2) },
    { steps: [[move]] },
    { steps: [move], extra: undefined },
    { steps: [{ ...wait, selected: undefined }] },
    { steps: [Object.create(move)] },
    { steps: [{ ...move, [Symbol("extra")]: 1 }] },
    { steps: [new Proxy(move, {})] },
    { steps: [JSON.parse('{"kind":"key_press","key":"Tab","__proto__":null}')] },
  ])("rejects invalid or non-JSON parsed arguments %#", (args) => {
    expect(() => new LivePlanDecoder().finish(args)).toThrow();
  });

  it("never runs accessor or serialization hooks from a parsed argument", () => {
    let invoked = false;
    const hook = () => {
      invoked = true;
      return move;
    };
    const item = Object.defineProperty({ ...move }, "kind", { get: hook });
    const list = Object.defineProperty([move], "0", { get: hook });
    for (const args of [{ steps: [item] }, { steps: list }, { steps: [move], toJSON: hook }])
      expect(() => new LivePlanDecoder().finish(args)).toThrow();
    expect(invoked).toBe(false);
  });

  it.each([
    { kind: "drag" },
    { kind: "hotkey", keys: ["ctrl", "w"] },
    { ...move, nx: -1 },
    { ...move, ny: 1.0001 },
    { ...move, nx: NaN },
    { ...move, nx: Infinity },
    { ...move, ny: "0.5" },
    { ...move, geometryEpoch: 2 },
    { ...move, kind: "click", button: "right" },
    { ...move, kind: "click", clickCount: 2 },
    { ...wheel, dx: -601 },
    { ...wheel, dy: 600.01 },
    { ...move, kind: "wheel", dy: 5 },
    { ...wait, selected: 1 },
    { ...wait, timeoutMs: 0 },
    { ...wait, timeoutMs: 0.5 },
    { ...wait, timeoutMs: 5001 },
    { ...button, role: "" },
    { ...button, name: " " },
    { ...button, name: "a".repeat(65) },
    { ...button, name: "https://example.com" },
    { ...button, token: "native" },
    { ...button, selected: false },
    { ...text, text: "" },
    { ...text, text: "x".repeat(257) },
    { ...text, text: "hello\n" },
    { ...text, text: "x\u0000y" },
    { ...text, text: "\ud800" },
    { ...tab, key: "Enter" },
    { ...tab, key: "Delete" },
    { ...tab, key: "Ctrl+Tab" },
    { ...tab, modifiers: ["meta"] },
  ])("refuses an unsafe, malformed or ambiguous step %# in both paths", (step) => {
    const plan = { steps: [step] };
    expect(() => new LivePlanDecoder().finish(plan)).toThrow();
    expect(() => new LivePlanDecoder().push(JSON.stringify(plan))).toThrow();
  });

  it.each([
    [first, [wheel]],
    [first, [tab, move]],
    [`${first},${JSON.stringify(wheel)}`, [move]],
    [`${first}]`, [move, tab]],
    [`${first}]}`, [move, tab]],
    [`${first},`, [move]],
    [`${first},{"kind":"tex`, [move, tab]],
    [`${first},{"kind":"text",`, [move, tab]],
    [`${first},{"key":"Ta`, [move, { kind: "key_press", key: "Home" }]],
    ['{"wrong', [move]],
    ['{"steps":[{"nx":0.9', [move]],
    ['{"steps":[{"nx":2.5e+', [move]],
    ['{"steps":[{"nx":2.5e-2', [move]],
    ['{"steps":[{"nx":2.e', [move]],
    ['{"steps":[{"kind":"text","text":"\\u01', [text]],
    ['{"steps":[{"kind":"key_press","key":"Tab",', [tab]],
  ] as const)("rejects final prefix changes %#", (prefix, final) => {
    for (const args of [{ steps: final }, JSON.stringify({ steps: final })]) {
      const decoder = new LivePlanDecoder();
      expect(() => {
        decoder.push(prefix);
        decoder.finish(args);
      }).toThrow();
    }
  });
});
