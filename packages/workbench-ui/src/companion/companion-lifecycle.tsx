import type { CompanionSummary, CompanionTurn } from "@ramulus/core";
import { Icon } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import { rawCompanionId, sameCompanionRef } from "./companion-ref.ts";
import { foregroundCompanionTurn } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";

function directory(api: ShellApi) {
  const state = api.host.getState();
  return state.allCompanions ?? state.companions;
}

// Match the registry's pinned preference and the Host's repository order.
// The combined sidebar can include other Hosts and uses a different order.
export function nextDefault(companion: CompanionSummary, all: readonly CompanionSummary[]) {
  return all
    .filter(
      (item) =>
        item.hostId === companion.hostId &&
        item.dataEpoch === companion.dataEpoch &&
        !sameCompanionRef(item, companion) &&
        item.status !== "archived",
    )
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.updatedAt - a.updatedAt ||
        (rawCompanionId(a.companionId) < rawCompanionId(b.companionId) ? -1 : 1),
    )[0];
}

function publicRequest(turn: CompanionTurn) {
  return turn.sourceKind === "chat" || turn.sourceKind === "cli";
}

// Pause and resume may come from different views. Keep only the ID of the
// request this client actually interrupted, never the text of a previous chat.
const interruptedRequests = new WeakMap<ShellApi["host"], Map<string, string>>();

function requestKey({ hostId, dataEpoch, companionId }: CompanionSummary) {
  return JSON.stringify([hostId, dataEpoch, companionId]);
}

export function rememberInterruptedRequest(api: ShellApi, target: CompanionSummary, turnId: string | null) {
  const key = requestKey(target);
  if (!turnId) {
    interruptedRequests.get(api.host)?.delete(key);
    return;
  }
  const requests = interruptedRequests.get(api.host) ?? new Map<string, string>();
  requests.set(key, turnId);
  interruptedRequests.set(api.host, requests);
}

function activity(turns: readonly CompanionTurn[]) {
  return turns
    .filter((turn) => turn.status === "running" || turn.status === "queued")
    .map((turn) => `${turn.turnId}:${turn.status}`)
    .sort()
    .join();
}

function preview(turn: CompanionTurn) {
  const text = turn.inputPreview.trim().replace(/\s+/g, " ");
  return text.length > 88 ? `${text.slice(0, 87)}…` : text;
}

async function readTurns(api: ShellApi, companionId: string) {
  try {
    return await api.host.loadCompanionTurns?.(companionId, 200);
  } catch {
    // A failed activity read must not turn an uncertain pause into a silent one.
    return undefined;
  }
}

function RetainedFiles({ api, target }: { api: ShellApi; target: CompanionSummary }) {
  const { t } = api;
  const copy = async () => {
    const ok = await copyClientText(target.workspacePath, api.platform);
    api.overlays.toast(t(ok ? "companion.cfg.pathCopied" : "common.copyFailed"), { kind: ok ? "ok" : "err" });
  };
  return (
    <div>
      <div>{t(target.isCustomDirectory ? "companion.dir.keptCustom" : "companion.dir.keptManaged")}</div>
      <div className="companion-memory-entry-top">
        <code style={{ userSelect: "text", overflowWrap: "anywhere" }}>{target.workspacePath}</code>
        <button type="button" className="btn sm ghost" onClick={() => void copy()}>
          <Icon name="copy" cls="xs" />
          {t("context.drawer.copyPath")}
        </button>
      </div>
    </div>
  );
}

export async function confirmCompanionChange(
  api: ShellApi,
  companionId: string,
  action: "pause" | "archive" | "delete",
) {
  const { t } = api;
  const target = directory(api).find((item) => item.companionId === companionId);
  if (!target) return null;
  const pausing = action === "pause";
  const deleting = action === "delete";
  const latest = await readTurns(api, companionId);
  const turns = latest ?? api.host.getState().companionTurns?.[companionId] ?? [];
  const chat = foregroundCompanionTurn(turns);
  const queued = turns.filter((turn) => turn.status === "queued");
  const work = activity(turns);
  const waiting = queued.filter((turn) => turn !== chat && publicRequest(turn) && preview(turn)).slice(0, 2);
  const successor = !pausing && target.isPrimary ? nextDefault(target, directory(api)) : undefined;
  if (!pausing || !latest || work) {
    const title = t(
      pausing ? "companion.cfg.pauseTitle" : deleting ? "companion.dir.deleteTitle" : "companion.cfg.archiveTitle",
      { name: target.name },
    );
    const body = (
      <div className="companion-memory-list" style={{ overflowWrap: "anywhere" }}>
        {chat && preview(chat) ? (
          <b>
            {t(chat.status === "queued" ? "companion.cfg.waitingRequest" : "companion.cfg.runningRequest", {
              text: preview(chat),
            })}
          </b>
        ) : null}
        {waiting.map((turn) => (
          <span key={turn.turnId}>{t("companion.cfg.waitingRequest", { text: preview(turn) })}</span>
        ))}
        {queued.length ? <span>{t("companion.cfg.queuedCount", { count: queued.length })}</span> : null}
        {!latest ? <span>{t("companion.cfg.unknownActivity")}</span> : null}
        {pausing ? (
          <span>{t("companion.cfg.pauseImpact")}</span>
        ) : (
          <>
            <span>{t("companion.cfg.stopWork")}</span>
            {target.activeWorkerCount ? (
              <span>{t("companion.cfg.workerCount", { count: target.activeWorkerCount })}</span>
            ) : null}
            <span>{t(deleting ? "companion.dir.deleteBody" : "companion.cfg.archiveDesc")}</span>
            {deleting ? <RetainedFiles api={api} target={target} /> : null}
            {target.isPrimary ? (
              <span>
                {successor ? t("companion.cfg.nextDefault", { name: successor.name }) : t("companion.cfg.noDefault")}
              </span>
            ) : null}
          </>
        )}
      </div>
    );
    if (
      !(await api.overlays.confirm({
        title,
        body,
        ok: t(pausing ? "companion.cfg.pauseAction" : deleting ? "common.delete" : "companion.matters.archive"),
        danger: deleting,
        focusCancel: true,
      }))
    )
      return null;
  }
  const all = directory(api);
  const current = all.find((item) => sameCompanionRef(item, target));
  const workNow = api.host.getState().companionTurns?.[companionId];
  if (
    !current ||
    (workNow && activity(workNow) !== work) ||
    (!pausing && current.activeWorkerCount !== target.activeWorkerCount) ||
    current.isCustomDirectory !== target.isCustomDirectory ||
    current.workspacePath !== target.workspacePath ||
    current.status !== target.status ||
    current.isPrimary !== target.isPrimary ||
    current.name !== target.name ||
    (!pausing && target.isPrimary && nextDefault(current, all)?.companionId !== successor?.companionId)
  ) {
    api.overlays.toast(t("companion.cfg.changed"), { kind: "err" });
    return null;
  }
  return { target, interrupted: chat?.status === "running" && chat.originMessageId ? chat.turnId : null };
}

/** Resume enables future work. Only the user may start a fresh attempt,
 * after reviewing the original request and the risk of duplicate effects. */
export async function showCompanionResumed(
  api: ShellApi,
  companionId: string,
  retry: (companionId: string, turnId: string) => void,
) {
  const { t } = api;
  const target = directory(api).find((item) => item.companionId === companionId);
  const turnId = target && interruptedRequests.get(api.host)?.get(requestKey(target));
  if (target) rememberInterruptedRequest(api, target, null);
  const turns = turnId ? await readTurns(api, companionId) : undefined;
  const last = turns?.find(publicRequest);
  if (!last?.originMessageId || last.turnId !== turnId || last.status !== "cancelled") {
    api.overlays.toast(t("companion.cfg.resumed"), {
      kind: "ok",
      action: {
        label: t("companion.panel.openInTalk"),
        run: () => openCompanionViewTab(api, "talk", { companionId }),
      },
    });
    return;
  }
  const review = async () => {
    if (
      !(await api.overlays.confirm({
        title: t("companion.cfg.retryTitle"),
        body: (
          <div className="companion-memory-list" style={{ overflowWrap: "anywhere" }}>
            <b>{preview(last)}</b>
            <span>{t("companion.cfg.retryBody")}</span>
          </div>
        ),
        ok: t("companion.cfg.resubmit"),
        focusCancel: true,
      }))
    )
      return;
    const current = (await readTurns(api, companionId))?.find(publicRequest);
    if (
      !directory(api).some((item) => sameCompanionRef(item, target) && item.status === "active") ||
      current?.turnId !== last.turnId ||
      current.status !== "cancelled" ||
      current.originMessageId !== last.originMessageId
    ) {
      api.overlays.toast(t("companion.cfg.changed"), { kind: "err" });
      return;
    }
    retry(companionId, last.turnId);
  };
  api.overlays.toast(t("companion.cfg.resumedInterrupted"), {
    kind: "ok",
    ms: 10000,
    action: { label: t("companion.cfg.continue"), run: () => void review() },
  });
}
