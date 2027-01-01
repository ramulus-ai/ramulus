import { createTeamServiceClient, HostRequestError } from "@ramulus/client";
import {
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  type TeamChange,
  type TeamDirectory,
  type TeamSharingStatus,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { BrandEmblem, Icon } from "../../icons.tsx";
import { type CloudAccountSnapshot, useCloudAccountState } from "../../model/use-cloud-account.ts";
import { isRemoteOnlyPlatform } from "../../platform.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { ReloadButton, useReloadFeedback } from "../../ui/ReloadButton.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import {
  deviceScope,
  forgetDevice,
  type LocalTeam,
  localDevice,
  saveDirectory,
  savedTeams,
  syncDevice,
} from "../../workbench/teams/device.ts";
import { errorText } from "../../workbench/teams/error.ts";
import { openTeamHost, useTeamDirectory } from "../../workbench/teams/sessions.ts";
import { MemberAvatar } from "../../workbench/teams/TeamMarks.tsx";
import { PageHead, Row, Seg } from "../controls.tsx";
import { openCloudSignInDialog } from "../host/CloudSignInDialog.tsx";
import { Hosts, JoinTeam, RegisterDevice, SignIn, TeamName } from "./Connect.tsx";
import { managedTeamService } from "./cloud.ts";
import { Directory, Inventory } from "./Directory.tsx";
import { MyHosts } from "./MyHosts.tsx";
import { machineRoutes, matchesMachine } from "./routes.ts";
import { Sharing } from "./Sharing.tsx";
import "./teams.css";

export type Run = (fn: () => Promise<unknown>) => void;
type Service = ReturnType<typeof createTeamServiceClient>;
type Login = { service: Service; issuer: string; list: Awaited<ReturnType<Service["list"]>> };
export default function TeamsPage() {
  const account = useCloudAccountState();
  const { session } = account;
  // Discard directory data, editable forms and pending results on an account change.
  return <TeamSettings key={JSON.stringify([session?.user.id, session?.sessionId])} account={account} />;
}

function TeamSettings({ account }: { account: CloudAccountSnapshot }) {
  const accountId = account.session?.user.id;
  const name = account.session?.user.displayName;
  const sessionId = account.session?.sessionId;
  const cloud = useMemo(
    () => (accountId ? managedTeamService(accountId, sessionId) : undefined),
    [accountId, sessionId],
  );
  const t = useT(),
    shell = useShell();
  const sources = useHostTree((s) => s.hostSources);
  const local = sources?.find((s) => s.local);
  const localClient = isRemoteOnlyPlatform(shell.platform)
    ? undefined
    : local
      ? shell.host.directory?.clientForHost?.(local.key)
      : sources?.length
        ? undefined
        : shell.host.client;
  const api = localClient?.teamSharing;
  // Recheck eligible sharing roots after returning from the Workbench workspace wizard.
  const workspaceCount = useHostTree(api ? (s) => s.workspaces.length : null);
  const [status, setStatus] = useState<TeamSharingStatus>();
  const [saved, setSaved] = useState<LocalTeam[]>([]);
  const [login, setLogin] = useState<Login>();
  const [team, setTeam] = useState<TeamDirectory>();
  const directory = useTeamDirectory();
  const [tab, setTab] = useState<"hosts" | "manage">("hosts");
  const [pickedHost, setPickedHost] = useState("");
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cloudState, setCloudState] = useState<"loading" | "failed" | "expired" | "idle">(cloud ? "loading" : "idle");
  const managed = !!login && login.service === cloud;
  const mine = managed && accountId && account.hostsAccountId === accountId ? account.hosts : [];
  const localRequest =
    status && !status.registration ? team?.requests?.find((r) => matchesMachine(status.host, r)) : undefined;
  const reload = useReloadFeedback(team?.teamId);
  const action = useRef(false);
  const epoch = useRef(0);
  const issuer = login?.issuer ?? "";
  const device = team ? saved.find((d) => d.id === deviceScope(issuer, team)) : undefined;
  const load = useCallback(async () => {
    const devices = await savedTeams();
    await directory.sync(devices);
    setSaved(devices);
  }, [directory]);
  useEffect(() => {
    void load().catch(() => setError(t("team.storage")));
  }, [load, t]);
  useEffect(() => {
    const abort = new AbortController();
    setStatus(undefined);
    // Skip the discarded mount during StrictMode replay or an immediate account switch.
    queueMicrotask(() => {
      if (!api || workspaceCount === undefined || abort.signal.aborted) return;
      void api
        .status(abort.signal)
        .then((value) => {
          if (!abort.signal.aborted) setStatus(value);
        })
        .catch(() => {});
    });
    return () => abort.abort();
  }, [api, workspaceCount]);
  const run = async (fn: () => Promise<unknown>, useCloud = managed) => {
    if (action.current) return;
    action.current = true;
    epoch.current++;
    setCloudState((state) => (state === "loading" ? "idle" : state));
    setBusy(true);
    setError("");
    try {
      await fn();
      setOffline(false);
      return true;
    } catch (e) {
      if (useCloud && e instanceof HostRequestError && e.status === 401) {
        setLogin(undefined);
        setTeam(undefined);
        setCloudState("expired");
      } else setError(errorText(t, e));
    } finally {
      setBusy(false);
      action.current = false;
    }
  };
  const select = useCallback(
    async (session: Login, id?: string, valid: () => boolean = () => true) => {
      const next = id ? await session.service.get(id) : undefined;
      if (!valid()) return;
      if (next && (await syncDevice(session.issuer, next))) await load();
      if (!valid()) return;
      setLogin(session);
      setTeam(next);
    },
    [load],
  );
  const activeService = login?.service;
  useEffect(() => {
    if (!cloud || activeService || cloudState !== "loading") return;
    let cancelled = false;
    const version = epoch.current;
    const valid = () => !cancelled && epoch.current === version;
    queueMicrotask(async () => {
      if (!valid()) return;
      try {
        const list = await cloud.list();
        if (!valid()) return;
        if (list.account !== accountId) throw new HostRequestError(401, "team_auth", "team_auth");
        await select({ service: cloud, issuer: DEFAULT_CLOUD_CONTROL_PLANE_URL, list }, list.teams[0]?.teamId, valid);
        if (valid()) setCloudState("idle");
      } catch (e) {
        if (valid()) setCloudState(e instanceof HostRequestError && e.status === 401 ? "expired" : "failed");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cloud, cloudState, activeService, accountId, select]);
  const refresh = async (id = team?.teamId) => {
    if (!login) return;
    const list = await login.service.list();
    await select({ ...login, list }, list.teams.some((tm) => tm.teamId === id) ? id : undefined);
    if (api) setStatus(await api.status().catch(() => undefined));
  };
  const update = async (change: TeamChange) => {
    if (!login || !team) throw Error("Team required");
    await login.service.update(team, change);
    // These changes affect only this directory. The team list and local sharing configuration are unchanged.
    if (
      change.type === "requestHost" ||
      (change.type === "removeHost" && team.requests?.some((r) => r.enrollmentId === change.enrollmentId)) ||
      change.type === "grant" ||
      change.type === "role" ||
      change.type === "invite" ||
      change.type === "cancelInvite"
    ) {
      await select(login, team.teamId);
      return;
    }
    if (change.type === "remove" && change.memberId === team.me.memberId && device) {
      await forgetDevice(device.id);
      await load();
    }
    await refresh();
  };
  // Poll the small directory only while the management view is open. Host data has its own subscription.
  useEffect(() => {
    if (!team || !login) return;
    let stopped = false,
      waiting = false;
    const timer = setInterval(
      async () => {
        if (waiting || action.current || document.hidden) return;
        const before = epoch.current;
        waiting = true;
        try {
          const current = await login.service.get(team.teamId);
          if (stopped || before !== epoch.current || action.current) return;
          if (JSON.stringify(current) !== JSON.stringify(team)) {
            setTeam(current);
            // A rejoined account can have a new membership. Never reuse the former member’s key for it.
            if (device && device.id === deviceScope(login.issuer, current)) {
              await saveDirectory(login.issuer, current, device.key);
              await load();
            }
          }
          setOffline(false);
        } catch (e) {
          if (stopped || before !== epoch.current) return;
          if (e instanceof HostRequestError && [401, 403, 404].includes(e.status)) {
            setLogin(undefined);
            setTeam(undefined);
            if (managed && e.status === 401) setCloudState("expired");
            else {
              if (managed) setCloudState("failed");
              setError(errorText(t, e));
            }
            if (device && e.status === 403 && e.code === "team_denied") {
              await forgetDevice(device.id);
              await load();
            }
          } else setOffline(true);
        } finally {
          waiting = false;
        }
      },
      team.hosts.some((h) => h.confirmed && h.applied < h.revision) ? 2500 : team.requests?.length ? 10000 : 30000,
    );
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [team, login, device, load, t, managed]);
  const identity = team?.me.name ?? (managed && name ? name : login?.list.account);
  const savedRows = saved.map((item) => (
    <section className={login ? "tm-saved" : "set-group"} key={item.id}>
      <Row
        leading={<TeamName name={item.name} id={item.id} />}
        title={item.name}
        sub={item.issuer === DEFAULT_CLOUD_CONTROL_PLANE_URL ? item.memberName : `${item.memberName} · ${item.issuer}`}
      >
        <button
          type="button"
          className="btn sm ghost"
          onClick={() =>
            run(async () => {
              if (
                await shell.overlays.confirm({
                  title: t("team.forget"),
                  body: t("team.forgetBody"),
                  ok: t("team.forget"),
                  danger: true,
                })
              ) {
                await forgetDevice(item.id);
                await load();
              }
            })
          }
        >
          {t("team.forget")}
        </button>
      </Row>
      {item.id !== device?.id && <Hosts local={item} />}
    </section>
  ));
  return (
    <div className="tm">
      <div className="tm-header" data-compact={managed && login.list.teams.length > 0}>
        <PageHead
          title={t("team.title")}
          lead={
            login &&
            !managed && (
              <span className="ell" title={issuer}>
                {issuer}
              </span>
            )
          }
          actions={
            login && (
              <>
                <button
                  type="button"
                  className="btn ghost sm tm-copy-id"
                  data-tip={t("team.accountCopy")}
                  aria-label={`${identity} · ${t("team.accountCopy")}`}
                  title={login.list.account}
                  onClick={() =>
                    void writeClipboardText(login.list.account).then((ok) =>
                      shell.overlays.toast(
                        t(ok ? "msg.copied" : "common.copyFailed"),
                        ok ? undefined : { kind: "err" },
                      ),
                    )
                  }
                >
                  {team ? <MemberAvatar id={team.me.memberId} name={team.me.name} /> : <Icon name="user" cls="sm" />}
                  <span className="ell">{identity}</span>
                  <Icon name="copy" cls="xs" />
                </button>
                {!managed && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => {
                      epoch.current++;
                      setTeam(undefined);
                      setLogin(undefined);
                      setError("");
                      setOffline(false);
                      setTab("hosts");
                      if (cloud) setCloudState("loading");
                    }}
                  >
                    {t(cloud ? "team.cloudReturn" : "team.signout")}
                  </button>
                )}
                <ReloadButton
                  phase={reload.phase}
                  disabled={busy || reload.phase === "spinning"}
                  label={t("team.refresh")}
                  onClick={() => void reload.run(async () => !!(await run(() => refresh())))}
                />
              </>
            )
          }
        />
        {login && login.list.teams.length > 0 && (
          <div className="tm-switch">
            <button
              className="btn ghost tm-picker"
              disabled={busy}
              type="button"
              aria-haspopup="menu"
              aria-label={team ? `${t("team.select")} · ${team.name}` : t("team.select")}
              onClick={(event) => {
                const pick = (id?: string) => {
                  if (id === team?.teamId) return;
                  void run(async () => {
                    await select(login, id);
                    setPickedHost("");
                    setTab("hosts");
                  });
                };
                shell.overlays.menu(
                  event.currentTarget,
                  [
                    ...login.list.teams.map((item) => ({
                      label: item.name,
                      mark: <TeamName name={item.name} id={item.teamId} />,
                      checked: item.teamId === team?.teamId,
                      run: () => pick(item.teamId),
                    })),
                    { sep: true },
                    { icon: "plus", label: t("team.newTeam"), run: () => pick() },
                  ],
                  { align: "start", toggle: true },
                );
              }}
            >
              {team && <TeamName name={team.name} id={team.teamId} />}
              <span className="ell">{team?.name ?? t("team.newTeam")}</span>
              <Icon name="down" cls="sm" />
            </button>
            {team && (
              <Seg
                disabled={busy}
                label={t("team.title")}
                value={tab}
                options={[
                  [
                    "hosts",
                    <>
                      <Icon name="server" />
                      {t("team.hosts")}
                    </>,
                  ],
                  [
                    "manage",
                    <>
                      <Icon name={team.me.role === "admin" ? "sliders" : "user"} />
                      {t(team.me.role === "admin" ? "team.manage" : "team.controls")}
                    </>,
                  ],
                ]}
                onChange={setTab}
              />
            )}
          </div>
        )}
      </div>
      {error && (
        <p className="tm-error" role="alert">
          {error}
        </p>
      )}
      {offline && (
        <p className="tm-note" role="status">
          {t("team.notice")}
        </p>
      )}
      <fieldset disabled={busy} aria-busy={busy} className="tm-body">
        {!login ? (
          <>
            {savedRows}
            <section className="set-group">
              <Row
                leading={<BrandEmblem size={32} />}
                title={t("team.cloud")}
                sub={
                  cloudState === "loading" ? (
                    <span role="status">{t("team.cloudWait")}</span>
                  ) : cloudState === "failed" ? (
                    <span role="status">{t("team.cloudFailed")}</span>
                  ) : cloudState === "expired" ? (
                    t("team.cloudExpired")
                  ) : (
                    t("team.welcomeHint")
                  )
                }
              >
                {cloudState === "loading" ? (
                  <span className="spin" />
                ) : !cloud || cloudState === "expired" ? (
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() =>
                      openCloudSignInDialog(shell, {
                        onSignedIn: () => {
                          setError("");
                          setCloudState("loading");
                        },
                      })
                    }
                  >
                    {t("team.cloudLogin")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setError("");
                      setCloudState("loading");
                    }}
                  >
                    {t("common.retry")}
                  </button>
                )}
              </Row>
            </section>
          </>
        ) : !team ? (
          <JoinTeam
            create={(name) =>
              run(async () => {
                await refresh((await login.service.create(name)).teamId);
                setTab("manage");
              })
            }
            join={(code) =>
              run(async () => {
                await refresh((await login.service.accept(code)).teamId);
                setTab("hosts");
              })
            }
          />
        ) : tab === "hosts" ? (
          <section className="set-group">
            {device ? (
              <Hosts local={device} admin={team.me.role === "admin"} />
            ) : (
              <RegisterDevice
                key={deviceScope(issuer, team)}
                member={team.me}
                name={status?.host.name ?? (localClient ? local?.host?.name : undefined)}
                hosts={team.hosts.filter((h) => h.issuer === issuer && h.teamId === team.teamId)}
                register={(name, selected) =>
                  run(async () => {
                    await localDevice(issuer, team, async (key) => {
                      await login.service.update(team, { type: "device", name, publicKey: key.publicKey }, key);
                      const current = await login.service.get(team.teamId);
                      setTeam(current);
                      return current;
                    });
                    await load();
                    if (selected) {
                      const source = directory.store
                        .getState()
                        .find(
                          (row) =>
                            row.scope === deviceScope(issuer, team) &&
                            row.host.enrollmentId === selected.enrollmentId &&
                            matchesMachine(selected, row.host),
                        );
                      if (source) openTeamHost(shell, source);
                      else setError(t("team.accessChanged"));
                    }
                  })
                }
              />
            )}
          </section>
        ) : (
          <Directory
            key={deviceScope(issuer, team)}
            account={login.list.account}
            pickedHost={pickedHost}
            onPickHost={setPickedHost}
            team={team}
            run={run}
            update={update}
          />
        )}
        <section className="set-group tm-connections">
          {api && status && (!status.registration || !team || tab === "manage") && (
            <Sharing
              key={JSON.stringify([
                status.host.hostId,
                status.revision,
                team && deviceScope(issuer, team),
                tab,
                localRequest?.enrollmentId,
              ])}
              routes={machineRoutes(
                status,
                localClient?.baseUrl,
                mine.find((h) => h.hostId === status.host.hostId),
              )}
              request={localRequest}
              withdraw={(enrollmentId) => run(() => update({ type: "removeHost", enrollmentId }))}
              busy={busy}
              onShared={(enrollmentId) => {
                setPickedHost(enrollmentId);
                setTab("manage");
              }}
              status={status}
              api={api}
              setStatus={setStatus}
              team={team}
              issuer={issuer}
              run={run}
              refresh={async () => {
                if (login && team) await select(login, team.teamId);
              }}
              enroll={async (origin, routes) => {
                if (!team || !login) throw Error("Team required");
                await login.service.update(team, {
                  type: "enroll",
                  host: { ...status.host, origin, ...(routes && { routes }) },
                });
                const next = await login.service.get(team.teamId);
                setTeam(next);
                return next;
              }}
            />
          )}
          {team?.me.role === "admin" && (
            <MyHosts
              key={deviceScope(issuer, team)}
              account={managed ? account : undefined}
              entries={mine}
              sources={sources}
              team={team}
              status={status}
              run={run}
              update={update}
            />
          )}
          {team && tab === "manage" && <Inventory team={team} run={run} update={update} />}
          {login && saved.length > 0 && (
            <Disclosure variant="section" className="set-disc-in-group" summary={t("team.saved")}>
              {savedRows}
            </Disclosure>
          )}
          {(!login || managed) && (
            <SignIn
              busy={busy}
              login={(url, key) => {
                setCloudState("idle");
                void run(async () => {
                  const service = createTeamServiceClient(url, key);
                  const list = await service.list();
                  await select({ issuer: url, service, list }, list.teams[0]?.teamId);
                  setTab("hosts");
                }, false);
              }}
            />
          )}
        </section>
      </fieldset>
    </div>
  );
}
