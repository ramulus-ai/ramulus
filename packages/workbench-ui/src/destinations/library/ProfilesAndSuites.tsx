import type { LibraryEntry, LibrarySuite, RoleArchetype } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { ProfileWizard } from "./ProfileWizard.tsx";
import { inferArchetype, profileDisplayTitle, SuiteMiniTopology, worktreePolicyLabel } from "./SuiteMiniTopology.tsx";
import { SuiteWizard } from "./SuiteWizard.tsx";

export function ProfileEditorModal({ entry, close }: { entry?: LibraryEntry | undefined; close: () => void }) {
  return <ProfileWizard entry={entry} close={close} />;
}

export function SuiteTopologyPreview({
  orchestration,
  profiles,
  templates,
}: {
  orchestration: LibrarySuite["orchestration"];
  profiles: ReadonlyArray<{
    name: string;
    description: string;
    access?: string | undefined;
    archetype?: RoleArchetype | undefined;
  }>;
  templates?: Readonly<Record<string, string>> | undefined;
}) {
  const t = useT();
  const api = useShell();
  const templateKeys = Object.keys(templates ?? {});
  const [selectedRole, setSelectedRole] = useState<string | null>(orchestration.entryProfile);

  return (
    <div className="lib-suite-preview">
      <div className="lib-suite-top">
        <span className="orch-pill is-run">
          <Icon name="suites" cls="xs" />
          <span>{t(`library.suite.mode.${orchestration.mode}` as "library.suite.mode.worktree-fanout")}</span>
        </span>
        <span className="orch-chip">
          {t("library.suite.entryRole")}: {profileDisplayTitle(t, orchestration.entryProfile)}
        </span>
        <span className="orch-chip">
          {t("library.suite.worktreePolicy")}: {worktreePolicyLabel(t, orchestration.worktreePolicy)}
        </span>
      </div>

      <SuiteMiniTopology
        orchestration={orchestration}
        profiles={profiles}
        selectedRole={selectedRole}
        onSelectRole={setSelectedRole}
      />

      <div className="lib-suite-roles">
        {profiles.map((prof) => {
          const arch = inferArchetype(prof.name, prof.archetype);
          const roleTitle = profileDisplayTitle(t, prof.name);
          const showSlug = roleTitle.toLowerCase() !== prof.name.toLowerCase();
          return (
            <button
              key={prof.name}
              type="button"
              className={`lib-mini-card${selectedRole === prof.name ? " is-selected" : ""}`}
              aria-pressed={selectedRole === prof.name}
              onClick={() => setSelectedRole(prof.name)}
            >
              <div className="orch-title-row">
                <strong className={showSlug ? undefined : "mono"}>{roleTitle}</strong>
                {showSlug ? <span className="dim mono">{prof.name}</span> : null}
                <span
                  className="orch-arch-badge"
                  data-archetype={arch}
                  title={t(`library.archetype.${arch}` as "library.archetype.planner")}
                >
                  {t(`library.archetype.short.${arch}` as "library.archetype.short.planner")}
                </span>
                {prof.access === "read-only" ? (
                  <span className="orch-pill is-muted">{t("library.profile.readOnlyTag")}</span>
                ) : null}
              </div>
              <small>{prof.description}</small>
            </button>
          );
        })}
      </div>

      {templateKeys.length > 0 ? (
        <div className="lib-suite-templates">
          <div className="lib-subhead">
            <span className="dim">{t("library.suite.templates")}</span>
            <small className="dim">{t("library.suite.templatesHint")}</small>
          </div>
          {templateKeys.map((tk) => (
            <div key={tk} className="lib-template-card">
              <div className="lib-template-head">
                <span className="mono">templates/{tk}</span>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() =>
                    void copyClientText(templates?.[tk] ?? "", api.platform).then((ok) => {
                      if (ok) api.overlays.toast(t("library.suite.copied"), { kind: "ok" });
                    })
                  }
                >
                  <Icon name="copy" cls="xs" />
                  <span>{t("library.suite.copyTemplate")}</span>
                </button>
              </div>
              <pre className="lib-code-preview">{templates?.[tk]}</pre>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function SuiteEditorModal({ entry, close }: { entry?: LibraryEntry | undefined; close: () => void }) {
  return <SuiteWizard entry={entry} close={close} />;
}
