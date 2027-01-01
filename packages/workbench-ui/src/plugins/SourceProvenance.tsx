import type { PluginProvenance } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { copyClientText } from "../platform-io.ts";
import { CopyActionButton, useCopyFeedback } from "../workbench/preview/Controls.tsx";

const labels = {
  registry: "plugins.provenance.registry",
  author: "plugins.provenance.author",
  directory: "plugins.privateDirectory",
  sync: "plugins.provenance.sync",
} as const;

function CommunityCredit({
  source,
  adapted,
}: {
  source: Extract<PluginProvenance, { kind: "registry" }>;
  adapted: boolean;
}) {
  const t = useT();
  const { attribution, license, repository, path, commit, sourceDigest } = source;
  const ref = commit
    ? `https://github.com/${repository}/${/\.tsx?$/.test(path) ? "blob" : "tree"}/${commit}/plugins/${encodeURIComponent(path)}`
    : `${repository} · plugins/${path} · SHA-256 ${sourceDigest}`;
  const label = [attribution, license, ...(adapted ? [t("plugins.provenance.adapted")] : [])].join(" · ");
  const text = `${label}\n${ref}`;
  const { copied, markCopied } = useCopyFeedback(text);
  const [failed, setFailed] = useState<string>();
  return (
    <>
      <span className="plugin-credit plugin-caption">
        <span>
          <bdi>{attribution}</bdi> · <bdi>{license}</bdi>
        </span>
        <CopyActionButton
          label={t("plugins.provenance.copy")}
          copiedLabel={t("msg.copied")}
          cls="sm"
          iconCls="xs"
          copied={copied}
          onClick={async () => {
            const ok = await copyClientText(text);
            setFailed(ok ? undefined : text);
            if (ok) markCopied();
          }}
        />
      </span>
      {failed === text ? (
        <div className="plugin-credit-fallback">
          <span className="plugin-caption" role="status">
            {t("library.config.manual")}
          </span>
          <textarea
            className="input"
            aria-label={t("plugins.provenance.copy")}
            dir="auto"
            readOnly
            rows={4}
            value={text}
            onFocus={(event) => event.currentTarget.select()}
            onClick={(event) => event.currentTarget.select()}
          />
        </div>
      ) : null}
    </>
  );
}

/** The source of this saved revision is independent of its update channel. */
export function SourceProvenance({
  provenance,
  adapted,
}: {
  provenance: PluginProvenance | undefined;
  adapted: boolean;
}) {
  const t = useT();
  if (!provenance) return null;
  return (
    <div className="plugin-provenance">
      <div className="plugin-line">
        <strong>{t(labels[provenance.kind])}</strong>
        {adapted ? <span className="tag">{t("plugins.provenance.adapted")}</span> : null}
        {provenance.kind === "registry" ? (
          <CommunityCredit key={provenance.sourceDigest} source={provenance} adapted={adapted} />
        ) : null}
      </div>
      {provenance.kind === "directory" ? (
        <div className="plugin-caption">
          <bdi>{provenance.name}</bdi> · <bdi>{provenance.id}</bdi>
        </div>
      ) : provenance.kind !== "sync" ? (
        <div className="plugin-caption" dir="ltr">
          <bdi>{provenance.repository}</bdi> · <bdi>{provenance.path}</bdi>
          {provenance.commit ? (
            <>
              {" · "}
              <code title={provenance.commit}>{provenance.commit.slice(0, 12)}</code>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
