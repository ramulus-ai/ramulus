import { formatDateTime, formatNumber } from "@ramulus/i18n/runtime";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import { Row, useSavedFlash } from "../controls.tsx";
import type { DirectoryProps } from "./Directory.tsx";

export function Invitations({ team, run, update, account: ownAccount }: DirectoryProps & { account: string }) {
  const t = useT(),
    shell = useShell(),
    locale = useLocale();
  const [account, setAccount] = useState("");
  const [inviting, setInviting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [manual, setManual] = useState("");
  const [copied, flash] = useSavedFlash();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (inviting && !window.matchMedia?.("(pointer: coarse)").matches) input.current?.focus();
  }, [inviting]);
  const hintId = useId();
  const existing = (value: string) => team.invites.some((i) => i.account === value.trim());
  const duplicate = !creating && existing(account);
  const self = account.trim() === ownAccount;
  const disabled = !account.trim() || self || duplicate || creating;
  const close = () => {
    setInviting(false);
    setAccount("");
    trigger.current?.focus();
  };
  return (
    <>
      <Row
        cls="tm-roster-heading"
        title={
          <span className="rt-title">
            {t("team.controls")} <span className="tm-count">{formatNumber(team.members.length, locale)}</span>
          </span>
        }
        sub={t(team.hosts.length ? "team.grantsHint" : "team.noHosts")}
      >
        <button
          ref={trigger}
          className={inviting ? "btn sm" : "btn sm primary"}
          type="button"
          aria-expanded={inviting}
          onClick={() => (inviting ? close() : setInviting(true))}
        >
          <Icon name={inviting ? "x" : "plus"} cls="sm" />
          {t(inviting ? "team.cancel" : "team.inviteMember")}
        </button>
      </Row>
      {inviting && (
        <form
          className="tm-invite"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled) return;
            run(async () => {
              setCreating(true);
              try {
                await update({ type: "invite", account: account.trim() });
                setExpanded(true);
                close();
              } finally {
                setCreating(false);
              }
            });
          }}
        >
          <div className="tm-row">
            <input
              className="input"
              ref={input}
              aria-label={t("team.account")}
              aria-describedby={hintId}
              aria-invalid={self}
              placeholder={t("team.account")}
              required
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={account}
              maxLength={100}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  close();
                }
              }}
              onChange={(event) => {
                setAccount(event.target.value);
                if (existing(event.target.value)) setExpanded(true);
              }}
            />
            <button className="btn primary sm" type="submit" aria-busy={creating} disabled={disabled}>
              {creating && <span className="spin" />}
              {t("team.createInvite")}
            </button>
          </div>
          <small id={hintId} role="status">
            {t(self ? "team.selfInvite" : duplicate ? "team.duplicateInvite" : "team.inviteNote")}
          </small>
        </form>
      )}
      {team.invites.length > 0 && (
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("team.pendingInvites")}
          trailing={formatNumber(team.invites.length, locale)}
          open={expanded}
          onToggle={(open) => {
            setExpanded(open);
            if (!open) setManual("");
          }}
        >
          {team.invites.map((i) => {
            const code = `${team.teamId}.${i.id}`;
            const done = copied === i.id;
            return (
              <Row
                key={i.id}
                cls="tm-pending"
                title={i.account}
                sub={t("team.until", {
                  time: formatDateTime(i.expiresAt, locale, {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  }),
                })}
                extra={
                  manual === i.id && (
                    <input
                      className="input sm"
                      readOnly
                      value={code}
                      aria-label={t("team.code")}
                      onFocus={(event) => event.target.select()}
                    />
                  )
                }
              >
                <button
                  type="button"
                  className="btn sm"
                  aria-label={`${t("team.copyInvite")} · ${i.account}`}
                  onClick={() =>
                    void writeClipboardText(code).then((ok) => {
                      if (ok) {
                        flash(i.id);
                        setManual("");
                      } else {
                        setManual(i.id);
                        shell.overlays.toast(t("common.copyFailed"), { kind: "err" });
                      }
                    })
                  }
                >
                  <Icon name={done ? "check" : "copy"} cls="sm" />
                  {t(done ? "msg.copied" : "team.copyInvite")}
                </button>
                <button
                  className="btn sm ghost"
                  type="button"
                  aria-label={`${t("team.cancelInvite")} · ${i.account}`}
                  onClick={() =>
                    run(async () => {
                      if (
                        await shell.overlays.confirm({
                          title: t("team.cancelInvite"),
                          body: t("team.cancelInviteBody", { name: i.account }),
                          ok: t("team.cancelInvite"),
                          danger: true,
                        })
                      )
                        await update({ type: "cancelInvite", id: i.id });
                    })
                  }
                >
                  {t("team.cancelInvite")}
                </button>
              </Row>
            );
          })}
        </Disclosure>
      )}
    </>
  );
}
