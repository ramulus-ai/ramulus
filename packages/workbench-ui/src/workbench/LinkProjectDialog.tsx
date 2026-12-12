// Guided cross-Host Project linking dialog (`project.setGroupKey`, DESIGN.md `.dlg.wiz`).
// Unifies matching Projects across multiple Hosts into a single logical CompositeProject.
import { suggestCompositeProjectLinks } from "@ramulus/client";
import type { Project } from "@ramulus/core";
import { type FormEvent, useId, useMemo, useState } from "react";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";

export function openLinkProjectDialog(api: ShellApi, project: Project) {
  const t = api.t;
  api.overlays.dialog((close) => <LinkProjectDialog api={api} project={project} close={close} />, {
    title: t("project.linkHosts"),
    cls: "wiz wiz-compact",
  });
}

function LinkProjectDialog({ api, project, close }: { api: ShellApi; project: Project; close: () => void }) {
  const t = useT();
  const keyInputId = useId();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const directory = api.host.directory;

  const suggestions = useMemo(
    () =>
      suggestCompositeProjectLinks(projects, workspaces, (id) => directory?.sourceForProject(id)).filter((s) =>
        s.projects.some((m) => m.project.id === project.id),
      ),
    [directory, project.id, projects, workspaces],
  );

  // Other existing linked groupKeys on OTHER Hosts so user can join an existing CompositeProject in 1 click.
  const existingGroups = useMemo(() => {
    const myHostKey = directory?.sourceForProject(project.id)?.key;
    const map = new Map<string, { groupKey: string; names: string[]; hosts: string[] }>();
    for (const other of projects) {
      if (other.personal || other.id === project.id || !other.groupKey?.trim()) continue;
      const gk = other.groupKey.trim();
      const src = directory?.sourceForProject(other.id);
      if (myHostKey && src?.key === myHostKey) continue;
      const hostName = src?.alias || src?.name || src?.key || "Host";
      const cur = map.get(gk) ?? { groupKey: gk, names: [], hosts: [] };
      if (!cur.names.includes(other.name)) cur.names.push(other.name);
      if (!cur.hosts.includes(hostName)) cur.hosts.push(hostName);
      map.set(gk, cur);
    }
    return [...map.values()];
  }, [directory, project.id, projects]);

  const [groupKey, setGroupKey] = useState(project.groupKey ?? suggestions[0]?.groupKey ?? "");
  const [selectedSuggestionSlug, setSelectedSuggestionSlug] = useState<string | null>(
    !project.groupKey && suggestions[0] ? suggestions[0].slug : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const normalized = groupKey.trim() || null;
      const matchedSuggestion = selectedSuggestionSlug
        ? suggestions.find((s) => s.slug === selectedSuggestionSlug && s.groupKey === normalized)
        : null;
      const targetIds = matchedSuggestion
        ? [...new Set([project.id, ...matchedSuggestion.projects.map((m) => m.project.id)])]
        : [project.id];
      for (const pid of targetIds) {
        const r = await runCommand(api.host, "project.setGroupKey", {
          projectId: pid,
          groupKey: normalized,
        });
        if (r.error) {
          setError(r.error);
          return;
        }
      }
      api.overlays.toast(t("project.linkSaved"), { kind: "ok" });
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="wiz-form" onSubmit={(ev) => void submit(ev)}>
      <WizardHead title={t("project.linkHosts")} sub={t("project.linkHostsSub")} />
      <div className="wiz-body">
        {suggestions.length > 0 ? (
          <div className="field">
            <WizardOptionGroup mode="radio" label={t("project.linkHosts")}>
              {suggestions.map((sug) => {
                const hostsLabel = sug.projects.map((m) => `${m.project.name} (${m.hostName})`).join(" · ");
                return (
                  <WizardOptionCard
                    key={sug.slug}
                    compact
                    icon="globe"
                    title={t("project.linkSuggested", { repo: sug.slug })}
                    description={hostsLabel}
                    badge={sug.groupKey}
                    selected={selectedSuggestionSlug === sug.slug && groupKey.trim() === sug.groupKey}
                    onSelect={() => {
                      setGroupKey(sug.groupKey);
                      setSelectedSuggestionSlug(sug.slug);
                      setError(null);
                    }}
                  />
                );
              })}
            </WizardOptionGroup>
          </div>
        ) : null}

        {existingGroups.length > 0 ? (
          <div className="field">
            <WizardOptionGroup mode="radio" label={t("project.linkKeyLabel")}>
              {existingGroups.map((g) => (
                <WizardOptionCard
                  key={g.groupKey}
                  compact
                  icon="link"
                  title={g.names.join(" / ")}
                  description={g.hosts.join(" · ")}
                  badge={g.groupKey}
                  selected={groupKey.trim() === g.groupKey && !selectedSuggestionSlug}
                  onSelect={() => {
                    setGroupKey(g.groupKey);
                    setSelectedSuggestionSlug(null);
                    setError(null);
                  }}
                />
              ))}
            </WizardOptionGroup>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor={keyInputId}>{t("project.linkKeyLabel")}</label>
          <input
            id={keyInputId}
            className="input mono"
            value={groupKey}
            placeholder={t("create.multi.groupKeyPlaceholder")}
            onChange={(ev) => {
              setGroupKey(ev.currentTarget.value);
              setSelectedSuggestionSlug(null);
              if (error) setError(null);
            }}
          />
          <span className="help">{t("project.linkKeyHint")}</span>
        </div>

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
      <WizardFooter
        left={
          project.groupKey ? (
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setGroupKey("");
                setSelectedSuggestionSlug(null);
              }}
            >
              {t("common.clear")}
            </button>
          ) : undefined
        }
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("project.linkApply")}
        primaryDisabled={busy}
      />
    </form>
  );
}
