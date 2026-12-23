// Workbench failure and unknown-turn cards.
import type { Item, ItemOf, Turn } from "@ramulus/core";
import { useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { operationTitle } from "./labels.ts";

export function originalInput(items: readonly Item[], turnId: string): ItemOf<"user_message"> | undefined {
  return items.find(
    (item): item is ItemOf<"user_message"> =>
      item.turnId === turnId && item.kind === "user_message" && item.order === 0,
  );
}

export function TurnRecord({ turn, items }: { turn: Turn; items: Item[] }) {
  const t = useT();
  const tools = items.filter((item) => item.kind === "tool_call");
  const errors = items.filter((item): item is ItemOf<"error"> => item.kind === "error");
  const input = originalInput(items, turn.id);
  return (
    <div className="turn-record">
      <dl className="turn-record-facts">
        <dt>{t("recovery.turn")}</dt>
        <dd>
          <code>{turn.id}</code>
        </dd>
        {turn.message ? (
          <>
            <dt>{t("recovery.status")}</dt>
            <dd>{turn.message}</dd>
          </>
        ) : null}
      </dl>
      {errors.length ? (
        <section>
          <h4>{t("recovery.errorTitle")}</h4>
          {errors.map((err) => {
            const detail = err.detail?.trim() ?? "";
            const hasDistinctDetail = detail.length > 0 && detail !== err.message.trim();
            return (
              <div key={err.id} className="turn-record-error">
                <dl className="turn-record-facts">
                  <dt>{t("recovery.errorCode")}</dt>
                  <dd>
                    <code>{err.code}</code>
                  </dd>
                  {err.nativeCode ? (
                    <>
                      <dt>{t("recovery.errorNativeCode")}</dt>
                      <dd>
                        <code>{err.nativeCode}</code>
                      </dd>
                    </>
                  ) : null}
                </dl>
                <pre>{err.message}</pre>
                {hasDistinctDetail ? (
                  <>
                    <h5>{t("recovery.errorDetail")}</h5>
                    <pre>{detail}</pre>
                  </>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}
      {input ? (
        <section>
          <h4>{t("recovery.originalInput")}</h4>
          <pre>{input.text}</pre>
        </section>
      ) : null}
      {tools.length ? (
        <section>
          <h4>{t("recovery.toolRecords")}</h4>
          {tools.map((tool) => (
            <Disclosure
              key={tool.id}
              variant="card"
              summary={
                <>
                  {operationTitle(t, tool)} ·{" "}
                  {t(
                    tool.status === "failed"
                      ? "tool.failed"
                      : tool.status === "running"
                        ? "assist.toolRunning"
                        : "assist.toolDone",
                  )}
                  {tool.exitCode !== null ? ` · ${t("recovery.exit", { code: tool.exitCode })}` : ""}
                </>
              }
            >
              {tool.input == null && tool.title ? <pre>{tool.title}</pre> : null}
              {tool.input != null ? (
                <>
                  <h5>{t("recovery.toolInput")}</h5>
                  <pre>{typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input, null, 2)}</pre>
                </>
              ) : null}
              {tool.output ? (
                <>
                  <h5>{t("recovery.toolOutput")}</h5>
                  <pre>{tool.output}</pre>
                </>
              ) : (
                <p>{t("recovery.noOutput")}</p>
              )}
            </Disclosure>
          ))}
        </section>
      ) : (
        <p>{t("recovery.noTools")}</p>
      )}
    </div>
  );
}
