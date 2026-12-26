import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export interface PiWorkerOptions {
  cwd: string;
  agentDir: string;
  paths: string[];
  allow: string[];
}

export type PiWorkerRequest =
  { type: "open" | "close" } | { type: "execute"; name: string; args: Record<string, unknown> };

const { cwd, agentDir, paths, allow }: PiWorkerOptions = workerData;
const parentId = "ramulus";
let runtime: ModelRuntime | undefined;
let session: AgentSession | undefined;

async function open() {
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    additionalExtensionPaths: paths,
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    systemPrompt: "Ramulus extension tools",
    appendSystemPrompt: [],
  });
  await resourceLoader.reload();
  const loaded = resourceLoader.getExtensions();
  if (loaded.errors.length || loaded.extensions.length !== paths.length) throw Error("Extension load failed");
  runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  sessionManager.appendMessage({
    role: "assistant",
    api: "openai-completions",
    provider: parentId,
    model: parentId,
    content: [{ type: "toolCall", id: parentId, name: "codemode", arguments: {} }],
    stopReason: "toolUse",
    timestamp: Date.now(),
    usage: { ...counts, cost: { ...counts, total: 0 } },
  });
  ({ session } = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader,
    settingsManager,
    sessionManager,
    modelRuntime: runtime,
    tools: allow,
    excludeTools: ["mcp__*"],
  }));
  let failed = false;
  await session.bindExtensions({
    onError: () => {
      failed = true;
    },
  });
  const context = session.extensionRunner.createToolContext(parentId, undefined);
  const definitions = context.tools
    .filter((tool) => allow.includes(tool.name))
    .map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }));
  if (failed || definitions.length !== allow.length) throw Error("Missing Pi tool");
  return definitions;
}

async function close() {
  try {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    session?.dispose();
    session = undefined;
    await runtime?.dispose();
  }
}

async function handle(request: PiWorkerRequest, port: MessagePort) {
  if (request.type === "open") return open();
  if (request.type === "close") return close();
  if (request.type !== "execute" || !session || !allow.includes(request.name)) throw Error("Unavailable tool");
  const controller = new AbortController();
  port.once("message", () => controller.abort());
  const context = session.extensionRunner.createToolContext(parentId, controller.signal);
  const { isError, result } = await context.executeTool(request.name, request.args, { signal: controller.signal });
  return { isError, content: result.content, structuredContent: result.structuredContent };
}

parentPort?.on("message", async ({ request, port }: { request: PiWorkerRequest; port: MessagePort }) => {
  try {
    port.postMessage({ value: await handle(request, port) });
  } catch {
    port.postMessage({ failed: true });
  } finally {
    port.close();
  }
});
