import type { CompanionLibraryBinding, McpHealthReport } from "@ramulus/core";
import { useState } from "react";
import { LibraryItemIcon, libraryEntryIconProps } from "../destinations/library/LibraryItemIcon.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useUiStore } from "../state/ui-store.ts";
import { useCompanionActions } from "./use-companion.ts";
import type { useCompanionSkills } from "./use-companion-skills.ts";

export function CompanionSkillList({
  model,
  disabled,
  healthById,
  signingInId,
  onSignIn,
}: {
  model: ReturnType<typeof useCompanionSkills>;
  disabled: boolean;
  healthById?: Map<string, McpHealthReport>;
  signingInId?: string | null;
  onSignIn?: ((entryId: string) => void) | undefined;
}) {
  const t = useT();
  const ui = useUiStore();
  const { configure } = useCompanionActions();
  const { config, resources, isEnabled, editKey, savingBindings } = model;
  const [error, setError] = useState<string | null>(null);
  const save = async (libraryBindings: CompanionLibraryBinding[]) => {
    if (!config || !editKey || disabled || ui.getState().companionSkillEdits[editKey]) return;
    setError(null);
    ui.getState().set((s) => ({ companionSkillEdits: { ...s.companionSkillEdits, [editKey]: libraryBindings } }));
    try {
      const result = await configure(config.companionId, { libraryBindings }, { hostId: config.hostId, silent: true });
      if (result.error) setError(result.error);
    } finally {
      ui.getState().set((s) => {
        const edits = { ...s.companionSkillEdits };
        delete edits[editKey];
        return { companionSkillEdits: edits };
      });
    }
  };

  return (
    <>
      {error ? (
        <div className="notice err" role="alert">
          {error}
        </div>
      ) : null}
      {resources.length ? (
        <ul className="companion-capability-list">
          {resources.map((entry) => {
            const enabled = isEnabled(entry.id);
            const kind = entry.resource.kind === "mcp" ? "mcp" : "skill";
            const health = kind === "mcp" ? healthById?.get(entry.id) : undefined;
            const needsAuth = health?.status === "needs_auth";
            const status = needsAuth
              ? t("companion.scope.needsSignIn")
              : health?.status === "ok" && health.tools.length > 0
                ? t("library.connectors.toolsReady", { count: health.tools.length })
                : null;
            const type = t(`companion.market.kind.${kind}`);
            return (
              <li key={entry.id}>
                <label className="companion-capability-item">
                  <LibraryItemIcon {...libraryEntryIconProps(entry)} size={30} />
                  <span className="companion-capability-item-copy">
                    <strong title={entry.resource.name}>{entry.resource.name}</strong>
                    {status ? <span>{status}</span> : null}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={enabled}
                    aria-label={entry.resource.name}
                    aria-description={status ? `${type} · ${status}` : type}
                    aria-busy={savingBindings}
                    disabled={disabled || savingBindings}
                    onClick={() => void save(model.bindingsFor(entry.id, !enabled))}
                  />
                </label>
                {needsAuth && onSignIn ? (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={disabled || !!signingInId}
                    onClick={() => void onSignIn(entry.id)}
                  >
                    {signingInId === entry.id ? <span className="spin" /> : <Icon name="externalLink" cls="xs" />}
                    <span>{t("library.market.signInOAuth")}</span>
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
}
