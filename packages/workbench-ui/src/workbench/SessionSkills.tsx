import type { Agent, AgentContextView, SkillActivity, SlashCommandCatalog } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useHostStore } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { useSlashCommands } from "./use-slash-commands.ts";

type Adopted = NonNullable<AgentContextView["adoption"]>["skills"][number];

interface Entry {
  name: string;
  source: Adopted["source"] | "native" | "workspace" | "history";
  description?: string | undefined;
  adopted?: Adopted;
  activity: SkillActivity[];
  lastUse?: SkillActivity;
}

/** The catalog belongs to this session. Probe results describe the workspace only. */
export function sessionSkills(
  context: Pick<AgentContextView, "adoption" | "skillActivity">,
  catalog?: SlashCommandCatalog,
) {
  const entries = new Map<string, Entry>();
  const used = new Set<Entry>();
  const requested = new Set<Entry>();
  for (const skill of context.adoption?.skills ?? []) {
    entries.set(skill.name, {
      name: skill.name,
      source: skill.source,
      description: skill.description,
      adopted: skill,
      activity: [],
    });
  }
  const injected = entries.size;
  const origin = catalog?.origin === "live_session" ? "native" : "workspace";
  if (catalog && catalog.origin !== "static") {
    for (const command of catalog.commands) {
      if (command.source !== "agent_skill" || entries.has(command.name)) continue;
      entries.set(command.name, { name: command.name, source: origin, description: command.description, activity: [] });
    }
    for (const skill of catalog.discoveredSkills ?? []) {
      if (!skill.enabled || entries.has(skill.name)) continue;
      entries.set(skill.name, { name: skill.name, source: origin, activity: [] });
    }
  }
  const extra = entries.size - injected;
  for (const record of context.skillActivity ?? []) {
    const row: Entry = entries.get(record.name) ?? { name: record.name, source: "history", activity: [] };
    entries.set(row.name, row);
    row.activity.push(record);
    if (record.kind === "requested") requested.add(row);
    else {
      row.lastUse ??= record;
      used.add(row);
    }
  }
  const primary = new Set([...used, ...requested]);
  return {
    used: used.size,
    injected,
    extra,
    origin,
    primary: [...primary],
    others: [...entries.values()].filter((entry) => !primary.has(entry)),
  } as const;
}

function sourceLabel(t: T, source: Entry["source"]) {
  if (source === "library" || source === "builtin") return t(`companion.skill.source.${source}`);
  return t(`right.skill.${source}`);
}

function SkillDetails({ entry, context, close }: { entry: Entry; context: AgentContextView; close: () => void }) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const { agentId, skillActivity } = context;
  const { name, adopted, activity } = entry;
  const snapshot = Boolean(host.client.agentSkill && skillActivity);
  const { data, error, refresh } = useHostResource<{ text: string }>(
    host,
    adopted ? `agentSkill:${agentId}:${adopted.digest}:${name}` : null,
    async (signal) => {
      if (snapshot && host.client.agentSkill) return host.client.agentSkill(agentId, name, signal);
      if (!host.client.getSkill) throw new Error("Skill unavailable");
      const pkg = await host.client.getSkill(name, signal);
      return { text: pkg.entryMarkdown };
    },
    { gcTimeMs: 60_000, staleTimeMs: 60_000 },
  );
  return (
    <div className="session-skill-detail">
      {entry.description ? <p>{entry.description}</p> : null}
      <div className="session-skill-history">
        {activity.length ? (
          activity.map((r) => (
            <div className="session-skill-event" key={`${r.turn}-${r.kind}`}>
              <span>{t("context.turnLabel", { n: r.turn })}</span>
              <strong>
                {t(`right.skill.${r.kind}`)}
                {r.count > 1 ? t("right.skill.times", { n: r.count }) : null}
              </strong>
            </div>
          ))
        ) : (
          <span className="dim">{t(skillActivity ? "right.skill.noRecord" : "right.skill.unavailable")}</span>
        )}
      </div>
      {adopted ? (
        data ? (
          <pre className="session-skill-guide">{data.text}</pre>
        ) : error ? (
          <button className="btn ghost" type="button" onClick={() => void refresh(true)}>
            {t("common.retry")}
          </button>
        ) : (
          <span className="dim" role="status">
            {t("common.loading")}
          </span>
        )
      ) : null}
      <div className="dlg-f">
        {adopted && adopted.source !== "bundled" ? (
          <button
            className="btn ghost"
            type="button"
            onClick={() => {
              close();
              api.ui
                .getState()
                .set((s) => ({ filter: { ...s.filter, "library:sec": "skills", "library:focusSkill": name } }));
              api.go("library");
            }}
          >
            <Icon name="sparkles" cls="xs" />
            {t("right.openInLibrary")}
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn primary" onClick={close}>
          {t("common.close")}
        </button>
      </div>
    </div>
  );
}

export function SessionSkills({
  agent,
  context,
  visible,
}: {
  agent: Agent;
  context: AgentContextView;
  visible: boolean;
}) {
  const t = useT();
  const api = useShell();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { catalog, loading, probeError, forceRefresh } = useSlashCommands(
    agent.workspaceId,
    agent.executor,
    agent.id,
    undefined,
    visible,
  );
  const { used, injected, extra, origin, primary, others } = useMemo(
    () => sessionSkills(context, catalog),
    [context, catalog],
  );
  const filter = query.trim().toLowerCase();
  const visibleRows = others.length <= 8 ? others : others.filter((e) => e.name.toLowerCase().includes(filter));
  const row = (entry: Entry) => {
    const { name, lastUse, activity } = entry;
    const record = lastUse ?? activity[0];
    const source = sourceLabel(t, entry.source);
    return (
      <button
        type="button"
        key={name}
        className="session-skill-row"
        title={t("right.skillInspect", { name })}
        onClick={() =>
          api.overlays.dialog((close) => <SkillDetails context={context} entry={entry} close={close} />, {
            title: name,
            sub: entry.adopted ? `${source} · v${entry.adopted.version}` : source,
            cls: "wide session-skill-dialog",
          })
        }
      >
        <span className="session-skill-label">
          <span className="session-skill-name mono">{name}</span>
          <span className="session-skill-meta">
            {source}
            {record ? <> · {t("context.turnLabel", { n: record.turn })}</> : null}
          </span>
        </span>
        {record ? (
          <span className={`session-skill-state${lastUse ? " is-used" : ""}`}>{t(`right.skill.${record.kind}`)}</span>
        ) : (
          <Icon name="chev" cls="xs" />
        )}
      </button>
    );
  };
  return (
    <div className="session-skills">
      <div className="session-skill-summary num">
        <strong>
          {!context.skillActivity
            ? t("right.skill.unavailable")
            : used
              ? t("right.skill.used", { n: used })
              : t("right.skill.noRecord")}
        </strong>
        {context.adoption ? <span>{t("right.skill.injected", { n: injected })}</span> : null}
        {extra ? (
          <span>
            {sourceLabel(t, origin)} {t("right.skill.number", { n: extra })}
          </span>
        ) : null}
      </div>
      {primary.map(row)}
      {others.length ? (
        <div className="struct-router-disclosure">
          <button type="button" className="struct-router-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name="sparkles" cls="xs struct-router-ic" />
            <span className="struct-router-label">{t(primary.length ? "right.skill.others" : "right.skill.all")}</span>
            <span className="struct-count-pill num">{t("right.skill.number", { n: others.length })}</span>
            <Icon name="chev" cls="xs struct-router-chev" />
          </button>
          <Collapsible open={open}>
            <div className="struct-router-list">
              {others.length > 8 ? (
                <input
                  className="input"
                  type="search"
                  value={query}
                  placeholder={t("shell.search")}
                  aria-label={t("shell.search")}
                  onChange={(e) => setQuery(e.target.value)}
                />
              ) : null}
              {visibleRows.length ? (
                visibleRows.map(row)
              ) : (
                <p className="struct-muted">{t("sidebar.noMatch", { q: query })}</p>
              )}
            </div>
          </Collapsible>
        </div>
      ) : null}
      {loading ? (
        <span className="struct-muted" role="status">
          {t("common.loading")}
        </span>
      ) : probeError ? (
        <button type="button" className="btn ghost" onClick={forceRefresh}>
          {t("right.skill.native")} · {t("common.retry")}
        </button>
      ) : !extra &&
        !catalog?.commands.some((c) => c.source === "agent_skill") &&
        !catalog?.discoveredSkills?.some((s) => s.enabled) ? (
        <span className="struct-muted">{t("right.skill.noNative")}</span>
      ) : null}
    </div>
  );
}
