import { describe, expect, it } from "vitest";
import { buildElicitationContent, parseElicitationForm } from "./elicitation.ts";

describe("ACP / MCP elicitation form parsing and response encoding", () => {
  it("parses titled oneOf single-select, titled array multi-select, and pairs companion Other fields", () => {
    const schema = {
      type: "object",
      properties: {
        q0: {
          type: "string",
          title: "Agent / 模型 / 思考档位 / Fast 的记忆作用域偏好?",
          oneOf: [
            { const: "workspace", title: "(Recommended) 按工作区记住", description: "不同仓库互不干扰" },
            { const: "global", title: "全局共享记忆", description: "所有工作区共用同一套偏好" },
          ],
        },
        q0_other: {
          type: "string",
          title: "Other",
        },
        q1: {
          type: "array",
          title: "需要同步哪些配置项?",
          items: {
            anyOf: [
              { const: "model", title: "模型" },
              { const: "effort", title: "思考档位" },
              { const: "fast", title: "Fast 开关" },
            ],
          },
        },
        q1_other: {
          type: "string",
          title: "Other",
        },
        q2: {
          type: "string",
          title: "新建 Agent 页草稿保留策略?",
          oneOf: [
            { const: "persist", title: "保留文本与附件" },
            { const: "text_only", title: "仅保留文本" },
          ],
        },
        q2_other: {
          type: "string",
          title: "Other",
        },
      },
      required: ["q0"],
    };

    const { questions, fields } = parseElicitationForm(schema, { header: null, message: "Please answer" });
    expect(questions).toHaveLength(3);

    expect(questions[0]).toEqual({
      id: "q0",
      header: null,
      prompt: "Agent / 模型 / 思考档位 / Fast 的记忆作用域偏好?",
      options: [
        { label: "(Recommended) 按工作区记住", description: "不同仓库互不干扰" },
        { label: "全局共享记忆", description: "所有工作区共用同一套偏好" },
      ],
      multiSelect: false,
      allowOther: true,
      fieldKind: "choice",
      required: true,
    });

    expect(questions[1]).toEqual({
      id: "q1",
      header: null,
      prompt: "需要同步哪些配置项?",
      options: [
        { label: "模型", description: null },
        { label: "思考档位", description: null },
        { label: "Fast 开关", description: null },
      ],
      multiSelect: true,
      allowOther: true,
      fieldKind: "choice",
      required: false,
    });

    expect(questions[2]?.allowOther).toBe(true);
    expect(questions[2]?.options).toHaveLength(2);

    // Encode: q0 picks a titled option -> const; q1 picks two options + custom text; q2 types custom text only.
    const content = buildElicitationContent(fields, {
      q0: ["(Recommended) 按工作区记住"],
      q1: ["模型", "Fast 开关", "权限档位"],
      q2: ["按会话超时自动清理"],
    });
    expect(content).toEqual({
      q0: "workspace",
      q1: ["model", "fast"],
      q1_other: "权限档位",
      q2_other: "按会话超时自动清理",
    });
  });

  it("strips a redundant sentinel Other option while preserving its const value on submission", () => {
    const schema = {
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Deploy target",
          oneOf: [
            { const: "staging", title: "Staging" },
            { const: "prod", title: "Production" },
            { const: "__other__", title: "Other" },
          ],
        },
        env_other: {
          type: "string",
          title: "Other",
        },
      },
      required: ["env"],
    };

    const { questions, fields } = parseElicitationForm(schema, { header: null, message: "Deploy" });
    expect(questions).toHaveLength(1);
    expect(questions[0]?.options.map((o) => o.label)).toEqual(["Staging", "Production"]);
    expect(questions[0]?.allowOther).toBe(true);

    expect(buildElicitationContent(fields, { env: ["Canary EU"] })).toEqual({
      env: "__other__",
      env_other: "Canary EU",
    });
    expect(buildElicitationContent(fields, { env: ["Staging"] })).toEqual({
      env: "staging",
    });
  });

  it("handles untitled multi-select items.enum, booleans, numbers, secrets, and distinct descriptions", () => {
    const schema = {
      type: "object",
      properties: {
        tags: {
          type: "array",
          title: "Tags",
          description: "Choose one or more labels",
          items: { type: "string", enum: ["alpha", "beta", "gamma"] },
        },
        retries: { type: "integer", title: "Retry count" },
        dryRun: { type: "boolean", title: "Dry run" },
        apiToken: { type: "string", title: "API Token", format: "password" },
      },
      required: ["tags", "apiToken"],
    };

    const { questions, fields } = parseElicitationForm(schema, { header: "deploy-mcp", message: "Configure" });
    expect(
      questions.map((q) => ({ id: q.id, fieldKind: q.fieldKind, multiSelect: q.multiSelect, required: q.required })),
    ).toEqual([
      { id: "tags", fieldKind: "choice", multiSelect: true, required: true },
      { id: "retries", fieldKind: "number", multiSelect: false, required: false },
      { id: "dryRun", fieldKind: "boolean", multiSelect: false, required: false },
      { id: "apiToken", fieldKind: "secret", multiSelect: false, required: true },
    ]);
    expect(questions[0]?.description).toBe("Choose one or more labels");

    expect(
      buildElicitationContent(fields, {
        tags: ["alpha", "gamma"],
        retries: ["3"],
        dryRun: ["true"],
        apiToken: ["tok_secret"],
      }),
    ).toEqual({
      tags: ["alpha", "gamma"],
      retries: 3,
      dryRun: true,
      apiToken: "tok_secret",
    });
  });

  it("classifies true secrets without false positives on benign *_key identifiers and rejects non-numeric number inputs", () => {
    const benignKeys = ["primary_key", "foreign_key", "sort_key", "hotkey", "shortcut_key", "cache_key"];
    const secretKeys = [
      "api_key",
      "apikey",
      "secret_key",
      "access_key",
      "private_key",
      "auth_key",
      "signing_key",
      "token",
      "password",
      "passwd",
      "secret",
      "credential",
      "bearer",
      "cookie",
      "authorization",
    ];
    const properties: Record<string, { type: string; title: string }> = {
      count: { type: "integer", title: "Count" },
      ratio: { type: "number", title: "Ratio" },
    };
    for (const key of [...benignKeys, ...secretKeys]) {
      properties[key] = { type: "string", title: key };
    }

    const { questions, fields } = parseElicitationForm(
      { type: "object", properties },
      { header: null, message: "Settings" },
    );
    const kindById = Object.fromEntries(questions.map((q) => [q.id, q.fieldKind]));

    for (const key of benignKeys) {
      expect(kindById[key], `expected ${key} to be text`).toBe("text");
    }
    for (const key of secretKeys) {
      expect(kindById[key], `expected ${key} to be secret`).toBe("secret");
    }

    // Non-numeric strings and non-integer floats for integer fields must not leak as raw strings.
    expect(buildElicitationContent(fields, { count: ["not-a-number"], ratio: ["NaN"] })).toEqual({});
    expect(buildElicitationContent(fields, { count: ["3.5"], ratio: ["Infinity"] })).toEqual({});
    expect(buildElicitationContent(fields, { count: ["7"], ratio: ["2.5"] })).toEqual({ count: 7, ratio: 2.5 });
  });
});
