import { type TeamHostEntry, type TeamMember, TeamOrigin } from "@ramulus/core";
import { useId, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { getDefaultDeviceName, useDeviceEnvironment } from "../../shell/environment.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import { formDialog } from "../../ui/form-dialog.tsx";
import type { LocalTeam } from "../../workbench/teams/device.ts";
import { openTeamHost, useTeamSources } from "../../workbench/teams/sessions.ts";
import { Access, HostMark, MemberAvatar } from "../../workbench/teams/TeamMarks.tsx";
import { Row, Seg } from "../controls.tsx";

export function SignIn({ busy, login }: { busy: boolean; login: (url: string, key: string) => void }) {
  const t = useT();
  const [address, setAddress] = useState("");
  const [touched, setTouched] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const url = address.trim().replace(/\/$/, "");
  const valid = TeamOrigin.safeParse(url).success;
  const invalid = touched && !!address.trim() && !valid;
  const form = (
    <form
      className="tm-sign-in"
      onSubmit={(e) => {
        e.preventDefault();
        const input = e.currentTarget.elements.namedItem("key") as HTMLInputElement;
        if (!valid || !input.value.trim()) return;
        login(url, input.value.trim());
        input.value = "";
        setHasKey(false);
      }}
    >
      <Row
        title={t("team.service")}
        sub={
          invalid ? (
            <span className="tm-error" role="alert">
              {t("team.invalidOrigin")}
            </span>
          ) : undefined
        }
      >
        <input
          className="input"
          type="url"
          aria-label={t("team.service")}
          required
          placeholder="https://"
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={invalid}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onBlur={() => setTouched(true)}
        />
      </Row>
      <Row title={t("team.key")} sub={t("team.keyNote")}>
        <input
          className="input"
          type="password"
          aria-label={t("team.key")}
          name="key"
          required
          autoComplete="off"
          onChange={(e) => setHasKey(!!e.target.value.trim())}
        />
      </Row>
      <Row>
        <button type="submit" className="btn primary" disabled={busy || !valid || !hasKey}>
          {t(busy ? "team.loginPending" : "team.login")}
        </button>
      </Row>
    </form>
  );
  return (
    <Disclosure variant="section" className="set-disc-in-group" summary={t("team.loginOther")}>
      {form}
    </Disclosure>
  );
}

export function RegisterDevice({
  member,
  register,
  hosts = [],
  name,
}: {
  member: TeamMember;
  register: (name: string, host?: TeamHostEntry) => void;
  hosts?: TeamHostEntry[];
  name?: string | undefined;
}) {
  const t = useT();
  const shell = useShell();
  const env = useDeviceEnvironment();
  const [edited, setLabel] = useState<string>();
  const label = edited ?? name ?? getDefaultDeviceName(env.os, env.formFactor);
  const available = hosts.filter((h) => h.confirmed && h.level !== "none");
  const rename = () =>
    formDialog(shell.overlays, {
      title: t("team.renameDevice"),
      fields: [{ id: "device", label: t("team.deviceName"), value: label, maxLength: 100 }],
      ok: t("team.save"),
      submit: async ({ device }) => {
        if (!device?.trim()) return { field: "device", message: t("team.deviceRequired") };
        setLabel(device.trim());
        return null;
      },
    });
  return (
    <>
      <Row
        cls="tm-register"
        leading={<MemberAvatar id={member.memberId} name={member.name} />}
        title={t("team.connectAs", { name: member.name })}
        sub={t("team.deviceHint")}
      >
        <button
          type="button"
          className="btn ghost sm tm-device-name"
          onClick={rename}
          aria-label={`${t("team.renameDevice")} · ${label}`}
          data-tip={t("team.renameDevice")}
        >
          <Icon name="monitor" cls="sm" />
          <span className="ell">{label}</span>
          <Icon name="pen" cls="xs" />
        </button>
        <button
          type="button"
          className={available.length ? "btn ghost sm" : "btn primary sm"}
          onClick={() => register(label)}
        >
          {t(available.length ? "team.registerOnly" : "team.register")}
        </button>
      </Row>
      {available.map((h) => (
        <HostRow key={h.enrollmentId} host={h} label={t("team.registerOpen")} open={() => register(label, h)} />
      ))}
    </>
  );
}

function HostRow({
  host,
  level,
  label,
  open,
  connecting,
  activeOrigin,
}: {
  host: TeamHostEntry;
  level?: TeamHostEntry["level"] | undefined;
  label: string;
  open: () => void;
  connecting?: boolean | undefined;
  activeOrigin?: string | undefined;
}) {
  const t = useT();
  const origin = activeOrigin ?? host.origin;
  const automatic = !activeOrigin && (host.routes?.length ?? 0) > 1;
  return (
    <Row
      cls="tm-machine"
      leading={<HostMark host={host} />}
      title={
        <span className="rt-title">
          {host.name}
          {level && <Access level={level} />}
        </span>
      }
      sub={
        <span className="tm-link-info" title={origin}>
          {!level && (
            <span title={t("team.grantsHint")}>
              {t("team.grantLabel", { access: t(`team.${host.level}`) })}
              <span className="tm-separator"> · </span>
            </span>
          )}
          <span className="tm-endpoint">{automatic ? t("team.autoRoute") : new URL(origin).host}</span>
        </span>
      }
    >
      <button type="button" className="btn sm" disabled={connecting} onClick={open}>
        {label}
        <Icon name="arrowR" cls="xs" />
      </button>
    </Row>
  );
}

export function Hosts({ local, admin }: { local: LocalTeam; admin?: boolean }) {
  const t = useT();
  const api = useShell();
  const sources = useTeamSources().filter((row) => row.scope === local.id);
  if (!sources.length)
    return (
      <EmptyState
        scene="agent-tree"
        surface="section"
        title={t("team.empty")}
        body={t(admin ? "team.hostAdminHint" : "team.hostHint")}
      />
    );
  return (
    <>
      {sources.map((source) => {
        const { id, host, session, connecting, offline } = source;
        return (
          <HostRow
            key={id}
            host={host}
            activeOrigin={session?.connection.activeOrigin}
            level={offline ? undefined : session?.view.level}
            connecting={connecting}
            open={() => openTeamHost(api, source)}
            label={t(connecting ? "team.loading" : session ? "shell.enterDest" : "team.open")}
          />
        );
      })}
    </>
  );
}

export function JoinTeam({ create, join }: { create: (value: string) => void; join: (value: string) => void }) {
  const t = useT();
  const [mode, setMode] = useState<"create" | "join">("join");
  const [values, setValues] = useState({ join: "", create: "" });
  const creating = mode === "create";
  const label = t(creating ? "team.name" : "team.code");
  const hintId = useId();
  return (
    <form
      className="set-group tm-panel tm-join"
      onSubmit={(e) => {
        e.preventDefault();
        const value = values[mode].trim();
        if (value) (creating ? create : join)(value);
      }}
    >
      <Seg
        value={mode}
        label={t("team.newTeam")}
        options={[
          ["join", t("team.join")],
          ["create", t("team.create")],
        ]}
        onChange={setMode}
      />
      <p id={hintId}>{t(creating ? "team.createTip" : "team.joinTip")}</p>
      <div className="tm-row">
        <input
          className="input"
          aria-label={label}
          placeholder={label}
          aria-describedby={hintId}
          value={values[mode]}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={creating}
          maxLength={creating ? 100 : 257}
          required
          onChange={(e) => setValues({ ...values, [mode]: e.target.value })}
        />
        <button className="btn primary" type="submit" disabled={!values[mode].trim()}>
          {" "}
          {t(creating ? "team.create" : "team.join")} <Icon name="arrowR" cls="sm" />
        </button>
      </div>
    </form>
  );
}

export function TeamName({ id, name }: { id: string; name: string }) {
  return <EntityAvatar name={name} seed={id} size="lg" avatar={{ kind: "icon", tone: "auto", icon: "tree" }} />;
}
