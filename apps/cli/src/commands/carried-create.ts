import type { HostClient } from "@ramulus/client/host-client";
import { normalizeAgentIdInput, type Receipt } from "@ramulus/core";
import { flagStr, type ParsedArgs } from "../framework/args.ts";
import { requireHostMethod } from "../framework/client.ts";
import { CliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { cliName, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { requireOperator } from "./manage.ts";

interface CreateReview {
  reviewCommandId: string;
  confirmCommandId: string;
}

export function readCarriedCreate(parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  if (!parsed.flags.has("carried-context-from") && !parsed.flags.has("carried-context-review")) return;
  // An incomplete source must never turn this into an ordinary create.
  for (const name of ["carried-context-from", "carried-context-review", "command-id", "preset"]) {
    const values = parsed.flags.get(name);
    if (values && (values.length !== 1 || !flagStr(parsed, name)?.trim())) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_argument",
        message: cliText(`Provide one value for --${name}.`, `请为 --${name} 提供一个值。`, env),
      });
    }
  }
  const sourceAgentId = normalizeAgentIdInput(flagStr(parsed, "carried-context-from") ?? "");
  const reviewCommandId = flagStr(parsed, "carried-context-review");
  if (sourceAgentId && !reviewCommandId) return { sourceAgentId, review: undefined };
  const confirmCommandId = flagStr(parsed, "command-id");
  if (!sourceAgentId || !reviewCommandId || !confirmCommandId || reviewCommandId === confirmCommandId) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_carried_context_review",
      message: cliText(
        "Provide --carried-context-from, --carried-context-review and the distinct --command-id from the create receipt.",
        "保留 --carried-context-from，用 --carried-context-review 指定创建复核号，用 --command-id 指定回执中另给的确认命令号。",
        env,
      ),
    });
  }
  requireOperator(env);
  return { sourceAgentId, review: { reviewCommandId, confirmCommandId } };
}

// Both create and send can require confirmation. Only a create review describes a destination.
function createReviewDetails(receipt: Receipt) {
  const result = receipt.result;
  const through = Number(result?.through);
  const native = result?.targetKind === "native_default" || result?.targetKind === "native_account";
  if (
    receipt.status !== "rejected" ||
    receipt.error?.code !== "handoff_confirmation_required" ||
    !result?.confirmCommandId?.trim() ||
    result.confirmCommandId === receipt.commandId ||
    result.transferCommandId !== undefined ||
    !result.targetKind?.trim() ||
    typeof result.targetReference !== "string" ||
    (!native && !result.targetReference.trim()) ||
    !Number.isSafeInteger(through) ||
    through <= 0
  )
    return;
  const { confirmCommandId, targetKind, targetReference, billing = "unknown" } = result;
  return { confirmCommandId, targetKind, targetReference, billing, through: result.through };
}

export async function checkCarriedCreate(
  client: HostClient,
  executor: string,
  review: CreateReview | undefined,
  env: NodeJS.ProcessEnv,
) {
  const snapshot = await client.snapshot(undefined, { compact: true, deferHeavy: true, archivedLimit: 0 });
  const selected = snapshot.executors.find((item) => item.id === executor);
  if (selected?.accountLifecycle?.carriedCreate !== true) {
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "unsupported",
      message: cliText(
        "Check the selected executor and upgrade the target Host. Carrying history requires carriedCreate.",
        "所选执行器未声明 carriedCreate。请核对执行器并升级目标 Host 后再携带历史。",
        env,
      ),
    });
  }
  if (!review) return;
  // The Host checks the operator, exact intent, destination revision and deadline at admission.
  const receipt = await requireHostMethod(client, "getReceipt")(review.reviewCommandId);
  if (
    !receipt ||
    receipt.commandId !== review.reviewCommandId ||
    createReviewDetails(receipt)?.confirmCommandId !== review.confirmCommandId
  ) {
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "invalid_carried_context_review",
      commandId: review.reviewCommandId,
      message: cliText(
        "Check the original agent create receipt and its confirmation ID on the same Host as the same operator.",
        "请用原操作者身份在同一 Host 核对 agent create 的复核回执及其确认命令号。",
        env,
      ),
    });
  }
}

export function explainCarriedCreateReview(receipt: Receipt, parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  const detail = createReviewDetails(receipt);
  if (!detail) return;
  const host = flagStr(parsed, "host");
  const selection = host ? ` --host ${terminalText(host)}` : "";
  const lookup = `${cliName(env)} receipt get ${terminalText(receipt.commandId)}${selection} --json`;
  throw new CliError({
    exitCode: EXIT_ERROR,
    code: "handoff_confirmation_required",
    commandId: receipt.commandId,
    detail,
    message: cliText(
      "Review the first message, history cutoff, destination and billing before creating this Agent.",
      "请先复核首条消息、历史截止轮次、目标账号与计费方式。",
      env,
    ),
    hint: cliText(
      `On the same Host, inspect ${lookup}. If approved, repeat the original request within five minutes with --carried-context-review <review-id> --command-id <confirmCommandId>.`,
      `请在原 Host 执行 ${lookup} 核对回执。仅在确认后，五分钟内用原请求加 --carried-context-review <复核号> --command-id <confirmCommandId> 提交。`,
      env,
    ),
  });
}
