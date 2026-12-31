import type { LibraryPluginCandidate, PluginComponent } from "@ramulus/core";
import { useT } from "../../i18n.tsx";

export function pluginAvailable(candidate: LibraryPluginCandidate, executors?: readonly string[]) {
  if (candidate.alreadyInstalled) return false;
  if (!candidate.components)
    return Object.entries(candidate.counts).some(([key, n]) => key !== "unsupported" && (n ?? 0) > 0);
  return candidate.components.some(
    (c) =>
      (c.state === "supported" || c.state === "approval") &&
      (c.kind !== "command" || !executors || executors.includes("claude")),
  );
}

export function pluginApprovals(
  candidates: readonly LibraryPluginCandidate[],
  selected: ReadonlySet<string>,
  executors: readonly string[],
) {
  const versions = candidates.flatMap((c) =>
    selected.has(c.name) && c.reviewVersion && pluginAvailable(c, executors) ? [c.reviewVersion] : [],
  );
  return versions.length === selected.size ? versions : null;
}

export function PluginComponents({
  components,
  executors,
}: {
  components?: readonly PluginComponent[] | undefined;
  executors?: readonly string[];
}) {
  const t = useT();
  if (!components?.length) return null;
  return (
    <span className="lib-component-list">
      {components.map((c) => {
        const reason =
          c.reason ?? (c.kind === "command" && executors && !executors.includes("claude") ? "format" : c.state);
        return (
          <span key={c.kind + c.path} data-warning={reason !== "supported" || undefined}>
            <span className="mono">{c.path}</span> · {t(`library.component.${reason}`)}
          </span>
        );
      })}
    </span>
  );
}
