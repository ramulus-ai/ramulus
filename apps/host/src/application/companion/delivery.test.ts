import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import type { CommandOf } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { COMPANION_DELIVERIES_KEPT, COMPANION_DELIVERY_KEY } from "./delivery.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

async function open(folder?: string) {
  const home = folder ?? mkdtempSync(join(tmpdir(), "companion-delivery-"));
  if (!folder) cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      companionsDir: join(home, "companions"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Delivery test",
    },
    { adapters: [adapter], probeOnStart: false },
  );
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const clientFor = (agentToken?: string) => {
    const app = createApp(host, { agentSocket: !!agentToken });
    return createHostClient({
      baseUrl: "http://127.0.0.1:18204",
      ...(agentToken ? { agentToken } : { token: host.token }),
      fetch: async (input, init) => app.fetch(new Request(input, init)),
      retryDelaysMs: [],
    });
  };
  const client = clientFor();
  const companionId = host.snapshot().primaryCompanionId!;
  const finish = async (turnId: string, count = 1) => {
    await vi.waitFor(() => expect(adapter.sessions.flatMap((s) => s.sent)).toHaveLength(count));
    adapter.sessions.at(-1)!.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.companionTurn(turnId)?.status).toBe("completed"));
  };
  return { home, adapter, host, clientFor, client, companionId, finish };
}

async function question() {
  const fixture = await open();
  const { client, clientFor, adapter, companionId, finish } = fixture;
  const matter = await client.command("companion.matter.create", { companionId, title: "Review" });
  const matterId = matter.result!.matterId!;
  const sent = await client.command("companion.send", { companionId, text: "Ask me", mode: "queue" });
  const turnId = sent.result!.turnId!;
  const session = await adapter.waitForSend(1);
  const published = await clientFor(session.options.env!.RAMULUS_AGENT_TOKEN!).command("companion.publish", {
    companionId,
    turnId,
    matterId,
    opId: "publish-question",
    intent: "question",
    urgency: "normal",
    text: "Proceed?",
    choices: [
      { id: "a", label: "Proceed" },
      { id: "b", label: "Wait" },
    ],
  });
  await finish(turnId);
  const messageId = published.result!.messageId!;
  const input = { companionId, messageId, choiceId: "a" };
  const chosen = () => fixture.host.repo.companionMessage(messageId)?.choices.filter((c) => c.chosen);
  return { ...fixture, matterId, input, chosen };
}

it("leaves a paused question answerable and admits only one answer across clients and retries", async () => {
  const { client, clientFor, host, companionId, adapter, input, matterId, chosen, finish } = await question();
  await client.command("companion.pause", { companionId });
  const paused = await client.command("companion.choice.answer", input);
  expect(paused.error?.code).toBe("invalid_state");
  expect(chosen()).toEqual([]);
  expect(host.repo.companionTurns(companionId)).toHaveLength(1);
  await client.command("companion.resume", { companionId });

  const [first, second] = await Promise.all([
    client.command("companion.choice.answer", input, "client-a"),
    clientFor().command("companion.choice.answer", { ...input, choiceId: "b" }, "client-b"),
  ]);
  const winner = first.status === "accepted" ? first : second;
  const loser = first.status === "accepted" ? second : first;
  expect(winner.status).toBe("accepted");
  expect(loser.error?.code).toBe("conflict");
  const choiceId = winner.result!.choiceId!;
  expect(chosen()?.map((c) => c.id)).toEqual([choiceId]);
  host.repo.pruneReceipts(0);
  const replay = await client.command("companion.choice.answer", { ...input, choiceId }, winner.commandId);
  expect(replay).toEqual(winner);
  const messages = host.repo.companionMessages(companionId).messages.filter((m) => m.role === "user");
  expect(messages).toHaveLength(2);
  const reply = messages[1]!;
  expect(reply).toMatchObject({
    text: choiceId === "a" ? "Proceed" : "Wait",
    matterId,
    clientCommandId: winner.commandId,
  });
  expect(host.repo.companionTurn(reply.turnId!)?.originMessageId).toBe(reply.messageId);
  expect(host.repo.companionTurns(companionId)).toHaveLength(2);
  await finish(reply.turnId!, 2);
  expect(adapter.sessions.flatMap((s) => s.sent.map((m) => m.text))).toEqual(["Ask me", reply.text]);
});

it.each(["turn", "receipt"])("rolls back the choice, reply and queue on a failed %s write", async (failure) => {
  const { host, adapter, input, chosen, finish } = await question();
  const cmd = { type: "companion.choice.answer", ...input, commandId: "fail-once" } as const;
  const { repo } = host;
  const before = repo.lastSeq();
  const target =
    failure === "turn" ? "companion_turns WHEN NEW.status = 'queued'" : "receipts WHEN NEW.command_id = 'fail-once'";
  repo.db.exec(`CREATE TRIGGER reject_write BEFORE INSERT ON ${target}
    BEGIN SELECT raise(ABORT, 'queue failed'); END;`);
  await expect(executeCommand(host, cmd)).rejects.toThrow("queue failed");
  repo.db.exec("DROP TRIGGER reject_write");
  expect(repo.lastSeq()).toBe(before);
  expect(repo.receiptBinding(cmd.commandId)).toBeNull();
  expect(repo.receipt(cmd.commandId)).toBeNull();
  expect(repo.companionTurns(input.companionId)).toHaveLength(1);
  expect(chosen()).toEqual([]);
  expect(repo.companionMessages(input.companionId).messages.filter((m) => m.role === "user")).toHaveLength(1);
  expect(adapter.sessions[0]!.sent).toHaveLength(1);
  expect((await executeCommand(host, cmd)).status).toBe("accepted");
  await finish(repo.companionMessages(input.companionId).messages.at(-1)!.turnId!, 2);
});

it("replays the original send after general receipt pruning and Host restart", async () => {
  const { home, client, host, companionId, finish } = await open();
  const id = "send-just-once";
  const args = { companionId, text: "Only once", mode: "queue" } as const;
  const original = await client.command("companion.send", args, id);
  await finish(original.result!.turnId!);
  expect(await client.command("companion.send", args, id)).toEqual(original);
  const other = await client.command("companion.markRead", { companionId, lastReadSeq: 1 });
  host.repo.pruneReceipts(0);
  expect(host.repo.receiptBinding(other.commandId)).toBeNull();
  expect(await client.getReceipt?.(other.commandId)).toBeNull();
  expect(await client.getReceipt?.(id)).toEqual(original);
  await host.close();
  const next = await open(home);
  expect(await next.client.command("companion.send", args, id)).toEqual(original);
  expect((await next.client.command("companion.send", { ...args, mode: "steer" }, id)).error?.code).toBe(
    "command_conflict",
  );
  expect((await next.client.command("companion.markRead", { companionId, lastReadSeq: 1 }, id)).error?.code).toBe(
    "command_conflict",
  );
  expect(next.host.repo.companionTurns(companionId)).toHaveLength(1);
  expect(next.host.repo.companionMessages(companionId).messages.filter((m) => m.role === "user")).toHaveLength(1);
  expect(next.adapter.sessions).toHaveLength(0);
});

it("retains a missing steering acknowledgement even without a stored user message", async () => {
  const { host, companionId, adapter, client, finish } = await open();
  const first = await client.command("companion.send", { companionId, text: "Start", mode: "queue" });
  const session = await adapter.waitForSend(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const steer = vi.spyOn(session, "steer").mockRejectedValueOnce(new Error("Acknowledgement lost"));
  const args = { companionId, text: "Adjust", mode: "steer" } as const;
  const unknown = await client.command("companion.send", args, "unknown-steer");
  expect(unknown.error?.code).toBe("outcome_unknown");
  host.repo.pruneReceipts(0);
  expect(await client.command("companion.send", args, unknown.commandId)).toEqual(unknown);
  expect(steer).toHaveBeenCalledTimes(1);
  expect(host.repo.companionMessages(companionId).messages.filter((m) => m.role === "user")).toHaveLength(1);
  await finish(first.result!.turnId!);
});

it("keeps the original authority and requires current operate permission to replay a delivery", async () => {
  const { host, companionId, finish } = await open();
  const cmd: CommandOf<"companion.send"> = {
    type: "companion.send",
    commandId: "device-send",
    companionId,
    text: "Device input",
    mode: "queue",
  };
  const send = (id: string, capabilities = ["operate"]) =>
    executeCommand({ ...host, authority: { id, workspaceIds: [], capabilities } }, cmd);
  const accepted = await send("device-a");
  await finish(accepted.result!.turnId!);
  // A pre-upgrade delivery has the message, receipt and binding but no pin.
  host.repo.deleteKv(COMPANION_DELIVERY_KEY + cmd.commandId);
  host.repo.pruneReceipts(0);
  expect((await send("device-b")).error?.code).toBe("command_conflict");
  expect((await send("device-a", ["read"])).error?.code).toBe("forbidden");
  expect(await send("device-a")).toEqual(accepted);
  expect(host.repo.companionTurns(companionId)).toHaveLength(1);
});

it("bounds the additional window and refuses to resend a message after both windows expire", async () => {
  const { host, companionId, client, finish } = await open();
  const { repo } = host;
  const id = "expired-send";
  const args = { companionId, text: "First delivery", mode: "queue" } as const;
  const first = await client.command("companion.send", args, id);
  await finish(first.result!.turnId!);
  repo.write(() => {
    for (let i = 0; i < COMPANION_DELIVERIES_KEPT; i++) {
      const commandId = `later-delivery-${i}`;
      repo.bindReceipt(commandId, "local-operator", "test");
      repo.saveReceipt({ commandId, status: "accepted", result: null, error: null, at: first.at });
      repo.setKv(COMPANION_DELIVERY_KEY + commandId, true, first.at);
    }
  });
  expect(repo.pruneReceipts(0)).toBe(1);
  expect(repo.receipt(id)).toBeNull();
  expect(repo.receiptBinding(id)).toBeNull();
  expect(repo.getKv(COMPANION_DELIVERY_KEY + id)).toBeNull();
  expect(repo.receipt("later-delivery-0")).toBeTruthy();
  expect((await client.command("companion.send", args, id)).error?.code).toBe("command_conflict");
  expect(repo.companionTurns(companionId)).toHaveLength(1);
});
