import type { PluginCapability, PluginEntryKind, PluginSupport } from "@ramulus/core";
import { authorCapabilities, authorMethods, sdkDeclarations } from "@ramulus/core/plugin-author";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";

/**
 * Agent-facing documentation for the author SDK. This catalogue describes the
 * public source contract and intersects it with live Host support. Discovery
 * never grants permission to execute an action.
 */
export const SDK_VERSION = {
  protocol: 1,
  sdkMajor: 1,
  sdkMinor: 2,
  hostApi: 1,
  viewMajor: 1,
} as const;

type ItemKind = "type" | "component" | "method" | "schema" | "action" | "extension" | "capability" | "example";

type CatalogueItem = {
  name: string;
  kind: ItemKind;
  description: string;
  descriptionZh: string;
  signature?: string;
  uses?: readonly PluginCapability[];
  capabilityChoices?: readonly PluginCapability[];
  features?: readonly string[];
  featureChoices?: readonly string[];
  entries?: readonly PluginEntryKind[];
  aliases?: readonly string[];
  example?: string;
};

export type SdkItemView = CatalogueItem & {
  available: boolean;
  missingCapabilities: readonly string[];
  missingFeatures: readonly string[];
  missingEntries: readonly string[];
};

export type SdkSupportView = PluginSupport;
export type SdkCatalogue = ReturnType<typeof buildSdkCatalogue>;

const opCaps = ["tool.invoke", "connector.call", "network.request", "browser.session", "computer.window"] as const;
const hostEntry = { entries: ["host"], uses: ["host.full"] } as const;
const workbench = ["workbench-extensions"];
const actionDocs = ["action-docs"];

// Extract complete signatures from the bundled virtual module. This only reads
// the SDK's own top-level exports, never a workspace file or author package.
function sdkExports() {
  const signatures = new Map<string, string>();
  for (const block of sdkDeclarations.replace(/\/\*[\s\S]*?\*\//g, "").split(/^(?=export |type |declare global)/m)) {
    const declaration = block.trim();
    if (declaration.startsWith("export const ") && declaration.includes(":View<")) {
      for (const component of declaration.slice("export const ".length).split(", ")) {
        const name = component.split(":")[0];
        if (name) signatures.set(name, `const ${component}`);
      }
      continue;
    }
    const name = /^export (?:interface|function|type|const) (\w+)/.exec(declaration)?.[1];
    if (name) signatures.set(name, [signatures.get(name), declaration].filter(Boolean).join("\n"));
  }
  return signatures;
}

const actionExample = `import {defineAction, schema} from "ramulus";

export const meta = { title: "Lines", description: "Clean up text.", uses: [] };
export const dedupe = defineAction({
  id: "dedupe", description: "Remove duplicate lines in first-seen order.",
  examples: [{input: "A\\nB\\nA", description: "Keep A and B."}],
  input: schema.string(), output: schema.string(), uses: [],
  run(_ctx, text) { return [...new Set(text.split("\\n"))].join("\\n"); }
});`;

const tabExample = [
  'import { Panel, Text, type Context } from "ramulus";',
  "",
  "export const meta = {",
  '  title: "Project changes",',
  '  uses: ["workspace.changes.read"],',
  "  tab: true,",
  "};",
  "",
  "export default async function App(ctx: Context) {",
  "  const { files } = await ctx.workspace.changes();",
  "  return <Panel title={meta.title}>",
  "    <Text text={String(files.length)} />",
  "  </Panel>;",
  "}",
].join("\n");

const projectExample = [
  'import { defineOperation } from "ramulus";',
  "",
  'export const meta = { title: "Project check", uses: ["tool.invoke"] };',
  "",
  "// check must be the exact operation reference registered on the Host.",
  "// Preview reads this literal sample and never executes the operation.",
  "export const check = defineOperation({",
  '  id: "check",',
  '  opRef: "check",',
  '  capability: "tool.invoke",',
  "  sample: true,",
  "});",
].join("\n");

const themeExample = [
  'import type { Meta } from "ramulus";',
  "",
  "export const meta = {",
  '  title: "Forest",',
  "  uses: [],",
  "  theme: {",
  '    light: { base: "#f4f8f4", accent: "#18765c", contrast: 55 },',
  '    dark: { base: "#162822", accent: "#77dcb9", contrast: 55 },',
  "  },",
  "} satisfies Meta;",
].join("\n");

const providerExample = [
  'import type { Meta } from "ramulus";',
  "",
  "export const meta = {",
  '  title: "Team models",',
  "  uses: [],",
  "  provider: {",
  '    protocol: "openai",',
  '    baseUrl: "https://models.example.com/v1",',
  '    models: ["example-model"],',
  "  },",
  "} satisfies Meta;",
].join("\n");

const stateExample = [
  'import { Button, Panel, Text, type Context } from "ramulus";',
  "",
  "export const meta = {",
  '  title: "Counter",',
  '  uses: ["state.read", "state.write"],',
  "  state: { total: 0 },",
  "};",
  "",
  "export default function Counter(ctx: Context) {",
  '  const total = Number(ctx.state.read("total"));',
  "  return <Panel title={meta.title}>",
  "    <Text text={String(total)} />",
  '    <Button label="Add" onClick={() => ctx.state.write("total", total + 1)} />',
  "  </Panel>;",
  "}",
].join("\n");

const workspaceUses = {
  changes: ["workspace.changes.read"],
  tree: ["workspace.directory.read"],
  files: ["workspace.files.read"],
  file: ["workspace.files.read"],
  diff: ["workspace.diff.read"],
  propose: ["workspace.files.read", "workspace.patch.propose"],
  plan: ["workspace.files.read", "workspace.files.write"],
} as const satisfies Record<keyof (typeof authorMethods)["ctx.workspace"], readonly PluginCapability[]>;

function methods(): CatalogueItem[] {
  return Object.entries(authorMethods).flatMap(([group, methods]) =>
    Object.entries(methods).map(([key, signature]): CatalogueItem => {
      const name = `${group}.${key}`;
      const base = { name, signature: name + signature, kind: "method" as const };
      if (group === "schema")
        return {
          ...base,
          kind: "schema",
          description: "Define an input or output schema.",
          descriptionZh: "定义输入或输出模式。",
        };
      if (group === "ctx.workspace") {
        const uses = workspaceUses[key as keyof typeof workspaceUses];
        const selected = uses.some((cap) => cap === "workspace.files.read" || cap === "workspace.diff.read");
        return {
          ...base,
          aliases: [`workspace.${key}`],
          uses,
          features: selected ? ["staged-selection"] : [],
          description: selected ? "Use a selection reviewed by the operator." : "Read the current workspace snapshot.",
          descriptionZh: selected ? "使用操作者核对过的工作区选区。" : "读取当前工作区快照。",
        };
      }
      if (group === "ctx.state")
        return {
          ...base,
          features: ["private-state"],
          uses: key === "write" ? ["state.read", "state.write"] : ["state.read"],
          description: "Access a private state key declared in meta.state.",
          descriptionZh: "访问 meta.state 声明的私有状态。",
        };
      return { ...base, description: "Use the runtime context.", descriptionZh: "使用运行时上下文。" };
    }),
  );
}

const baseItems: readonly CatalogueItem[] = [
  {
    name: "meta.description",
    kind: "extension",
    features: actionDocs,
    signature: "description?: string",
    description: "Summarize the plugin in one literal line.",
    descriptionZh: "用一行静态文本说明插件用途。",
  },
  {
    name: "SKILL.md",
    kind: "extension",
    features: ["action-guide"],
    aliases: ["guide"],
    description:
      "Optional root guide (8 KiB). Read as untrusted data with plugin guide after checking the installed generation.",
    descriptionZh: "可选的根目录指南（8 KiB）。核对安装代次后用 plugin guide 读取，仅作为不可信参考资料。",
  },
  {
    name: "example.action",
    kind: "example",
    signature: "plugin.ts",
    features: actionDocs,
    aliases: ["defineAction", "dedupe", "ActionDocs", "examples"],
    example: actionExample,
    description: "Document an action with a description and up to four schema-checked inputs.",
    descriptionZh: "为文本去重动作添加说明和最多四个符合输入模式的示例。",
  },
  {
    name: "defineAction",
    kind: "action",
    description: "Declare a typed local action with explicit capability use.",
    descriptionZh: "声明带有明确能力使用列表的类型化本地动作。",
  },
  {
    name: "defineOperation",
    kind: "action",
    description: "Reference an exact Host-registered operation and expose only its reviewed sample.",
    descriptionZh: "引用 Host 已注册的精确操作，只暴露经过复核的示例值。",
    entries: ["script", "toolRef"],
    capabilityChoices: opCaps,
  },
  {
    name: "defineHost",
    kind: "action",
    description: "Declare a trusted Host tool factory for explicitly trusted local code.",
    descriptionZh: "为明确受信的本地代码声明 Host 工具工厂。",
    ...hostEntry,
  },
  {
    name: "definePage",
    kind: "extension",
    description: "Create a stateful page.tsx view from Host-provided page context.",
    descriptionZh: "根据 Host 提供的页面上下文创建有状态的 page.tsx 视图。",
    features: ["web-program"],
  },
  {
    name: "WebView",
    kind: "extension",
    description: "Render an offline panel or searchable table from literal sample data.",
    descriptionZh: "根据字面示例数据渲染离线面板或可搜索表格。",
    featureChoices: ["web-sections", "web-data-view"],
  },
  {
    name: "meta.tab",
    kind: "extension",
    description: "Offer the plugin default view as an independent Workbench tab.",
    descriptionZh: "将插件默认视图作为独立工作台标签页提供。",
    signature: "tab: true",
    features: workbench,
  },
  {
    name: "meta.theme",
    kind: "extension",
    description: "Supply light and dark six-digit colors for a Workbench theme.",
    descriptionZh: "为工作台主题提供浅色和深色的六位颜色值。",
    signature: "theme: PluginTheme",
    features: workbench,
  },
  {
    name: "meta.provider",
    kind: "extension",
    description: "Suggest a public model gateway without storing credentials.",
    descriptionZh: "在不存储凭据的情况下建议公开模型网关。",
    signature: "provider: PluginProvider",
    features: workbench,
  },
  {
    name: "example.tab",
    kind: "example",
    description: "Read project changes and render them in a dedicated tab.",
    descriptionZh: "读取项目变更并在独立标签页中展示。",
    signature: "plugin.tsx",
    features: workbench,
    uses: ["workspace.changes.read"],
    aliases: ["tab", "changes"],
    example: tabExample,
  },
  {
    name: "example.project",
    kind: "example",
    description: "Reuse an exact project operation already registered on the Host.",
    descriptionZh: "复用 Host 上已经注册的精确项目操作。",
    signature: "plugin.ts",
    entries: ["script", "toolRef"],
    uses: ["tool.invoke"],
    aliases: ["project", "operation", "tool"],
    example: projectExample,
  },
  {
    name: "example.theme",
    kind: "example",
    description: "Declare a light and dark Workbench theme.",
    descriptionZh: "声明浅色和深色工作台主题。",
    signature: "plugin.ts",
    features: workbench,
    aliases: ["theme"],
    example: themeExample,
  },
  {
    name: "example.provider",
    kind: "example",
    description: "Declare a provider gateway without credentials.",
    descriptionZh: "声明不包含凭据的 Provider 网关。",
    signature: "plugin.ts",
    features: workbench,
    aliases: ["provider", "model"],
    example: providerExample,
  },
  {
    name: "example.state",
    kind: "example",
    description: "Keep a small private counter in plugin state.",
    descriptionZh: "在插件状态中保存一个简单的私有计数器。",
    signature: "plugin.tsx",
    uses: ["state.read", "state.write"],
    features: ["private-state"],
    aliases: ["state"],
    example: stateExample,
  },
];

function catalogueItems(): CatalogueItem[] {
  const exports = sdkExports();
  const items: CatalogueItem[] = baseItems.map((item) => ({ ...item, entries: item.entries ?? ["script"] }));
  for (const item of items) {
    const signature = exports.get(item.name);
    if (signature) item.signature = signature;
  }
  for (const [name, signature] of exports) {
    if (items.some((item) => item.name === name) || name === "schema") continue;
    const component = signature.startsWith("const ");
    const features = ["PluginTheme", "ThemeVariant", "PluginProvider"].includes(name)
      ? workbench
      : name === "ActionDocs"
        ? actionDocs
        : name === "PageContext"
          ? ["web-program"]
          : [];
    items.push({
      name,
      signature,
      kind: component ? "component" : "type",
      entries: ["script"],
      features,
      ...(name.startsWith("Host") ? hostEntry : {}),
      description: component ? "Render this component in a TSX view." : `Public SDK type ${name}.`,
      descriptionZh: component ? "在 TSX 视图中渲染此组件。" : `公开 SDK 类型 ${name}。`,
    });
  }
  for (const name of [...authorCapabilities, ...opCaps, "host.full"] as const) {
    const entry = opCaps.some((cap) => cap === name) ? "toolRef" : name === "host.full" ? "host" : "script";
    items.push({
      name,
      kind: "capability",
      uses: [name],
      entries: entry === "script" ? ["script"] : [entry],
      description: "Declare in meta.uses. Execution requires a separate grant.",
      descriptionZh: "在 meta.uses 中声明。执行时需要单独授权。",
    });
  }
  return [...items, ...methods().map((item) => ({ ...item, entries: ["script"] as const }))];
}

function missing<T extends string>(available: readonly T[], required: readonly T[] = [], choices: readonly T[] = []) {
  const absent = required.filter((value) => !available.includes(value));
  if (choices.length && !choices.some((value) => available.includes(value))) absent.push(...choices);
  return absent;
}

function projectItem(support: PluginSupport, item: CatalogueItem): SdkItemView {
  const missingCaps = missing(support.capabilities, item.uses, item.capabilityChoices);
  const missingFeatureNames = missing(support.features, item.features, item.featureChoices);
  const missingEntryNames = missing(support.entries, item.entries);
  return {
    ...item,
    available: missingCaps.length === 0 && missingFeatureNames.length === 0 && missingEntryNames.length === 0,
    missingCapabilities: missingCaps,
    missingFeatures: missingFeatureNames,
    missingEntries: missingEntryNames,
  };
}

export function buildSdkCatalogue(support: PluginSupport) {
  const items = catalogueItems().map((item) => projectItem(support, item));
  const groupNames: ItemKind[] = [
    "type",
    "component",
    "schema",
    "method",
    "action",
    "extension",
    "capability",
    "example",
  ];
  const groups = groupNames.map((name) => {
    const inGroup = items.filter((item) => item.kind === name);
    return { name, count: inGroup.length, available: inGroup.filter((item) => item.available).length };
  });
  return { sdk: SDK_VERSION, support, groups, items };
}

export const pluginSdkCatalogInternals = { catalogueItems };

function validateTerm(args: readonly string[], syntax: string): string {
  const value = args.join(" ").trim();
  if (!value || value.length > 128 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: `ramulus plugin ${syntax}` });
  }
  return value;
}

function searchItems(catalogue: SdkCatalogue, term: string): readonly SdkItemView[] {
  const query = term.toLocaleLowerCase("en-US");
  return catalogue.items.filter((item) =>
    [item.name, item.description, item.descriptionZh, ...(item.aliases ?? []), ...(item.uses ?? [])]
      .join(" ")
      .toLocaleLowerCase("en-US")
      .includes(query),
  );
}

function localizedAvailability(item: SdkItemView, env: NodeJS.ProcessEnv) {
  if (item.available) return cliText("available", "可用", env);
  const missing = [
    ...item.missingEntries.map((entry) => `entry:${entry}`),
    ...item.missingFeatures.map((feature) => `feature:${feature}`),
    ...item.missingCapabilities,
  ];
  return cliText(`missing ${missing.join(", ")}`, `缺少 ${missing.join("、")}`, env);
}

function renderOverview(data: SdkCatalogue, env: NodeJS.ProcessEnv) {
  const lines = [
    cliText("Plugin author SDK", "插件作者 SDK", env),
    "SDK " +
      data.sdk.sdkMajor +
      "." +
      data.sdk.sdkMinor +
      " · Host API " +
      data.sdk.hostApi +
      " · protocol " +
      data.sdk.protocol,
    `${cliText("Entries", "入口", env)}: ${data.support.entries.join(", ") || cliText("none", "无", env)}`,
    `${cliText("Capabilities", "能力", env)}: ${data.support.capabilities.length}`,
    `${cliText("Features", "特性", env)}: ${data.support.features.length}`,
    "",
    ...data.groups.map(
      (group) => `${group.name}: ${group.available}/${group.count} ${cliText("available", "可用", env)}`,
    ),
    "",
    cliText(
      "Use plugin sdk search <term>, sdk describe <symbol>, or sdk examples <term> for exact signatures and source.",
      "使用 plugin sdk search <term>、sdk describe <symbol> 或 sdk examples <term> 查看精确签名和源码。",
      env,
    ),
  ];
  return lines.join("\n");
}

function renderSearch(data: { query: string; matches: readonly SdkItemView[] }, env: NodeJS.ProcessEnv) {
  if (!data.matches.length)
    return cliText(
      `No SDK entry matches ${JSON.stringify(data.query)}.`,
      `没有匹配 ${JSON.stringify(data.query)} 的 SDK 条目。`,
      env,
    );
  return [
    cliText(`SDK matches for ${JSON.stringify(data.query)}`, `${JSON.stringify(data.query)} 的 SDK 匹配项`, env),
    ...data.matches.map(
      (item) =>
        "- " +
        item.name +
        " [" +
        item.kind +
        "] · " +
        localizedAvailability(item, env) +
        (item.signature ? ` · ${item.signature}` : ""),
    ),
  ].join("\n");
}

function renderDescribe(item: SdkItemView, env: NodeJS.ProcessEnv) {
  const lines: string[] = [
    item.name,
    cliText(item.description, item.descriptionZh, env),
    `${cliText("Kind", "类型", env)}: ${item.kind}`,
    `${cliText("Status", "状态", env)}: ${localizedAvailability(item, env)}`,
  ];
  if (item.signature) lines.push(`${cliText("Signature", "签名", env)}: ${item.signature}`);
  if (item.uses?.length) lines.push(`${cliText("Uses", "使用能力", env)}: ${item.uses.join(", ")}`);
  if (item.capabilityChoices?.length)
    lines.push(`${cliText("Capability choices", "能力选项", env)}: ${item.capabilityChoices.join(", ")}`);
  if (item.features?.length) lines.push(`${cliText("Features", "特性", env)}: ${item.features.join(", ")}`);
  if (item.entries?.length) lines.push(`${cliText("Entry", "入口", env)}: ${item.entries.join(", ")}`);
  return lines.join("\n");
}

function renderExamples(items: readonly SdkItemView[], query: string, env: NodeJS.ProcessEnv) {
  if (!items.length)
    return cliText(
      `No SDK example matches ${JSON.stringify(query)}.`,
      `没有匹配 ${JSON.stringify(query)} 的 SDK 示例。`,
      env,
    );
  return items.map((item) => `${item.name} · ${localizedAvailability(item, env)}\n${item.example ?? ""}`).join("\n\n");
}

export function registerPluginSdkCommands(registry: CommandRegistry) {
  const register = (subcommand: string, summary: string, summaryZh: string, usage: string) => {
    registry.register({
      family: "plugin",
      subcommand,
      summary,
      helpZh: { summary: summaryZh },
      usage: `ramulus plugin ${subcommand}${usage ? ` ${usage}` : ""}`,
      requiredCapabilities: ["plugin.read"],
      mutating: false,
      handler: async ({ parsed, args, env }) => {
        if (subcommand === "sdk" && args.length) {
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_argument", message: "ramulus plugin sdk" });
        }
        const query = subcommand === "sdk" ? "" : validateTerm(args, `${subcommand} ${usage}`);
        const target = await resolveSingleTarget(parsed, env);
        try {
          const api = target.client.plugins;
          if (!api)
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: cliText("Plugin support is unavailable.", "插件功能不可用。", env),
            });
          const catalogue = buildSdkCatalogue(await api.capabilities());
          if (subcommand === "sdk") return { data: catalogue, renderText: () => renderOverview(catalogue, env) };
          if (subcommand === "sdk search") {
            const data = { query, matches: searchItems(catalogue, query) };
            return { data, renderText: () => renderSearch(data, env) };
          }
          if (subcommand === "sdk describe") {
            const symbol = query;
            const item =
              catalogue.items.find((entry) => entry.name === symbol) ??
              catalogue.items.find((entry) => entry.aliases?.includes(symbol));
            if (!item) {
              throw new CliError({
                exitCode: EXIT_NOT_FOUND,
                code: "not_found",
                message: cliText(
                  `No SDK symbol matches ${JSON.stringify(symbol)}.`,
                  `没有匹配 ${JSON.stringify(symbol)} 的 SDK 符号。`,
                  env,
                ),
              });
            }
            return { data: { symbol, item }, renderText: () => renderDescribe(item, env) };
          }
          const data = { query, examples: searchItems(catalogue, query).filter((item) => item.kind === "example") };
          return { data, renderText: () => renderExamples(data.examples, query, env) };
        } finally {
          target.close();
        }
      },
    });
  };
  register("sdk", "Show the plugin author SDK and live Host support", "显示插件作者 SDK 和当前 Host 支持", "");
  register(
    "sdk search",
    "Search plugin SDK symbols, methods and capabilities",
    "搜索插件 SDK 符号、方法和能力",
    "<term>",
  );
  register("sdk describe", "Describe one plugin SDK symbol", "查看一个插件 SDK 符号", "<symbol>");
  register("sdk examples", "Show safe plugin SDK source examples", "显示安全的插件 SDK 源码示例", "<term>");
}
