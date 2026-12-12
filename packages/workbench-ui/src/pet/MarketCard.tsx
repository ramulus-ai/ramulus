// Shared rich Marketplace & Extensions card (concentric geometry, brand/PetAvatar/tile icons, status pills).
import type { PetMarketPack } from "@ramulus/core";
import type { ReactNode } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { MarketPackIcon } from "./MarketIcons.tsx";

interface MarketCardBadge {
  label: string;
  tone?: "ok" | "att" | "run" | "err" | "default";
}

export interface MarketCardProps {
  id: string;
  title: string;
  subtitle?: string | null;
  description: string;
  icon: ReactNode;
  badges?: readonly MarketCardBadge[];
  tags?: readonly string[];
  installed?: boolean;
  hasUpdate?: boolean;
  leadingMeta?: ReactNode;
  actions?: ReactNode;
  dataAttrs?: Record<string, string>;
  className?: string;
}

export function MarketCard({
  id,
  title,
  subtitle,
  description,
  icon,
  badges = [],
  tags = [],
  installed = false,
  hasUpdate = false,
  leadingMeta,
  actions,
  dataAttrs,
  className = "",
}: MarketCardProps) {
  const seenBadges = new Map<string, number>();
  return (
    <article
      className={`mkt-card${installed ? " is-installed" : ""}${hasUpdate ? " has-update" : ""}${className ? ` ${className}` : ""}`}
      data-pack-id={id}
      {...dataAttrs}
    >
      <div className="mkt-card-top">
        {icon}
        <div className="mkt-card-head">
          <div className="mkt-card-title-row">
            <strong className="mkt-card-title">{title}</strong>
            {badges.map((b) => {
              const base = `${b.tone ?? "default"}:${b.label}`;
              const occ = (seenBadges.get(base) ?? 0) + 1;
              seenBadges.set(base, occ);
              return (
                <span key={`${base}#${occ}`} className={`tag${b.tone && b.tone !== "default" ? ` ${b.tone}` : ""}`}>
                  {b.label}
                </span>
              );
            })}
          </div>
          {subtitle ? <div className="mkt-card-meta">{subtitle}</div> : null}
        </div>
      </div>

      <p className="mkt-card-desc">{description}</p>

      {tags.length > 0 ? (
        <div className="mkt-card-tags">
          {tags.slice(0, 4).map((tag) => (
            <span key={tag} className="tag">
              {tag}
            </span>
          ))}
        </div>
      ) : null}

      {leadingMeta || actions ? (
        <div className="mkt-card-foot">
          {leadingMeta ? <div className="mkt-card-meta">{leadingMeta}</div> : null}
          {actions ? <div className="mkt-card-foot-acts">{actions}</div> : null}
        </div>
      ) : null}
    </article>
  );
}

export function packDisplayTitle(pack: PetMarketPack, locale: string): string {
  return locale === "zh-CN" && pack.titleZh ? pack.titleZh : pack.title;
}

export function packDisplayDescription(pack: PetMarketPack, locale: string): string {
  return locale === "zh-CN" && pack.descriptionZh ? pack.descriptionZh : pack.description;
}

/** Instant fuzzy scorer across title, zhTitle, slug, tags, author, category, and capabilities. */
export function fuzzyMarketScore(fields: readonly (string | undefined | null)[], query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const tokens = q.split(/\s+/).filter(Boolean);
  let total = 0;
  const joined = fields
    .filter((f): f is string => Boolean(f))
    .join(" ")
    .toLowerCase();

  for (const token of tokens) {
    let tokenScore = 0;
    for (let i = 0; i < fields.length; i++) {
      const f = (fields[i] ?? "").toLowerCase();
      if (!f) continue;
      if (f === token) tokenScore = Math.max(tokenScore, 100);
      else if (f.startsWith(token)) tokenScore = Math.max(tokenScore, 70);
      else if (f.includes(token)) tokenScore = Math.max(tokenScore, i <= 1 ? 50 : 28);
    }
    if (tokenScore === 0) {
      // Subsequence fuzzy match (e.g. "ghub" -> "github")
      let qi = 0;
      for (let ci = 0; ci < joined.length && qi < token.length; ci++) {
        if (joined[ci] === token[qi]) qi += 1;
      }
      if (qi === token.length) tokenScore = 14;
    }
    if (tokenScore === 0) return 0;
    total += tokenScore;
  }
  return total;
}

export function PetMarketPackCard({
  pack,
  petName,
  hasPet,
  activeTarget,
  busy = false,
  onInstall,
  onOpenWizard,
}: {
  pack: PetMarketPack;
  petName: string;
  hasPet: boolean;
  activeTarget?: "host_shared" | "pet_scoped" | undefined;
  busy?: boolean;
  onInstall: (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => void;
  onOpenWizard?: (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => void;
}) {
  const t = useT();
  const locale = useLocale();
  const title = packDisplayTitle(pack, locale);
  const description = packDisplayDescription(pack, locale);
  const isInstalled = pack.installedTarget !== "none";
  const supportsHostShared =
    pack.category === "connector" ||
    pack.category === "skill" ||
    pack.category === "mcp" ||
    pack.category === "notificationPreset";
  const supportsPetScoped = hasPet || pack.category === "petTemplate";
  const resolvedTarget: "host_shared" | "pet_scoped" =
    activeTarget === "host_shared" && supportsHostShared
      ? "host_shared"
      : supportsPetScoped
        ? "pet_scoped"
        : "host_shared";
  const needsConfig = Boolean(pack.requiredEnv?.length);
  const isOAuthPending = isInstalled && pack.authKind === "oauth" && !pack.oauthConnected;
  const isConnector = pack.category === "connector";

  const badges: MarketCardBadge[] = [{ label: t(`pet.market.cat.${pack.category}`) }];
  if (isInstalled) {
    badges.push({
      label: t(`pet.market.installed.${pack.installedTarget}`),
      tone: "ok",
    });
  }
  if (pack.oauthConnected) {
    badges.push({
      label:
        pack.toolCount && pack.toolCount > 0
          ? t("library.connectors.toolsReady", { count: pack.toolCount })
          : t("library.connectors.connected"),
      tone: "ok",
    });
  } else if (isOAuthPending) {
    badges.push({
      label: t("pet.market.needsSignIn"),
      tone: "att",
    });
  }
  if (pack.liveSource) {
    badges.push({
      label: pack.category === "skill" ? "skills.sh" : "MCP Registry",
      tone: "default",
    });
  }
  if (pack.hasUpdate) {
    badges.push({
      label: t("pet.market.updateAvailable"),
      tone: "att",
    });
  }

  const alreadyCoveredByTarget =
    isInstalled &&
    !pack.hasUpdate &&
    !isOAuthPending &&
    !isConnector &&
    (pack.installedTarget === "host_shared" || pack.installedTarget === resolvedTarget);

  const primaryLabel = isConnector
    ? pack.oauthConnected
      ? t("library.connectors.manageApp")
      : t("library.connectors.connectApp")
    : pack.hasUpdate
      ? t("pet.market.updateAction")
      : isOAuthPending
        ? t("library.market.signInOAuth")
        : alreadyCoveredByTarget
          ? t("pet.market.installedShort")
          : needsConfig
            ? t("library.market.configure")
            : pack.authKind === "oauth"
              ? t("library.connectors.connectApp")
              : t("pet.market.install");

  const primaryIcon = isConnector
    ? "link"
    : pack.hasUpdate
      ? "reload"
      : isOAuthPending
        ? "externalLink"
        : alreadyCoveredByTarget
          ? "check"
          : needsConfig
            ? "sliders"
            : pack.authKind === "oauth"
              ? "link"
              : "plus";

  return (
    <MarketCard
      id={pack.id}
      title={title}
      subtitle={`${pack.author} · v${pack.version}`}
      description={description}
      icon={<MarketPackIcon pack={pack} />}
      badges={badges}
      tags={pack.tags}
      installed={isInstalled}
      hasUpdate={pack.hasUpdate}
      dataAttrs={{ "data-market-category": pack.category, "data-market-slug": pack.slug }}
      leadingMeta={
        !isConnector && supportsHostShared && supportsPetScoped ? (
          <span>
            {resolvedTarget === "host_shared"
              ? t("pet.market.targetAllPets")
              : t("pet.market.targetThisPet", { name: petName })}
          </span>
        ) : undefined
      }
      actions={
        <>
          <button
            type="button"
            className={`btn sm${alreadyCoveredByTarget ? " ghost" : " primary"}`}
            disabled={busy}
            onClick={() => {
              if (alreadyCoveredByTarget && onOpenWizard) {
                onOpenWizard(pack, resolvedTarget);
              } else {
                onInstall(pack, resolvedTarget);
              }
            }}
          >
            {busy ? <span className="spin" /> : <Icon name={primaryIcon} cls="xs" />}
            <span>{primaryLabel}</span>
          </button>
          {onOpenWizard && !isConnector ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("pet.market.preflight.title")}
              title={t("pet.market.preflight.title")}
              disabled={busy}
              onClick={() => onOpenWizard(pack, resolvedTarget)}
            >
              <Icon name="sliders" cls="xs" />
            </button>
          ) : null}
        </>
      }
    />
  );
}
