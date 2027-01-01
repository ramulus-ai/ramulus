import { additionalSparsePaths, type WorktreeSparseChoices, type WorktreeSparsePlan } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { type ReviewedWorktreeScope, worktreePackageDirectory } from "../state/worktree-draft.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";

type Choice = ReviewedWorktreeScope["selected"][number];

/** Only submit the reviewed package roots and explicit folders. The Host
 * computes the closure again and verifies the reviewed Git commit. */
export function scopedCheckoutInput(scope?: ReviewedWorktreeScope) {
  if (!scope) return {};
  const packages = scope.selected.filter((item) => item.pkg).map((item) => worktreePackageDirectory(item.path));
  const paths = scope.selected.filter((item) => !item.pkg).map((item) => item.path);
  return {
    ...(packages.length ? { sparsePackages: packages } : {}),
    ...(paths.length ? { sparsePaths: paths } : {}),
    expectedSparseCommit: scope.commit,
    runBootstrap: false,
  };
}
const PAGE = 32;
export function sparseChoicesKey(workspaceId: string, ref: string) {
  return `sparseChoices:${JSON.stringify([workspaceId, ref])}`;
}

/** No discovery traffic on the default path. Keep commit-specific plans separate
 * from the short-lived picker results for mutable base refs. */
export function useWorktreeScope(
  workspaceId: string,
  ref: string,
  eligible: boolean,
  initial?: ReviewedWorktreeScope,
  expandFrom?: readonly string[],
) {
  const host = useHostStore();
  const [narrow, setNarrow] = useState(!!initial);
  const [selected, setSelected] = useState<Choice[]>(initial?.selected ?? []);
  const expanding = expandFrom !== undefined;
  const active = eligible && (narrow || expanding);
  // Editing a base ref must invalidate the previous preview immediately.
  // Wait until typing pauses before asking Git about the new revision.
  const [settledRef, setSettledRef] = useState(ref);
  const editing = active && ref !== settledRef;
  useEffect(() => {
    if (!active) {
      setSettledRef(ref);
      return;
    }
    if (!editing) return;
    const timer = setTimeout(() => setSettledRef(ref), 300);
    return () => clearTimeout(timer);
  }, [active, editing, ref]);
  const options = useHostResource<WorktreeSparseChoices>(
    host,
    active && ref && !editing && host.client.workspaceSparseChoices ? sparseChoicesKey(workspaceId, ref) : null,
    async (signal) => {
      if (!host.client.workspaceSparseChoices) throw new Error("sparse_checkout_unavailable");
      return host.client.workspaceSparseChoices(workspaceId, ref, signal);
    },
    { staleTimeMs: 15_000, gcTimeMs: 60_000 },
  );
  const packages = selected.filter((item) => item.pkg).map((item) => worktreePackageDirectory(item.path));
  const paths = selected.filter((item) => !item.pkg).map((item) => item.path);
  const commit = options.data?.commit;
  const preview = useHostResource<WorktreeSparsePlan>(
    host,
    active && commit && selected.length && host.client.workspaceSparsePlan
      ? `sparsePlan:${JSON.stringify([workspaceId, commit, packages, paths])}`
      : null,
    async (signal) => {
      if (!host.client.workspaceSparsePlan || !commit) throw new Error("sparse_checkout_unavailable");
      return host.client.workspaceSparsePlan(workspaceId, { packages, paths, ref: commit }, signal);
    },
    { staleTimeMs: 60_000, gcTimeMs: 120_000 },
  );
  const plan =
    active && !options.error && !options.refreshing && !preview.error && preview.data?.commit === commit
      ? preview.data
      : null;
  const additions = plan && expandFrom ? additionalSparsePaths(expandFrom, plan.paths) : null;
  return {
    expanding,
    expandFrom,
    additions,
    active,
    setNarrow,
    selected,
    setSelected,
    packages,
    paths,
    options: { ...options, loading: !ref || editing || options.loading },
    preview,
    plan,
    reviewed: plan ? { selected, commit: plan.commit, count: plan.paths.length } : undefined,
    supported: Boolean(host.client.workspaceSparseChoices && host.client.workspaceSparsePlan),
    reset: () => {
      setNarrow(false);
      setSelected([]);
    },
  };
}

export function WorktreeScopePicker({
  scope,
  disabled,
  onEdit,
}: {
  scope: ReturnType<typeof useWorktreeScope>;
  disabled: boolean;
  onEdit?: () => void;
}) {
  const t = useT();
  const { active, options, preview, selected, plan } = scope;
  const visiblePaths = scope.additions ?? plan?.paths ?? [];
  const dependencyCount = visiblePaths.filter((path) => plan?.dependencies.includes(path)).length;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const search = query.trim().replace(/^\.\//, "").replace(/\/$/, "");
  const matches = useMemo(() => {
    if (!options.data) return [];
    const packages = options.data.packages.map((p) => ({ ...p, pkg: true }));
    const dirs = new Set(options.data.directories);
    for (const p of packages) dirs.delete(p.path);
    const lower = search.toLowerCase();
    const rows: Choice[] = [...packages, ...[...dirs].map((path) => ({ path, name: null, pkg: false }))].filter(
      (item) => !lower || item.path.toLowerCase().includes(lower) || item.name?.toLowerCase().includes(lower),
    );
    if (
      search &&
      !rows.some((item) => item.path === search || item.name === search) &&
      (search.includes("/") || !rows.length)
    ) {
      rows.push({ path: search, name: null, pkg: false });
    }
    return rows;
  }, [options.data, search]);
  const change = (item: Choice) => {
    if (disabled) return;
    onEdit?.();
    scope.setSelected((current) =>
      current.some((s) => s.path === item.path) ? current.filter((s) => s.path !== item.path) : [...current, item],
    );
    setQuery("");
    setLimit(PAGE);
  };
  const failure = options.error || !scope.supported;
  const inputLabel = t("wt.scope.find");
  const pending = options.loading || options.refreshing;
  return (
    <div className="wt-scope">
      {!scope.expanding && (
        <WizardToggleList>
          <WizardToggleRow
            title={t("wt.scope.title")}
            icon="folder"
            checked={active}
            disabled={disabled}
            description={active ? t("wt.scope.limited") : t("wt.scope.full")}
            onChange={(next) => {
              onEdit?.();
              scope.setNarrow(next);
            }}
          />
        </WizardToggleList>
      )}
      {active &&
        (failure ? (
          <div className="notice err" role="alert">
            <span className="grow">{t("wt.scope.unavailable")}</span>
            {scope.supported && (
              <button type="button" className="btn sm" onClick={() => void options.refresh()}>
                {t("common.retry")}
              </button>
            )}
          </div>
        ) : pending ? (
          <div className="wt-scope-status" role="status">
            <span className="spin" />
            {t("common.loading")}
          </div>
        ) : (
          <>
            {selected.length > 0 && (
              <div className="wt-scope-tags">
                {selected.map((item) => (
                  <button
                    type="button"
                    className="wt-scope-tag"
                    key={item.path}
                    title={item.path}
                    disabled={disabled}
                    aria-label={t("wt.scope.remove", { name: item.path })}
                    onClick={() => change(item)}
                  >
                    <span className="ell">{item.name || item.path}</span>
                    <Icon name="x" cls="xs" />
                  </button>
                ))}
              </div>
            )}
            {selected.length > 0 && (
              <div aria-live="polite" className="wt-scope-summary">
                {preview.error ? (
                  <div className="notice err" role="alert">
                    <span className="grow">{t("wt.scope.failed")}</span>
                    <button type="button" className="btn sm" onClick={() => void preview.refresh()}>
                      {t("common.retry")}
                    </button>
                  </div>
                ) : !plan ? (
                  <span className="wt-scope-status">
                    <span className="spin" />
                    {t("common.loading")}
                  </span>
                ) : !visiblePaths.length ? (
                  <span className="wt-scope-status">
                    <Icon name="check" cls="sm" />
                    {t("wt.expand.included")}
                  </span>
                ) : (
                  <Disclosure
                    variant="section"
                    summary={t(scope.expanding ? "wt.expand.count" : "wt.scope.count", { count: visiblePaths.length })}
                    trailing={dependencyCount ? t("wt.scope.deps", { count: dependencyCount }) : undefined}
                  >
                    {visiblePaths.map((path) => (
                      <div className="wt-scope-path mono" key={path}>
                        <Icon name="folder" cls="xs" />
                        <span>{path}</span>
                        {plan.dependencies.includes(path) && (
                          <span className="wiz-badge">{t("wt.scope.dependency")}</span>
                        )}
                      </div>
                    ))}
                  </Disclosure>
                )}
              </div>
            )}
            <label className="wt-scope-find">
              <Icon name="search" cls="sm" />
              <input
                type="search"
                className="input"
                autoComplete="off"
                spellCheck={false}
                aria-label={inputLabel}
                placeholder={inputLabel}
                value={query}
                disabled={disabled}
                maxLength={512}
                onChange={(e) => {
                  setQuery(e.currentTarget.value);
                  setLimit(PAGE);
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  const match =
                    matches.find((m) => m.path === search || m.name === search) ??
                    (matches.length === 1 ? matches[0] : undefined);
                  if (
                    match &&
                    !plan?.dependencies.includes(match.path) &&
                    !selected.some((s) => s.path === match.path) &&
                    selected.length < 128
                  )
                    change(match);
                }}
              />
            </label>
            {options.data?.limited && <span className="help">{t("wt.scope.limit")}</span>}
            {matches.length ? (
              <div className="wt-scope-options" key={search}>
                <WizardOptionGroup mode="check" label={inputLabel}>
                  {matches.slice(0, limit).map((item) => {
                    const checked = selected.some((s) => s.path === item.path);
                    const included = !checked && !!plan?.dependencies.includes(item.path);
                    const present = scope.expandFrom?.some(
                      (root) => item.path === root || item.path.startsWith(`${root}/`),
                    );
                    return (
                      <WizardOptionCard
                        key={item.path}
                        compact
                        mode="check"
                        icon={item.pkg ? "code" : "folder"}
                        selected={checked || included}
                        badge={present ? t("wt.expand.present") : included ? t("wt.scope.dependency") : undefined}
                        disabled={disabled || included || (!checked && selected.length >= 128)}
                        onSelect={() => change(item)}
                        title={item.name || item.path}
                        description={item.name ? item.path : undefined}
                      />
                    );
                  })}
                </WizardOptionGroup>
                {matches.length > limit && (
                  <button type="button" className="btn sm ghost" onClick={() => setLimit((n) => n + PAGE)}>
                    {t("wt.scope.more")}
                  </button>
                )}
              </div>
            ) : (
              <span className="help">{t("wt.scope.empty")}</span>
            )}
          </>
        ))}
    </div>
  );
}
