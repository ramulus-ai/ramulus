import type { HostClient } from "@ramulus/client";
import {
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  isLoopbackHostname,
  type TeamDirectory,
  type TeamHostRequest,
  TeamRegistration,
  type TeamRoute,
  type TeamSharingStatus,
} from "@ramulus/core";
import { formatDateTime, formatList } from "@ramulus/i18n/runtime";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { WizardFooter, WizardOptionCard, WizardOptionGroup, WizardSection, WizardStep } from "../../ui/Wizard.tsx";
import { HostMark, MemberAvatar } from "../../workbench/teams/TeamMarks.tsx";
import { Row } from "../controls.tsx";
import { matchesMachine, originOf } from "./routes.ts";
import type { Run } from "./TeamsPage.tsx";

export function Sharing({
  routes,
  request,
  withdraw,
  busy,
  onShared,
  status,
  api,
  team,
  issuer,
  run,
  setStatus,
  enroll,
  refresh,
}: {
  routes: TeamRoute[];
  request?: TeamHostRequest | undefined;
  withdraw?: (id: string) => void;
  busy: boolean;
  onShared: (enrollmentId: string) => void;
  status: TeamSharingStatus;
  api: NonNullable<HostClient["teamSharing"]>;
  team: TeamDirectory | undefined;
  issuer: string;
  run: Run;
  setStatus: (v: TeamSharingStatus) => void;
  enroll: (origin: string, routes?: TeamRoute[]) => Promise<TeamDirectory>;
  refresh: () => Promise<void>;
}) {
  const t = useT(),
    locale = useLocale(),
    shell = useShell();
  const { registration, host, workspaceOptions, runner, revision, enabled } = status;
  const [editing, setEditing] = useState(false);
  const [choices, setChoices] = useState<TeamRoute[]>([]);
  const [paths, setPaths] = useState<TeamRoute[]>([]);
  const [manual, setManual] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [address, setAddress] = useState(registration?.origin ?? "");
  const [selected, setSelected] = useState(
    status.workspaceIds.filter((id) => workspaceOptions.some((w) => w.id === id && !w.replacement)),
  );
  const [fileWrite, setFileWrite] = useState(!!status.fileWrite);
  const [gitDiff, setGitDiff] = useState(!!status.gitDiff);
  const [ceiling, setCeiling] = useState(status.ceiling);
  const panel = useRef<HTMLElement>(null);
  const addressHint = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  useLayoutEffect(() => {
    if (!editing) {
      if (restore.current) trigger.current?.focus();
      restore.current = false;
      return;
    }
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [editing]);
  if (!registration && team?.me.role !== "admin") return null;
  // This device may still control its local sharing while signed out or viewing another team.
  const sameTeam = !registration || (registration.teamId === team?.teamId && registration.issuer === issuer);
  const operator = sameTeam && team?.me.role === "admin" ? team.me : undefined;
  const save = async (reg: TeamRegistration | null, active: boolean, edit = false) => {
    const next = await api.update({
      revision,
      registration: reg,
      enabled: active,
      workspaceIds: reg ? (edit ? selected : status.workspaceIds) : [],
      ...(edit && {
        confirmRoots: Object.fromEntries(
          workspaceOptions.flatMap((w) => (w.replacement && selected.includes(w.id) ? [[w.id, w.replacement]] : [])),
        ),
      }),
      ...(reg && (edit ? ceiling === "collaborate" && fileWrite : status.fileWrite) && { fileWrite: true }),
      ...(reg && (edit ? gitDiff : status.gitDiff) && { gitDiff: true }),
      ceiling: reg ? (edit ? ceiling : status.ceiling) : "read",
    });
    setStatus(next);
    setEditing(false);
    if (!registration && reg) onShared(reg.enrollmentId);
    if (team && sameTeam && (!registration || !reg)) await refresh();
  };
  const share = async () => {
    if (registration) return save(registration, true, true);
    const nominated = manual ? [] : paths;
    let entry: unknown = pending;
    if (request) entry = { ...request, origin, routes: nominated };
    else if (!pending) {
      const directory = await enroll(origin, nominated.length ? nominated : undefined);
      entry = directory.hosts.find((h) => h.hostId === host.hostId);
    }
    const reg = TeamRegistration.parse(entry);
    if (
      reg.issuer !== issuer ||
      reg.teamId !== team?.teamId ||
      !matchesMachine(reg, host) ||
      reg.origin !== origin ||
      JSON.stringify(reg.routes ?? []) !== JSON.stringify(nominated)
    )
      throw Error("Mismatched team registration");
    await save(reg, true, true);
  };
  const pending = team?.hosts.find((h) => h.hostId === host.hostId);
  const spaceName = (space: TeamSharingStatus["workspaceOptions"][number]) =>
    workspaceOptions.some((other) => other.id !== space.id && other.name === space.name)
      ? `${space.name} · ${space.id}`
      : space.name;
  const fixed = registration ?? pending;
  const origin = fixed?.origin ?? (manual ? originOf(address) : (paths[0]?.origin ?? ""));
  const invalid = touched && !!address.trim() && !origin;
  const loopback = origin && isLoopbackHostname(new URL(origin).hostname);
  const needsWorkspace = !registration && !workspaceOptions.length;
  const destination = registration?.issuer ?? issuer;
  const destinationName = registration?.teamName ?? team?.name ?? "";
  const target = (
    <>
      {destinationName}
      {destination !== DEFAULT_CLOUD_CONTROL_PLANE_URL && <> · {destination}</>}
    </>
  );
  const edit = () => {
    const candidates = fixed ? (fixed.routes ?? []) : routes;
    setChoices(candidates);
    setPaths(candidates);
    setManual(!candidates.length);
    setSelected(status.workspaceIds.filter((id) => workspaceOptions.some((w) => w.id === id && !w.replacement)));
    setGitDiff(!!status.gitDiff);
    setFileWrite(!!status.fileWrite);
    setCeiling(runner ? status.ceiling : "read");
    setTouched(false);
    setAddress(fixed?.origin ?? "");
    restore.current = true;
    setEditing(true);
  };
  if (!editing) {
    const row = (
      <Row
        cls="tm-local"
        leading={<HostMark host={host} />}
        title={
          <span className="rt-title">
            {host.name}
            {request && (
              <small className="tm-sync" data-pending="true">
                <Icon name="clock" />
                {t("team.requestHere")}
              </small>
            )}
            {registration && (
              <span className="tm-badge" data-level={enabled ? "collaborate" : "none"}>
                <Icon name={enabled ? "check" : "pause"} />
                {t(enabled ? "team.enabled" : "team.paused")}
              </span>
            )}
          </span>
        }
        sub={
          registration ? (
            <>
              {t("team.shared")} · {target}
              <br />
              {formatList(workspaceOptions.filter((w) => status.workspaceIds.includes(w.id)).map(spaceName), locale)} ·{" "}
              {t("team.ceiling")} · {t(`team.${status.ceiling}`)}
            </>
          ) : needsWorkspace ? (
            t("team.noSpaces")
          ) : request ? (
            <span role="status">
              {destinationName} ·{" "}
              {t("team.until", {
                time: formatDateTime(request.expiresAt, locale, { hour: "numeric", minute: "2-digit" }),
              })}
            </span>
          ) : (
            t("team.shareTo", { name: destinationName })
          )
        }
      >
        {request && withdraw && (
          <button className="btn sm ghost" type="button" onClick={() => withdraw(request.enrollmentId)}>
            {t("team.cancelRequest")}
          </button>
        )}
        {registration ? (
          <>
            <button
              className="btn sm"
              type="button"
              onClick={() => {
                if (!enabled && (workspaceOptions.some((w) => w.replacement) || (!runner && ceiling === "collaborate")))
                  edit();
                else run(() => save(registration, !enabled));
              }}
            >
              <Icon name={enabled ? "pause" : "play"} cls="sm" />
              {t(enabled ? "team.pause" : "team.resume")}
            </button>
            <button
              className="ibtn"
              type="button"
              ref={trigger}
              aria-label={t("team.shared")}
              aria-haspopup="menu"
              onClick={(e) =>
                shell.overlays.menu(
                  e.currentTarget,
                  [
                    { label: t("team.change"), icon: "sliders", run: edit },
                    { sep: true },
                    {
                      label: t("team.leave"),
                      icon: "x",
                      danger: true,
                      run: () =>
                        run(async () => {
                          if (
                            await shell.overlays.confirm({
                              title: t("team.leave"),
                              body: t("team.leaveBody"),
                              ok: t("team.leave"),
                              danger: true,
                            })
                          )
                            await save(null, false);
                        }),
                    },
                  ],
                  { align: "end", toggle: true },
                )
              }
            >
              <Icon name="more" />
            </button>
          </>
        ) : needsWorkspace ? (
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              shell.actions.addWorkspace(null, { initialMode: "empty", returnLabel: t("team.backToTeams") })
            }
          >
            <Icon name="folderPlus" cls="sm" />
            {t("create.addWorkspace")}
          </button>
        ) : (
          <button ref={trigger} className={request ? "btn primary sm" : "btn sm"} type="button" onClick={edit}>
            <Icon name={request ? "sliders" : "plus"} cls="sm" />
            {t(request ? "team.reviewHost" : "team.addHost")}
          </button>
        )}
      </Row>
    );
    if (registration && team && !operator)
      return (
        <Disclosure
          variant="section"
          className="set-disc-in-group"
          summary={t("team.local")}
          open={localOpen}
          onToggle={setLocalOpen}
        >
          {row}
        </Disclosure>
      );
    return row;
  }
  return (
    <section ref={panel} className="tm-panel tm-sharing" tabIndex={-1} aria-label={t("team.share")}>
      <div className="tm-destination">
        <div className="tm-member">
          <HostMark host={host} />
          <div className="tm-summary">
            <strong>{host.name}</strong>
            <small>
              {t("team.shareTo", { name: destinationName })}
              {destination !== DEFAULT_CLOUD_CONTROL_PLANE_URL && <> · {destination}</>}
            </small>
          </div>
        </div>
        {operator && (
          <div className="tm-member tm-operator">
            <MemberAvatar id={operator.memberId} name={operator.name} />
            <div className="tm-summary">
              <strong>{t("team.self", { name: operator.name })}</strong>
              <small>{t("team.admin")}</small>
            </div>
          </div>
        )}
      </div>
      <WizardStep stepKey="scope">
        <WizardSection
          title={t("team.scope")}
          aside={
            !runner && (
              <span className="tm-badge" data-tip={t("team.runnerHint")} title={t("team.runnerHint")}>
                <Icon name="read" />
                {t("team.read")}
              </span>
            )
          }
        >
          <WizardOptionGroup mode="check" label={t("team.scope")}>
            {workspaceOptions.map((w) => (
              <WizardOptionCard
                key={w.id}
                compact
                mode="check"
                icon="folder"
                title={spaceName(w)}
                description={w.replacement ? t("team.rootChanged") : undefined}
                selected={selected.includes(w.id)}
                onSelect={() =>
                  setSelected((ids) => (ids.includes(w.id) ? ids.filter((id) => id !== w.id) : [...ids, w.id]))
                }
              />
            ))}
          </WizardOptionGroup>
          <small>{t(workspaceOptions.length ? "team.shareHint" : "team.noSpaces")}</small>
        </WizardSection>
        <WizardOptionCard
          compact
          mode="check"
          icon="compare"
          title={t("team.diff")}
          description={t("team.diffHint")}
          selected={gitDiff}
          onSelect={() => setGitDiff(!gitDiff)}
        />
        {runner && (
          <WizardSection title={t("team.ceiling")}>
            <WizardOptionGroup label={t("team.ceiling")} layout="grid">
              {(["read", "collaborate"] as const).map((level) => (
                <WizardOptionCard
                  key={level}
                  compact
                  icon={level === "read" ? "read" : "pen"}
                  title={t(`team.${level}`)}
                  description={t(level === "read" ? "team.readDetails" : "team.collaborateDetails")}
                  selected={level === ceiling}
                  onSelect={() => setCeiling(level)}
                />
              ))}
            </WizardOptionGroup>
            {ceiling === "collaborate" && (
              <WizardOptionCard
                compact
                mode="check"
                icon="edit"
                title={t("team.fileWrite")}
                description={t("team.fileWriteHint")}
                selected={fileWrite}
                onSelect={() => setFileWrite(!fileWrite)}
              />
            )}
          </WizardSection>
        )}
        <div className="tm-routes">
          {fixed ? (
            <div className="tm-route-value">
              <strong>{t("team.connection")}</strong>
              <small>
                {paths.length
                  ? formatList(
                      paths.map((r) => r.origin),
                      locale,
                    )
                  : origin}
              </small>
            </div>
          ) : (
            <>
              {choices.length > 0 && (
                <Disclosure
                  variant="section"
                  summary={
                    <span className="tm-route-value">
                      <strong>
                        {t(manual ? "team.otherAddress" : paths.length > 1 ? "team.autoRoute" : "team.connection")}
                      </strong>
                      {!manual && (
                        <small>
                          {formatList(
                            paths.map((r) => r.origin),
                            locale,
                          )}
                        </small>
                      )}
                    </span>
                  }
                >
                  <WizardOptionGroup mode="check" label={t("team.connection")}>
                    {choices.map((route) => (
                      <WizardOptionCard
                        compact
                        mode="check"
                        key={route.origin}
                        title={route.kind === "tailscale" ? t("host.path.tailscale") : t("host.path.direct")}
                        description={route.origin}
                        selected={!manual && paths.includes(route)}
                        onSelect={() => {
                          if (manual) setPaths([route]);
                          else
                            setPaths((prev) =>
                              prev.includes(route) ? prev.filter((x) => x !== route) : [...prev, route],
                            );
                          setManual(false);
                        }}
                      />
                    ))}
                  </WizardOptionGroup>
                  <div className="tm-fleet-head">
                    <small>
                      {t(manual ? "team.setupRoute" : paths.length ? "team.routeHint" : "team.selectRoute")}
                    </small>
                    {!manual && (
                      <button type="button" className="btn ghost sm" onClick={() => setManual(true)}>
                        {t("team.otherAddress")}
                      </button>
                    )}
                  </div>
                </Disclosure>
              )}
              {manual && (
                <>
                  <label>
                    {t("team.address")}
                    <input
                      className="input"
                      type="url"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-describedby={addressHint}
                      aria-invalid={invalid}
                      onBlur={() => setTouched(true)}
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder="https://"
                    />
                  </label>
                  <div className="tm-fleet-head">
                    <small
                      id={addressHint}
                      role={invalid ? "alert" : "status"}
                      className={invalid ? "tm-error" : undefined}
                    >
                      {t(invalid ? "team.invalidOrigin" : loopback ? "team.loopback" : "team.setupRoute")}
                    </small>
                    {!origin && (
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => shell.openSettings("host", "remoteAccess.title")}
                      >
                        {t("remoteAccess.title")}
                        <Icon name="arrowR" cls="xs" />
                      </button>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
        {!registration && <small>{t("team.grantAfterShare")}</small>}
      </WizardStep>
      <WizardFooter
        onCancel={() => setEditing(false)}
        primaryType="button"
        primaryLabel={t("team.confirmShare")}
        primaryBusy={busy}
        primaryDisabled={!origin || !selected.length || (!runner && ceiling === "collaborate")}
        onPrimary={() => run(share)}
      />
    </section>
  );
}
