// Owned subprocess fixture. The parent terminates it after native dispatch and before acknowledgement.
import { Command } from "@ramulus/core";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createControlledAdapter } from "./controlled-adapter.ts";

const config = JSON.parse(process.argv[2] ?? "") as HostConfig;
const create = Command.parse(JSON.parse(process.argv[3] ?? ""));
const answerId = process.argv[4] ?? "";
const followUpId = process.argv[5];
process.on("disconnect", () => process.exit(1));
const adapter = createControlledAdapter();
const host = createHost(config, { adapters: [adapter], probeOnStart: false });
await host.executors.refresh();
const receipt = await executeCommand(host, create);
const agentId = receipt.result?.agentId;
if (!agentId) throw new Error("Test Agent was not admitted");
const session = await adapter.waitForSend(1);
if (followUpId) {
  const queued = await executeCommand(host, {
    type: "agent.send",
    commandId: followUpId,
    agentId,
    mode: "queue",
    text: "Follow-up after recovery",
    mentions: [{ kind: "file", ref: "README.md", label: "README.md" }],
  });
  process.send?.({ agentId, sends: session.sent.length, queued });
  await new Promise<void>(() => {});
}
const answer = session.answer;
session.answer = async (requestId, response) => {
  await answer(requestId, response);
  process.send?.({ agentId, sends: session.sent.length, answers: session.answers.length });
  await new Promise<void>(() => {});
};

const waiting = new Promise<void>((resolve) => {
  const off = host.repo.subscribe((event) => {
    if (event.type === "agent.upserted" && event.agent.id === agentId && event.agent.attention === "approval") {
      off();
      resolve();
    }
  });
});
session.emit({ type: "text.delta", key: "partial", delta: "partial response" });
session.emit({
  type: "permission.requested",
  requestId: "native-request",
  toolCallId: null,
  title: "Test request",
  detail: null,
  options: [{ id: "deny", label: "Deny", kind: "reject_once" }],
});
await waiting;
await executeCommand(host, {
  type: "agent.answer",
  commandId: answerId,
  agentId,
  requestId: "native-request",
  answer: { kind: "permission", optionId: "deny" },
});
