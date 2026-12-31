import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client";
import type { AccountChange, AccountImpact, AccountPool, AccountPoolUpdateInput } from "@ramulus/core";
import type { bindingActions } from "./binding-actions.ts";
import { reviewRejected, withStorage } from "./binding-review.ts";

type Actions = ReturnType<typeof bindingActions>;
type PoolEdit = Extract<AccountChange, { action: "updatePool" | "removePool" }>;

function conflict() {
  return new HostRequestError(409, "command_conflict", "Review the current account pool");
}

export async function reviewPoolChange(
  actions: Actions,
  pool: AccountPool,
  input: AccountPoolUpdateInput | null,
  confirm: (preview: AccountImpact) => Promise<boolean>,
): Promise<boolean> {
  const { client, receipts } = actions;
  const { id, executor } = pool;
  if (!client?.review || !receipts || !actions.supported(executor))
    throw new HostRequestError(409, "account_review_unsupported", "Reviewed pool changes are unavailable");
  const session = receipts.generation;
  const busy = receipts.busy;
  const key = JSON.stringify(["pool", id]);
  if (busy.has(key)) return false;
  // A previous intent must be checked separately. Its receipt cannot complete this edit.
  if (receipts.poolSnapshot().some((item) => item.poolId === id)) throw conflict();
  const edit: PoolEdit = input
    ? { action: "updatePool", id, input: { ...input, expectedRevision: pool.configRevision ?? null } }
    : { action: "removePool", id };
  const current = () => actions.assertReviewCurrent(executor);
  const assertSelected = () => {
    const pools = current().accountPools;
    if (!pools) return;
    const live = pools.find((row) => row.id === id);
    if (!live || live.executor !== executor || live.configRevision !== pool.configRevision || live.name !== pool.name)
      throw conflict();
  };
  const matches = (impact: AccountImpact) =>
    impact.reviewProtocol === 1 &&
    impact.action === edit.action &&
    impact.executor === executor &&
    impact.poolId === id;

  busy.add(key);
  try {
    assertSelected();
    await actions.restore();
    await withStorage(receipts.ready);
    assertSelected();
    if (receipts.poolSnapshot().some((item) => item.poolId === id)) throw conflict();
    const preview = await client.review(edit);
    assertSelected();
    if (preview.reviewProtocol !== 1 || !preview.version)
      throw new HostRequestError(409, "account_review_unsupported", "Reviewed pool changes are unavailable");
    if (!matches(preview)) throw conflict();
    if (preview.status === "unchanged" && edit.action === "updatePool") return true;
    if (preview.status !== "preview") throw conflict();
    if (!(await confirm(preview))) return false;
    assertSelected();
    const request = { ...edit, version: preview.version };
    const confirmed = (impact: AccountImpact) =>
      matches(impact) &&
      impact.version === request.version &&
      (impact.status === "applied" || (edit.action === "updatePool" && impact.status === "unchanged"));
    // Registration can discover another tab's earlier operation. Its receipt must remain
    // readable under this authority even if the original pool changed or disappeared.
    // Keep the revision guard on either side of registration for our own write.
    const record = await withStorage(() => receipts.reservePool(request, executor, current));
    let dispatched = false;
    try {
      assertSelected();
      dispatched = true;
      const result = await client.review(request, undefined, record.commandId);
      if (!confirmed(result)) throw new CommandOutcomeUnknownError(record.commandId, null);
    } catch (error) {
      if (session !== receipts.generation) throw error;
      if (!dispatched || reviewRejected(error)) {
        await receipts.finish(record);
        throw error;
      }
      const { commandId } = record;
      throw receipts.rememberPool(
        { commandId, poolId: id, action: edit.action },
        input?.name ?? pool.name,
        current,
        async () => {
          if (!client.recoverReview) {
            if (!client.confirmReview) throw new CommandOutcomeUnknownError(commandId, null);
            return client.confirmReview(commandId, record);
          }
          const receipt = await client.recoverReview(commandId, request);
          if (!receipt || !confirmed(receipt)) throw conflict();
        },
        record,
      );
    }
    if (session === receipts.generation) await receipts.finish(record);
    current();
    return true;
  } finally {
    busy.delete(key);
  }
}
