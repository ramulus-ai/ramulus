import type { TeamSnapshot, TeamThread } from "@ramulus/core";
import { formatRelativeShort } from "@ramulus/i18n/runtime";
import { useLocale, useT } from "../../i18n.tsx";
import { Glyph, Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import {
  MobileConversationRow,
  MobileProjectHeading,
  MobileWorkspaceHeading,
} from "../../shell/MobileConversationRow.tsx";
import { SidebarCollapse } from "../../shell/SidebarPrimitives.tsx";
import { TreeRow } from "../../shell/TreeRow.tsx";
import { activeKey } from "../../state/layout.ts";
import { type StatusFilter, useUi } from "../../state/ui-store.ts";
import { Collapsible } from "../../ui/Collapsible.tsx";
import { EntityAvatar } from "../../ui/EntityAvatar.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import {
  defaultTab,
  openTeamHost,
  recentThreads,
  type TeamSource,
  teamTab,
  teamTarget,
  useTeamDirectory,
  useTeamSources,
} from "./sessions.ts";

function activity(thread: TeamThread, view: TeamSnapshot) {
  if (
    view.level === "collaborate" &&
    thread.turns.some((t) => t.startedByMemberId === view.memberId && t.requests.length)
  )
    return "needs";
  if (thread.turns.some((t) => t.status === "running" || t.status === "queued" || t.status === "stopping"))
    return "progress";
  return "done";
}

type TreeControls = { mobile: boolean; isOpen: (key: string) => boolean; onToggle: (key: string) => void };
export function useTeamTree({ query, status, ...controls }: TreeControls & { query: string; status: StatusFilter }) {
  const { mobile } = controls;
  const sources = useTeamSources();
  if (!sources.length) return null;
  const rows = sources
    .map((source) => {
      const matches = [source.team, source.host.name].some((s) => s.toLowerCase().includes(query));
      const view = source.session?.view;
      const spaces =
        view?.workspaces.flatMap((ws) => {
          const all = matches || ws.name.toLowerCase().includes(query);
          const threads = recentThreads(view, ws.id).filter(
            (thread) =>
              (status === "all" || activity(thread, view) === status) &&
              (all || thread.turns[0]?.text.toLowerCase().includes(query)),
          );
          return (all && status === "all") || threads.length ? [{ ...ws, threads }] : [];
        }) ?? [];
      if (!(matches && status === "all") && !spaces.length) return null;
      return <HostBranch key={source.id} source={source} spaces={spaces} {...controls} />;
    })
    .filter(Boolean);
  if (!rows.length) return null;
  return <div className={mobile ? "mob-worktrees" : "sb-wb-tree"}>{rows}</div>;
}

function HostBranch({
  source,
  spaces,
  mobile,
  isOpen,
  onToggle,
}: TreeControls & {
  source: TeamSource;
  spaces: { id: string; name: string; threads: TeamThread[] }[];
}) {
  const api = useShell(),
    t = useT(),
    locale = useLocale(),
    directory = useTeamDirectory();
  const { id, host, session } = source;
  const current = useUi((s) => activeKey(api.group(s, "workbench")));
  const toggle = (key: string) => {
    if (mobile) triggerHaptic(api.platform, api.ui, "selection");
    onToggle(key);
  };
  const title = `${source.team} · ${host.name}`;
  const action = () => openTeamHost(api, source);
  const toggleHost = () => (session ? toggle(teamTab(id)) : action());
  const opened = !!session && isOpen(teamTab(id));
  const access = source.connecting
    ? t("team.loading")
    : source.offline
      ? t("team.disconnected")
      : session
        ? t(`team.${session.view.level}`)
        : t("team.open");
  const mark = (
    <EntityAvatar
      name={host.name}
      seed={host.hostId}
      size={mobile ? "xs" : "md"}
      avatar={{ kind: "icon", tone: "auto", icon: "server" }}
    />
  );
  const actions = (): MenuItem[] => [
    { label: t("team.manage"), icon: "sliders", run: () => api.openSettings("teams") },
    ...(session ? [{ label: t("team.disconnect"), icon: "x" as const, run: () => directory.disconnect(id) }] : []),
  ];
  const menu = (
    <button
      type="button"
      className={mobile ? "mob-ibtn" : "ibtn"}
      aria-haspopup="menu"
      aria-label={`${title} · ${t("team.manage")}`}
      onClick={(e) => api.overlays.menu(e.currentTarget, actions())}
    >
      <Icon name="more" cls="sm" />
    </button>
  );
  const children =
    session &&
    spaces.map(({ id: ws, name, threads }) => {
      const key = teamTab(id, ws);
      const shown = isOpen(key);
      const select = () => api.openTab(defaultTab(source, ws), { dest: "workbench" });
      const create =
        session.view.level === "collaborate" ? (
          <button
            key={key}
            type="button"
            className={mobile ? "mob-ibtn" : "ibtn"}
            aria-label={`${t("wb.view.start")} · ${name}`}
            onClick={() => api.openTab(key, { dest: "workbench" })}
          >
            <Icon name="plus" cls="sm" />
          </button>
        ) : null;
      const rows = threads.map((th) => {
        const target = teamTab(id, ws, th.threadId);
        const text = th.turns[0]?.text.slice(0, 100) || t("team.thread");
        const name = session.view.members.find((m) => m.memberId === th.createdByMemberId)?.name ?? t("team.former");
        const by = t("team.by", { name });
        const avatar = <EntityAvatar key={target} name={name} seed={th.createdByMemberId} size="xs" />;
        const time = formatRelativeShort(th.turns.at(-1)?.at ?? th.createdAt, locale);
        const signal =
          activity(th, session.view) === "progress" ? (
            <Glyph key={target} state="running" label={t("team.running")} />
          ) : null;
        const open = () => api.openTab(target, { dest: "workbench" });
        return mobile ? (
          <div key={target} className="mob-agent-card">
            <div className="mob-agent-card-head">
              <MobileConversationRow mark={avatar} label={<span>{text}</span>} time={time} onClick={open}>
                {signal}
                <span className="mob-ws-cap">
                  <span className="ell">{by}</span>
                </span>
              </MobileConversationRow>
            </div>
          </div>
        ) : (
          <TreeRow
            key={target}
            d={2}
            title={text}
            cls="agent"
            id={avatar}
            meta={signal ?? time}
            current={current === target}
            tip={`${text} · ${by}`}
            aria={`${text} · ${by}`}
            leaf
            node={target}
            tabKey={target}
            onOpen={open}
          />
        );
      });
      const icon = <EntityAvatar key={key} name={name} seed={key} size="xs" />;
      return mobile ? (
        <div className="mob-tree-group" key={key}>
          <div className="mob-tree-head">
            <MobileWorkspaceHeading
              mark={icon}
              name={name}
              count={rows.length}
              needs={threads.some((thread) => activity(thread, session.view) === "needs")}
              aria-expanded={rows.length ? shown : undefined}
              onClick={rows.length ? () => toggle(key) : select}
            />
            {create}
          </div>
          <Collapsible open={shown} innerClassName="mob-tree-rows">
            {rows}
          </Collapsible>
        </div>
      ) : (
        <div key={key}>
          <TreeRow
            d={1}
            cls="ws"
            title={name}
            id={icon}
            node={key}
            expandable={!!rows.length}
            chevron
            open={shown}
            onToggle={() => toggle(key)}
            onOpen={select}
            current={current === key}
            branchActive={teamTarget(current).id === id && teamTarget(current).workspace === ws}
            hov={create}
          />
          <SidebarCollapse open={shown}>{rows}</SidebarCollapse>
        </div>
      );
    });
  return mobile ? (
    <section className="mob-tree-project" aria-label={title}>
      <div className="mob-tree-project-actions">
        <MobileProjectHeading
          mark={mark}
          name={title}
          detail={access}
          aria-expanded={opened}
          menu={actions}
          onClick={toggleHost}
        />
        {menu}
      </div>
      <Collapsible open={opened} innerClassName="mob-tree-branches">
        {children}
      </Collapsible>
    </section>
  ) : (
    <div className="sb-host-group">
      <TreeRow
        d={0}
        title={title}
        cls="proj"
        id={<span className="sb-ic-badge proj-badge">{mark}</span>}
        node={teamTab(id)}
        tip={`${title} · ${session?.connection.activeOrigin ?? host.origin}`}
        expandable
        chevron
        open={opened}
        onToggle={toggleHost}
        onOpen={toggleHost}
        branchActive={teamTarget(current).id === id}
        meta={access}
        hov={menu}
      />
      <SidebarCollapse open={opened}>{children}</SidebarCollapse>
    </div>
  );
}
