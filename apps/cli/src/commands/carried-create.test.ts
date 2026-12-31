import { CommandOutcomeUnknownError } from "@ramulus/client/errors";
import { Command, type Receipt } from "@ramulus/core";
import { beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_ERROR, EXIT_OK, EXIT_UNKNOWN, EXIT_USAGE } from "../framework/envelope.ts";

const host = vi.hoisted(() => ({
  snapshot: vi.fn(),
  getReceipt: vi.fn(),
  command: vi.fn(),
  close: vi.fn(),
  pinned: vi.fn(),
}));
vi.mock("../framework/client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../framework/client.ts")>()),
  isAgentMode: host.pinned,
  resolveSingleTarget: async () => ({ client: host, close: host.close }),
}));

const executor = { id: "codex", accountLifecycle: { carriedCreate: true } };
const base = ["agent", "create", "--workspace", "w-test", "--executor", executor.id, "Continue the draft"];
const history = ["--carried-context-from", "ramulus:a-source", "--preset", "compact"];
const confirmation = ["--carried-context-review", "review-1", "--command-id", "carry-0002"];
const create = (...flags: string[]) => runCli([...base, ...flags, "--json"], {});
const details = {
  through: "3",
  targetKind: "isolated_profile",
  targetReference: "profile-test",
  billing: "subscription",
  confirmCommandId: "carry-0002",
};
const review = {
  status: "rejected",
  commandId: "review-1",
  at: 100,
  error: { code: "handoff_confirmation_required", message: "Review required" },
  result: { ...details, fingerprint: "host-only" },
} satisfies Receipt;
const accepted = (commandId: string): Receipt => ({
  status: "accepted",
  commandId,
  at: 101,
  result: { agentId: "a-new" },
  error: null,
});

beforeEach(() => {
  vi.resetAllMocks();
  host.pinned.mockReturnValue(false);
  host.snapshot.mockResolvedValue({ executors: [executor] });
  host.getReceipt.mockResolvedValue(review);
  host.command.mockImplementation(async (_type, _input, commandId) => accepted(commandId ?? "generated-id"));
});

it("keeps ordinary create and send on their existing paths without capability or receipt reads", async () => {
  const plain = await create("--command-id", "plain-0001", "--parent", "a-parent");
  expect(plain.exitCode).toBe(EXIT_OK);
  expect(host.command).toHaveBeenCalledWith(
    "agent.create",
    {
      workspaceId: "w-test",
      executor: "codex",
      text: "Continue the draft",
      model: null,
      effort: null,
      mentions: [],
      parentId: "a-parent",
      profile: null,
      suite: null,
    },
    "plain-0001",
  );
  const send = await runCli(
    ["agent", "send", "a-new", "Next", "--account-review", "review-s", "--command-id", "send-0002", "--json"],
    {},
  );
  expect(send.exitCode).toBe(EXIT_OK);
  expect(host.command).toHaveBeenLastCalledWith(
    "agent.send",
    {
      agentId: "a-new",
      text: "Next",
      mentions: [],
      mode: "queue",
      accountTransferConsent: { reviewCommandId: "review-s" },
    },
    "send-0002",
  );
  expect(host.snapshot).not.toHaveBeenCalled();
  expect(host.getReceipt).not.toHaveBeenCalled();
});

it("submits once and confirms the same payload only with the matching create review", async () => {
  host.command.mockResolvedValueOnce(review);
  const first = await create(...history, "--fast", "--command-id", "review-1");
  expect(first.exitCode).toBe(EXIT_ERROR);
  expect(JSON.parse(first.stdout).error).toMatchObject({
    code: "handoff_confirmation_required",
    commandId: "review-1",
    detail: details,
    retryable: false,
    hint: expect.stringContaining("receipt get review-1 --json"),
  });
  expect(first.stdout).not.toMatch(/host-only|Continue the draft/);
  expect(host.command).toHaveBeenCalledTimes(1);
  expect(host.getReceipt).not.toHaveBeenCalled();
  const draft = host.command.mock.calls[0]![1];
  expect(draft).toMatchObject({ fast: true, carriedContext: { sourceAgentId: "a-source", preset: "compact" } });
  expect(draft).not.toHaveProperty("carriedContextConsent");
  expect(draft).not.toHaveProperty("accountTransferConsent");
  expect(host.command).toHaveBeenCalledWith("agent.create", draft, "review-1");

  const confirmed = await create(...history, "--fast", ...confirmation);
  expect(confirmed.exitCode).toBe(EXIT_OK);
  expect(host.snapshot).toHaveBeenCalledTimes(2);
  expect(host.getReceipt).toHaveBeenCalledTimes(1);
  expect(host.getReceipt).toHaveBeenCalledWith("review-1");
  expect(host.command).toHaveBeenCalledTimes(2);
  const input = { ...draft, carriedContextConsent: { reviewCommandId: "review-1" } };
  expect(host.command).toHaveBeenLastCalledWith("agent.create", input, "carry-0002");
  expect(Command.safeParse({ type: "agent.create", commandId: "carry-0002", ...input }).success).toBe(true);
  expect(JSON.parse(confirmed.stdout).receipt).toEqual(accepted("carry-0002"));
  expect(host.close).toHaveBeenCalledTimes(2);
});

it("allows a first create that needs no confirmation, including in a bound Agent session", async () => {
  host.pinned.mockReturnValue(true);
  expect((await create("--carried-context-from", "a-source")).exitCode).toBe(EXIT_OK);
  expect(host.command).toHaveBeenCalledWith(
    "agent.create",
    expect.objectContaining({ carriedContext: { sourceAgentId: "a-source" } }),
    undefined,
  );
  expect((await create(...history, ...confirmation)).exitCode).toBe(EXIT_AUTH);
  expect(host.command).toHaveBeenCalledTimes(1);
  expect(host.getReceipt).not.toHaveBeenCalled();
});

it.each([
  { executors: [] },
  { executors: [{ id: "codex", accountRoutingVersion: 1 }] },
  { executors: [{ id: "codex", accountLifecycle: { targetedLogin: true } }] },
  {
    executors: [
      { id: "codex", accountLifecycle: { carriedCreate: false } },
      { ...executor, id: "other" },
    ],
  },
])("stops both attempts when the selected executor lacks carriedCreate ($executors)", async ({ executors }) => {
  host.snapshot.mockResolvedValue({ executors });
  for (const flags of [[], confirmation]) {
    const result = await create(...history, ...flags);
    expect(result.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(result.stdout).error).toMatchObject({ code: "unsupported", retryable: false });
    expect(result.stdout).toContain("carriedCreate");
  }
  expect(host.getReceipt).not.toHaveBeenCalled();
  expect(host.command).not.toHaveBeenCalled();
  expect(host.close).toHaveBeenCalledTimes(2);
});

it("rejects incomplete, ambiguous or misplaced review flags before contacting the Host", async () => {
  for (const flags of [
    confirmation,
    ["--carried-context-from"],
    ["--carried-context-from="],
    [...history, "--carried-context-from", "other"],
    [...history, "--carried-context-review", "review-1"],
    [...history, "--carried-context-review", "--command-id", "carry-0002"],
    [...history, "--carried-context-review= ", "--command-id", "carry-0002"],
    [...history, "--carried-context-review", "review-1", "--command-id", "review-1"],
    [...history, ...confirmation, "--command-id", "other"],
    [...history, ...confirmation, "--carried-context-review", "other"],
    [...history, "--account-review", "review-s", "--command-id", "send-0002"],
  ]) {
    expect((await create(...flags)).exitCode, flags.join(" ")).toBe(EXIT_USAGE);
  }
  expect((await runCli(["agent", "send", "a-new", "Next", ...confirmation], {})).exitCode).toBe(EXIT_USAGE);
  expect(host.snapshot).not.toHaveBeenCalled();
  expect(host.getReceipt).not.toHaveBeenCalled();
  expect(host.command).not.toHaveBeenCalled();
});

it("rejects mismatched, missing, blocked, malformed and send receipts without a command", async () => {
  for (const receipt of [
    null,
    accepted("review-1"),
    { ...review, commandId: "another" },
    { ...review, error: { code: "handoff_blocked", message: "Unavailable" } },
    { ...review, result: { ...details, through: "0" } },
    { ...review, result: { ...details, targetReference: "" } },
    { ...review, result: { ...details, transferCommandId: "switch-1" } },
    { ...review, result: { ...details, confirmCommandId: "another" } },
    { ...review, result: { confirmCommandId: "carry-0002", through: "3", transferCommandId: "switch-1" } },
  ]) {
    host.getReceipt.mockResolvedValueOnce(receipt);
    const result = await create(...history, ...confirmation);
    expect(result.exitCode).toBe(EXIT_CONFLICT);
    expect(JSON.parse(result.stdout).error.code).toBe("invalid_carried_context_review");
  }
  expect(host.command).not.toHaveBeenCalled();
});

it("does not retry or drop history after a failed read or changed request", async () => {
  host.snapshot.mockRejectedValueOnce(new Error("read interrupted"));
  expect((await create(...history)).exitCode).toBe(EXIT_ERROR);
  host.getReceipt.mockRejectedValueOnce(new Error("receipt unavailable"));
  expect((await create(...history, ...confirmation)).exitCode).toBe(EXIT_ERROR);
  expect(host.command).not.toHaveBeenCalled();

  host.command.mockResolvedValueOnce({
    ...review,
    commandId: "carry-0002",
    result: null,
    error: { code: "account_changed", message: "Review again" },
  });
  const changed = await create("--carried-context-from", "a-source", "--preset", "full", ...confirmation);
  expect(changed.exitCode).toBe(EXIT_ERROR);
  expect(JSON.parse(changed.stdout).error.code).toBe("account_changed");
  expect(host.command).toHaveBeenCalledTimes(1);
});

it("preserves the confirmation ID on an unknown outcome with a shared native destination", async () => {
  host.getReceipt.mockResolvedValueOnce({
    ...review,
    result: { ...details, targetKind: "native_default", targetReference: "" },
  });
  host.command.mockRejectedValueOnce(new CommandOutcomeUnknownError("carry-0002", new Error("interrupted")));
  const lost = await runCli([...confirmation, ...base, ...history, "--json"], {});
  expect(lost.exitCode).toBe(EXIT_UNKNOWN);
  expect(JSON.parse(lost.stdout).error).toMatchObject({ code: "outcome_unknown", commandId: "carry-0002" });
  expect(host.command).toHaveBeenCalledTimes(1);
});

it("shows the original review ID in Chinese text and stops without resubmitting", async () => {
  host.command.mockResolvedValueOnce(review);
  const result = await runCli([...base, ...history, "--host", "test", "--command-id", "review-1"], {
    RAMULUS_LOCALE: "zh-CN",
  });
  expect(result.exitCode).toBe(EXIT_ERROR);
  expect(result.stderr).toContain("复核");
  expect(result.stderr).toContain("receipt get review-1 --host test --json");
  expect(result.stderr).toContain("--carried-context-review");
  expect(host.command).toHaveBeenCalledTimes(1);
});

it("exposes the independent flags in short help, full help and the create schema", async () => {
  for (const flags of [[], ["--full"]]) {
    const help = await runCli(["agent", "create", "--help", ...flags], {});
    expect(help.stdout).toContain("--carried-context-from");
    expect(help.stdout).toContain("--carried-context-review");
    expect(help.stdout).toContain("--command-id");
    expect(help.stdout).not.toContain("--account-review");
  }
  const schema = await runCli(["schema", "agent", "create", "--json"], {});
  expect(JSON.parse(schema.stdout).data.inputSchema.properties).toMatchObject({
    "carried-context-review": { type: "string" },
    "command-id": { type: "string" },
  });
  expect(host.snapshot).not.toHaveBeenCalled();
});
