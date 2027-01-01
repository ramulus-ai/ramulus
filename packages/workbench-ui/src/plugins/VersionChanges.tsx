import {
  type PluginActionAccess,
  type PluginCapability,
  type PluginDependencyChanges,
  type PluginDependencySummary,
  type PluginDetails,
  type PluginProposal,
  type PluginSourceBundle,
  type PluginVersionChanges,
  pluginDependencyChanges,
  pluginLockPath,
  readPluginDependencies,
} from "@ramulus/core";
import { useEffect, useState } from "react";
import { type T, useT } from "../i18n.tsx";
import { hashSource } from "./community-files.ts";

export const permissionText = (t: T, caps: readonly PluginCapability[]) =>
  [
    ...(caps.includes("tool.invoke") ? [t("plugins.operationProgram")] : []),
    ...(caps.includes("browser.session") ? [t("plugins.measureBrowser")] : []),
    ...(caps.includes("computer.window") ? [t("plugins.measureWindow")] : []),
    ...(caps.includes("browser.session") || caps.includes("computer.window") ? [t("plugins.measureHint")] : []),
    ...(caps.includes("connector.call") ? [t("plugins.operationHealth")] : []),
    ...(caps.includes("network.request") ? [t("plugins.operationPublic")] : []),
    ...(caps.includes("host.full") ? [t("plugins.systemAccess")] : []),
    ...(caps.includes("workspace.changes.read") ? [t("plugins.read")] : []),
    ...(caps.includes("workspace.directory.read") ? [t("plugins.directoryRead")] : []),
    ...(caps.includes("workspace.files.watch") ? [t("plugins.watchFiles")] : []),
    ...(caps.includes("workspace.files.write") ? [t("plugins.batchWrite")] : []),
    ...(caps.includes("workspace.files.read") ? [t("plugins.selectedRead")] : []),
    ...(caps.includes("workspace.diff.read") ? [t("plugins.changes.diff")] : []),
    ...(caps.includes("workspace.patch.propose") ? [t("plugins.changes.patch")] : []),
    ...(caps.includes("automation.target") ? [t("plugins.changes.automation")] : []),
    ...(caps.includes("git.stage") && !caps.includes("workspace.patch.apply") ? [t("plugins.changes.stage")] : []),
    ...(caps.includes("state.read") ? [t("plugins.stateRead")] : []),
    ...(caps.includes("state.write") ? [t("plugins.stateWrite")] : []),
    ...(caps.includes("model.request") ? [t("plugins.modelSeparate")] : []),
    ...(caps.includes("agent.delegate") ? [t("plugins.piSeparate")] : []),
    ...(caps.includes("task.run") ? [t("plugins.testSeparate")] : []),
    ...(caps.includes("workspace.patch.apply")
      ? [t(caps.includes("git.stage") ? "plugins.stageSeparate" : "plugins.editSeparate")]
      : []),
    ...(caps.includes("git.pr.draft") ? [t("plugins.pullSeparate")] : []),
    ...(caps.includes("git.push") ? [t("plugins.pushSeparate")] : []),
  ].join(" · ") || t("plugins.sample");

function dependencyVersion(pkg: PluginDependencySummary) {
  return (
    <bdi dir="ltr">
      {pkg.version} · {pkg.license} · <code title={pkg.digest}>{pkg.digest.slice(0, 10)}</code>
    </bdi>
  );
}

export function DependencyChanges({
  changes,
  bundled = false,
}: {
  changes: PluginDependencyChanges | null;
  bundled?: boolean;
}) {
  const t = useT();
  if (!changes) return <div className="plugin-warning">{t("plugins.changes.unknown")}</div>;
  if (!changes.length) return null;
  return (
    <div className="plugin-version-changes">
      <strong>{t(bundled ? "plugins.changes.bundled" : "plugins.changes.dependencies")}</strong>
      {changes.map(({ before, after }) => {
        const name = (before ?? after)?.name;
        const repacked = before && after && before.version === after.version;
        return (
          <div className="plugin-version-entry" key={name}>
            <div className="plugin-line">
              {!bundled ? (
                <span className="tag">
                  {t(
                    !before ? "plugins.changes.added" : !after ? "plugins.changes.removed" : "plugins.changes.modified",
                  )}
                </span>
              ) : null}
              <code dir="ltr">{name}</code>
            </div>
            <div className="plugin-version-values" dir="ltr">
              {before && dependencyVersion(before)}
              {before && after ? <span>→</span> : null}
              {after && dependencyVersion(after)}
            </div>
            {repacked ? <span className="plugin-warning">{t("plugins.changes.sameVersion")}</span> : null}
          </div>
        );
      })}
    </div>
  );
}

/** Sources are already digest-verified. Parse only the lock and member hashes.
 * Never infer permissions by inspecting TypeScript in the renderer. */
export function SourceDependencies({
  from,
  to,
}: {
  from?: PluginSourceBundle | undefined;
  to?: PluginSourceBundle | undefined;
}) {
  const relevant = (bundle?: PluginSourceBundle) =>
    bundle?.files.some(({ path }) => path === pluginLockPath || path.startsWith("vendor/"));
  if (!relevant(from) && !relevant(to)) return null;
  return <LockComparison key={`${from?.sourceDigest}/${to?.sourceDigest}`} from={from} to={to} />;
}

function LockComparison({ from, to }: { from: PluginSourceBundle | undefined; to: PluginSourceBundle | undefined }) {
  const t = useT();
  const [changes, setChanges] = useState<PluginDependencyChanges | null>();
  useEffect(() => {
    let disposed = false;
    Promise.all([
      readPluginDependencies(from?.files ?? [], hashSource),
      readPluginDependencies(to?.files ?? [], hashSource),
    ]).then(
      ([before, after]) => {
        if (!disposed) setChanges(pluginDependencyChanges(before, after));
      },
      () => {
        if (!disposed) setChanges(null);
      },
    );
    return () => {
      disposed = true;
    };
  }, [from, to]);
  return changes === undefined ? (
    <span role="status" className="plugin-caption">
      {t("common.loading")}
    </span>
  ) : (
    <DependencyChanges changes={changes} bundled={!from} />
  );
}

function accessDifference(
  t: T,
  value: PluginActionAccess,
  other: PluginActionAccess | undefined,
  showRequired = false,
) {
  const required = value.required.filter((cap) => !other?.required.includes(cap));
  const optional = value.optional.filter((cap) => !other?.optional.includes(cap));
  const items: string[] = [];
  if (required.length)
    items.push(
      showRequired || required.some((cap) => other?.optional.includes(cap))
        ? `${t("plugins.changes.required")} · ${permissionText(t, required)}`
        : permissionText(t, required),
    );
  if (optional.length) items.push(`${t("plugins.changes.optional")} · ${permissionText(t, optional)}`);
  if (value.operation && value.operation !== other?.operation)
    items.push(`${t("plugins.changes.target")} · ${value.operation}`);
  if (value.service && !other?.service) items.push(t("plugins.changes.service"));
  if (value.hook && value.hook !== other?.hook) items.push(`${t("plugins.changes.hooks")} · ${value.hook}`);
  if (!other && !items.length) return t("plugins.changes.noAccess");
  return items.join(" · ");
}

export function InstalledPermissions({ actions }: { actions: NonNullable<PluginDetails["actionAccess"]> }) {
  const t = useT();
  return (
    <div className="plugin-version-changes">
      <strong>{t("plugins.installedPermissions")}</strong>
      {actions.map((action) => (
        <div className="plugin-version-entry" key={action.id}>
          <code>{action.id}</code>
          <span className={action.required.includes("host.full") ? "plugin-warning" : undefined}>
            {accessDifference(t, action, undefined, true)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ActionChanges({
  actions,
  declared = false,
}: {
  actions: PluginVersionChanges["actions"];
  declared?: boolean;
}) {
  const t = useT();
  return (
    <div className="plugin-version-changes">
      <strong>{t(declared ? "plugins.changes.declared" : "plugins.changes.permissions")}</strong>
      {actions.map(({ id, before, after }) => {
        const removed = before && accessDifference(t, before, after);
        const added = after && accessDifference(t, after, before);
        return (
          <div className="plugin-version-entry" key={id}>
            {added ? (
              <div className="plugin-version-access">
                <span className="tag">{t("plugins.changes.added")}</span>
                <span>
                  <code dir="ltr">{id}</code> · {added}
                </span>
              </div>
            ) : null}
            {removed ? (
              <div className="plugin-version-access">
                <span className="tag">{t("plugins.changes.removed")}</span>
                <span>
                  <code dir="ltr">{id}</code> · {removed}
                </span>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function VersionChanges({ proposal }: { proposal: PluginProposal }) {
  const t = useT();
  const { changes } = proposal;
  if (!changes) return null;
  const { actions, dependencies } = changes;
  return (
    <>
      {actions.length ? (
        <ActionChanges actions={actions} />
      ) : changes.hasBaseline ? (
        <div className="plugin-caption">{t("plugins.changes.unchanged")}</div>
      ) : null}
      <DependencyChanges changes={dependencies} bundled={!changes.hasBaseline} />
    </>
  );
}
