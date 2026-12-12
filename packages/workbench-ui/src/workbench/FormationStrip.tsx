// Active Suite Formation Strip: rendered between DraftOrchBar and Composer when a Suite is selected.
// Displays live role nodes ([archetype icon · role · ExecLogo]), per-Suite roster override popover,
// and quick workspace pinning without leaving the NewAgent flow.
import "./new-agent-orchestration.css";
import { newCommandId } from "@ramulus/client";
import {
  DEFAULT_LIBRARY_SETTINGS,
  type ExecutorId,
  type ExecutorInfo,
  type RoleArchetype,
  type RoutingSource,
  type SuitePreview,
} from "@ramulus/core";
import { useContext, useEffect, useMemo, useState } from "react";
import { runCommand, useOptionalHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { ShellContext } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import {
  archetypeIcon,
  archetypeLabel,
  openLibrarySection,
  routingSourceLabel,
  type SuiteChoice,
  suiteModeIcon,
  suiteModeLabel,
} from "./draft-orch-model.ts";

const EMPTY_EXECUTORS: ExecutorInfo[] = [];

interface RosterRoleView {
  role: string;
  archetype: RoleArchetype | null;
  isEntry: boolean;
  resolvedExecutor: ExecutorId | null;
  routingSource: RoutingSource | null;
  routingReason: string | null;
  heterogeneousWith: string | null;
  degradedReason: string | null;
}

function AdjustRosterPopover({
  suiteName,
  roles,
  executors,
  initialFocusRole,
  close,
}: {
  suiteName: string;
  roles: readonly RosterRoleView[];
  executors: readonly ExecutorInfo[];
  initialFocusRole?: string | null;
  close: () => void;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const host = api?.host ?? null;
  const librarySettings = useOptionalHostTree((s) => s.librarySettings, DEFAULT_LIBRARY_SETTINGS);
  const live = useOptionalHostTree((s) => s.connection, "live") === "live";
  const [busyRole, setBusyRole] = useState<string | null>(null);

  const cr = librarySettings?.capabilityRouting ?? DEFAULT_LIBRARY_SETTINGS.capabilityRouting;
  const suiteOverrides = cr.suiteOverrides?.[suiteName] ?? {};
  const availableExecutors = useMemo(
    () =>
      executors.filter(
        (e) => e.readiness.status === "ready" || e.readiness.status === "partial" || e.kind === "external",
      ),
    [executors],
  );

  const setRoleOverride = async (role: string, executor: ExecutorId | null) => {
    if (!host || !live || busyRole) return;
    setBusyRole(role);
    const prevSuiteOverrides = cr.suiteOverrides ?? {};
    const prevRoleMap = { ...(prevSuiteOverrides[suiteName] ?? {}) };
    if (executor === null) {
      delete prevRoleMap[role];
    } else {
      prevRoleMap[role] = {
        executor,
        model: null,
        effort: null,
        fallback: "inherit",
      };
    }
    const nextSuiteOverrides = { ...prevSuiteOverrides };
    if (Object.keys(prevRoleMap).length === 0) {
      delete nextSuiteOverrides[suiteName];
    } else {
      nextSuiteOverrides[suiteName] = prevRoleMap;
    }

    const baseSettings = librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
    const nextSettings = {
      ...baseSettings,
      capabilityRouting: {
        ...cr,
        suiteOverrides: nextSuiteOverrides,
      },
    };
    const res = await runCommand(host, "library.settings.update", { settings: nextSettings }, newCommandId());
    setBusyRole(null);
    if (res.error) {
      api?.overlays.toast(res.error, { kind: "err" });
    } else {
      triggerHaptic(api?.platform, api?.ui, "selection");
      api?.overlays.toast(t("library.routing.saved"), { kind: "ok" });
    }
  };

  return (
    <div className="op-view formation-roster-view">
      <div className="op-head">
        <h3>{t("draft.orch.formation.adjustRoster")}</h3>
        <span className="op-summary mono">{suiteName}</span>
      </div>

      <div className="formation-roster-list">
        {roles.map((r) => {
          const overrideExec = suiteOverrides[r.role]?.executor ?? null;
          const isBusy = busyRole === r.role;
          return (
            <div key={r.role} className={`formation-roster-row${initialFocusRole === r.role ? " is-focused" : ""}`}>
              <div className="formation-roster-row-head">
                <span className="formation-node-ic" data-archetype={r.archetype ?? undefined} aria-hidden="true">
                  <Icon name={archetypeIcon(r.archetype)} cls="xs" />
                </span>
                <div className="formation-roster-meta">
                  <div className="formation-roster-title">
                    <b>{r.role}</b>
                    {r.archetype ? <span className="op-pill">{archetypeLabel(t, r.archetype)}</span> : null}
                    {overrideExec ? (
                      <span className="op-pill is-accent">{t("library.routing.overrideBadge")}</span>
                    ) : null}
                  </div>
                  <small className="formation-roster-sub">
                    {r.degradedReason
                      ? r.degradedReason
                      : r.heterogeneousWith
                        ? t("orch.card.heterogeneous", { role: r.heterogeneousWith })
                        : r.routingSource
                          ? routingSourceLabel(t, r.routingSource)
                          : t("library.routing.followInherit")}
                  </small>
                </div>
                {overrideExec ? (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={!host || !live || isBusy}
                    onClick={() => void setRoleOverride(r.role, null)}
                  >
                    {t("library.suite.detail.resetRoleOverride")}
                  </button>
                ) : null}
              </div>

              <fieldset className="formation-roster-execs" aria-label={r.role}>
                <button
                  type="button"
                  className={`formation-exec-opt${overrideExec === null ? " is-active" : ""}`}
                  aria-pressed={overrideExec === null}
                  disabled={!host || !live || isBusy}
                  onClick={() => void setRoleOverride(r.role, null)}
                >
                  <span>{t("library.routing.followInherit")}</span>
                </button>
                {availableExecutors.map((ex) => {
                  const selected = overrideExec === ex.id;
                  const ready = ex.readiness.status === "ready" || ex.readiness.status === "partial";
                  return (
                    <button
                      key={ex.id}
                      type="button"
                      className={`formation-exec-opt${selected ? " is-active" : ""}${!ready ? " is-unready" : ""}`}
                      aria-pressed={selected}
                      disabled={!host || !live || isBusy}
                      onClick={() => void setRoleOverride(r.role, ex.id)}
                    >
                      <ExecLogo executor={ex.id} />
                      <span>{ex.name}</span>
                    </button>
                  );
                })}
              </fieldset>
            </div>
          );
        })}
      </div>

      {api?.go && api?.ui ? (
        <div className="op-foot">
          <button
            type="button"
            className="op-foot-btn"
            onClick={() => {
              close();
              openLibrarySection(api, "routing");
            }}
          >
            <Icon name="sliders" cls="xs" />
            <span className="grow ell">{t("draft.orch.suite.adjustRouting")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function FormationStrip({
  activeSuite,
  workspaceId,
  parentExecutor,
  preview: externalPreview,
  disabled = false,
  matchesPinned = false,
  onPinWorkspaceDefault,
  onClearWorkspaceDefault,
}: {
  activeSuite: SuiteChoice;
  workspaceId: string | null;
  parentExecutor: string | null;
  preview?: SuitePreview | null | undefined;
  disabled?: boolean;
  matchesPinned?: boolean;
  onPinWorkspaceDefault?: (() => void) | undefined;
  onClearWorkspaceDefault?: (() => void) | undefined;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const librarySettings = useOptionalHostTree((s) => s.librarySettings, undefined);
  const executors = useOptionalHostTree((s) => s.executors, EMPTY_EXECUTORS);
  const [fetchedPreview, setFetchedPreview] = useState<SuitePreview | null>(null);
  const preview = externalPreview !== undefined ? externalPreview : fetchedPreview;

  const hostClient = api?.host?.client;
  const routingKey = JSON.stringify(librarySettings?.capabilityRouting ?? null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch Host suite preview when capabilityRouting changes
  useEffect(() => {
    if (externalPreview !== undefined) return;
    if (!hostClient?.previewSuite) {
      setFetchedPreview(null);
      return;
    }
    const controller = new AbortController();
    void hostClient
      .previewSuite(
        activeSuite.name,
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(parentExecutor ? { parentExecutor: parentExecutor as ExecutorId } : {}),
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) setFetchedPreview(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFetchedPreview(null);
      });
    return () => controller.abort();
  }, [activeSuite.name, externalPreview, hostClient, workspaceId, parentExecutor, routingKey]);

  const roles = useMemo<RosterRoleView[]>(() => {
    if (preview && preview.suite === activeSuite.name) {
      return preview.roles.map((r) => ({
        role: r.role,
        archetype: r.archetype,
        isEntry: r.isEntry,
        resolvedExecutor: r.resolvedExecutor,
        routingSource: r.routingSource,
        routingReason: r.routingReason,
        heterogeneousWith: r.heterogeneousWith,
        degradedReason: r.degradedReason,
      }));
    }
    return activeSuite.profiles.map((p) => ({
      role: p.name,
      archetype: p.archetype ?? null,
      isEntry: p.name === activeSuite.entryProfile,
      resolvedExecutor: (p.executor ?? parentExecutor ?? null) as ExecutorId | null,
      routingSource: null,
      routingReason: null,
      heterogeneousWith: p.preferHeterogeneousFrom?.[0] ?? null,
      degradedReason: null,
    }));
  }, [preview, activeSuite, parentExecutor]);

  const openRosterPopover = (anchor: HTMLElement, focusRole?: string | null) => {
    if (!api?.overlays || disabled) return;
    api.overlays.popover(
      anchor,
      (close) => (
        <AdjustRosterPopover
          suiteName={activeSuite.name}
          roles={roles}
          executors={executors}
          initialFocusRole={focusRole ?? null}
          close={close}
        />
      ),
      {
        side: "top",
        align: "center",
        cls: "orch-pop formation-roster-pop",
        role: "dialog",
        focus: false,
      },
    );
  };

  return (
    <section
      className="formation-strip"
      data-category={activeSuite.category}
      aria-label={t("draft.orch.formation.aria")}
    >
      <div className="formation-flow">
        {roles.map((r) => {
          const isOverridden = r.routingSource === "suite-override";
          const isDegraded = Boolean(r.degradedReason);
          const isHetero = Boolean(r.heterogeneousWith);
          const tip =
            r.routingSource && r.routingReason
              ? t("orch.card.routingTip", {
                  source: routingSourceLabel(t, r.routingSource),
                  reason: r.routingReason,
                })
              : r.archetype
                ? `${r.role} · ${archetypeLabel(t, r.archetype)}`
                : r.role;
          return (
            <button
              key={r.role}
              type="button"
              className={`formation-node${r.isEntry ? " is-entry" : ""}${isOverridden ? " is-overridden" : ""}${isDegraded ? " is-degraded" : ""}`}
              data-archetype={r.archetype ?? undefined}
              disabled={disabled}
              title={tip}
              onClick={(e) => openRosterPopover(e.currentTarget, r.role)}
            >
              <span className="formation-node-ic" data-archetype={r.archetype ?? undefined} aria-hidden="true">
                <Icon name={archetypeIcon(r.archetype)} cls="xs" />
              </span>
              <span className="formation-node-role">{r.role}</span>
              {r.resolvedExecutor ? (
                <span className="formation-node-exec" aria-hidden="true">
                  <ExecLogo executor={r.resolvedExecutor} />
                </span>
              ) : null}
              {isHetero ? (
                <span className="formation-node-badge is-hetero" title={t("draft.orch.formation.heteroBadge")}>
                  <Icon name="shield" cls="xs" />
                </span>
              ) : null}
              {isDegraded ? (
                <span className="formation-node-badge is-warn" title={t("draft.orch.formation.degradedBadge")}>
                  <Icon name="info" cls="xs" />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="formation-foot">
        <div className="formation-meta">
          <span className="formation-meta-pill">
            <Icon name={suiteModeIcon(activeSuite.mode)} cls="xs" />
            <span>{suiteModeLabel(t, activeSuite.mode)}</span>
          </span>
          <span className="formation-meta-dot" aria-hidden="true" />
          <span className="formation-meta-text num">{t("draft.orch.suite.rolesCount", { count: roles.length })}</span>
          {activeSuite.worktreePolicy === "parallel-writes-require-worktree" ? (
            <>
              <span className="formation-meta-dot" aria-hidden="true" />
              <span className="formation-meta-text">{t("draft.orch.suite.worktreeReq")}</span>
            </>
          ) : null}
        </div>

        <div className="formation-actions">
          <button
            type="button"
            className="formation-btn"
            disabled={disabled}
            onClick={(e) => openRosterPopover(e.currentTarget, null)}
          >
            <Icon name="sliders" cls="xs" />
            <span>{t("draft.orch.formation.adjustRoster")}</span>
          </button>

          {matchesPinned && onClearWorkspaceDefault ? (
            <button
              type="button"
              className="formation-btn is-pinned"
              disabled={disabled}
              onClick={() => {
                triggerHaptic(api?.platform, api?.ui, "selection");
                onClearWorkspaceDefault();
              }}
            >
              <Icon name="pin" cls="xs" />
              <span>{t("draft.orch.formation.pinnedBadge")}</span>
            </button>
          ) : onPinWorkspaceDefault ? (
            <button
              type="button"
              className="formation-btn"
              disabled={disabled}
              onClick={() => {
                triggerHaptic(api?.platform, api?.ui, "selection");
                onPinWorkspaceDefault();
              }}
            >
              <Icon name="pin" cls="xs" />
              <span>{t("draft.orch.formation.pinWorkspace")}</span>
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
