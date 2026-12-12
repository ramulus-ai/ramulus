// Unified Pet Marketplace across categories (petTemplate, triggerPreset/notificationPreset,
// mcp, skill, petSkin/preview): instant fuzzy search, preflight conflict/reuse analysis,
// host_shared vs pet_scoped install wired into Library/Registry/Triggers, and sanitized template export.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CommandOf,
  type LibraryEntry,
  LibraryMcp,
  type PetAppearance,
  type PetInstanceConfig,
  type PetLibraryBinding,
  type PetMarketPack,
  type PetMarketPackCategory,
  PetTriggerRuleInput,
} from "@ramulus/core";
import { defaultPersonaForSpecies, getPetSpecies, PET_SPECIES, scanMemorySecrets } from "@ramulus/pet";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { COMPOSIO_ENTRY_NAME, COMPOSIO_MCP_URL, COMPOSIO_POPULAR_TOOLKITS } from "../library/composio.ts";
import type { McpHealthService } from "../library/mcp-health.ts";
import { FEATURED_MCP_SERVERS, type McpMarketService } from "../library/mcp-market.ts";
import type { McpOAuthService } from "../library/mcp-oauth.ts";
import { FEATURED_MARKET_SKILLS, type SkillsSourceService } from "../library/skills-source.ts";
import type { CommandStore } from "../ports.ts";
import type { PetDefaultsService } from "./defaults.ts";
import type { PetRegistryService } from "./registry.ts";
import type { PetTriggerService } from "./triggers.ts";
import type { PetWorkspaceSyncService } from "./workspace-sync.ts";

interface PetMarketPreflightItem {
  kind: string;
  id?: string;
  name: string;
  reason: string;
}

interface PetMarketPreflightCreateItem {
  kind: string;
  id?: string;
  name: string;
  detail: string;
}

export interface PetMarketPreflightResult {
  packId: string;
  category: PetMarketPackCategory;
  target: "host_shared" | "pet_scoped";
  canInstall: boolean;
  reused: PetMarketPreflightItem[];
  created: PetMarketPreflightCreateItem[];
  conflicts: PetMarketPreflightItem[];
  requiredCapabilities: string[];
  warnings: string[];
}

export interface PetMarketServiceDeps {
  repo: CommandStore;
  petsDir: string;
  defaults: PetDefaultsService;
  registry: PetRegistryService;
  triggers?: PetTriggerService | null;
  workspaceSync: PetWorkspaceSyncService;
  mcpOAuth?: McpOAuthService | null;
  mcpHealth?: McpHealthService | null;
  mcpMarket?: McpMarketService | null;
  skillsSource?: SkillsSourceService | null;
  now?: () => number;
}

function toKebabSlug(input: string): string {
  const s = input
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return s || "pack";
}

function makeAppearance(speciesId: string, colorwayId: string, accessoryId: string): PetAppearance {
  return {
    speciesId,
    colorwayId,
    accessoryId,
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  };
}

function hasBindingEnabled(bindings: readonly PetLibraryBinding[], entryId: string | undefined): boolean {
  if (!entryId) return false;
  return bindings.some((b) => b.entryId === entryId && b.mode === "enable");
}

function upsertEnableBinding(bindings: readonly PetLibraryBinding[], entryId: string): PetLibraryBinding[] {
  const filtered = bindings.filter((b) => b.entryId !== entryId);
  return [...filtered, { entryId, mode: "enable", pinnedRevision: null }];
}

function fuzzyScore(pack: PetMarketPack, q: string): number {
  if (!q) return 1;
  const ql = q.toLowerCase();
  let score = 0;
  if (pack.slug.toLowerCase() === ql || pack.id.toLowerCase() === ql) score += 100;
  else if (pack.slug.toLowerCase().includes(ql)) score += 60;
  if (pack.title.toLowerCase().includes(ql)) score += 50;
  if (pack.titleZh?.toLowerCase().includes(ql)) score += 50;
  if (pack.description.toLowerCase().includes(ql)) score += 25;
  if (pack.descriptionZh?.toLowerCase().includes(ql)) score += 25;
  if (pack.tags.some((t) => t.toLowerCase().includes(ql))) score += 30;
  if (pack.category.toLowerCase().includes(ql)) score += 20;
  return score;
}

function buildBuiltInPacks(): PetMarketPack[] {
  const packs: PetMarketPack[] = [];

  // 1. petTemplate packs
  packs.push(
    {
      id: "mkt_tpl_ramulus_daily",
      category: "petTemplate",
      slug: "daily-companion",
      title: "Daily Companion",
      titleZh: "日常贴心伙伴",
      description: "Warm daily assistant for reminders, notes, and lightweight workspace checks",
      descriptionZh: "温和稳重的日常伙伴，擅长提醒、笔记整理与轻量化工作区跟进",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["daily", "companion", "notes", "starter"],
      iconKind: "pet_avatar",
      iconRef: "ramulus",
      previewAppearance: makeAppearance("ramulus", "alabaster", "none"),
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        appearance: makeAppearance("ramulus", "alabaster", "none"),
        paceOverride: "normal",
        persona: defaultPersonaForSpecies("ramulus", "en"),
      },
    },
    {
      id: "mkt_tpl_owl_researcher",
      category: "petTemplate",
      slug: "deep-researcher",
      title: "Deep Researcher",
      titleZh: "深度研究搭档",
      description: "Focused investigator that breaks multi-step questions into Matters and Workers",
      descriptionZh: "擅长把复杂调研拆分为独立事项与 Worker 并行查证的资深研究伙伴",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["research", "papers", "analysis"],
      iconKind: "pet_avatar",
      iconRef: "owl",
      previewAppearance: makeAppearance("owl", "lilac", "glasses"),
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        appearance: makeAppearance("owl", "lilac", "glasses"),
        paceOverride: "normal",
        persona: defaultPersonaForSpecies("owl", "en"),
      },
    },
    {
      id: "mkt_tpl_otter_ops",
      category: "petTemplate",
      slug: "ops-triage-keeper",
      title: "Ops & Release Triage",
      titleZh: "运维与发布守望者",
      description: "Vigilant watcher for CI events, webhooks, and quiet-hours urgent alerts",
      descriptionZh: "专注 CI 状态、Webhook 分诊与静默时段高优告警的守望搭档",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["ops", "ci", "webhook", "triage"],
      iconKind: "pet_avatar",
      iconRef: "otter",
      previewAppearance: makeAppearance("otter", "river", "headphones"),
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        appearance: makeAppearance("otter", "river", "headphones"),
        paceOverride: "urgent",
        persona: defaultPersonaForSpecies("otter", "en"),
      },
    },
    {
      id: "mkt_tpl_personal_secretary",
      category: "petTemplate",
      slug: "inbox-calendar-companion",
      title: "Inbox & Calendar Companion",
      titleZh: "日程与邮件管家",
      description: "Personal assistant paired with Composio to triage Gmail, watch Calendar, and organize Notion notes",
      descriptionZh: "搭配 Composio 连接器的贴心管家，帮你梳理 Gmail、盯紧日历日程并沉淀 Notion 笔记",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["daily", "gmail", "calendar", "composio", "featured"],
      iconKind: "pet_avatar",
      iconRef: "fox",
      previewAppearance: makeAppearance("fox", "autumn", "beret"),
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        appearance: makeAppearance("fox", "autumn", "beret"),
        paceOverride: "normal",
        persona: defaultPersonaForSpecies("fox", "en"),
        recommendedConnectors: ["gmail", "googlecalendar", "notion"],
      },
    },
  );

  // 1.5. connector packs (Composio managed OAuth gateway + popular SaaS apps)
  packs.push({
    id: "mkt_conn_composio",
    category: "connector",
    slug: "composio",
    title: "Composio Connectors Hub",
    titleZh: "Composio 应用连接中心",
    description:
      "Sign in once with OAuth to give your Pet access to Gmail, Calendar, Drive, Slack, Notion & 1,000+ apps",
    descriptionZh: "一键 OAuth 登录即可为宠物接通 Gmail、Google 日历、Drive、Slack、Notion 等 1,000+ 常用应用",
    author: "Composio",
    version: "1.0.0",
    tags: ["featured", "composio", "oauth", "gmail", "calendar", "slack", "notion", "github"],
    iconKind: "brand_svg",
    iconRef: "composio",
    installedTarget: "none",
    hasUpdate: false,
    authKind: "oauth",
    payload: {
      name: COMPOSIO_ENTRY_NAME,
      server: {
        transport: "http",
        url: COMPOSIO_MCP_URL,
        bearerTokenEnv: null,
        oauth: { mode: "auto", scopes: ["openid", "profile", "email", "offline_access"] },
      } satisfies LibraryMcp,
      requiredEnv: [],
    },
  });

  for (const app of COMPOSIO_POPULAR_TOOLKITS) {
    packs.push({
      id: `mkt_conn_${app.slug}`,
      category: "connector",
      slug: app.slug,
      title: app.name,
      titleZh: app.name,
      description: app.description,
      descriptionZh: app.descriptionZh,
      author: "Composio",
      version: "1.0.0",
      tags: [app.category, "composio", ...(app.popular ? ["featured"] : [])],
      iconKind: "brand_svg",
      iconRef: app.iconRef,
      installedTarget: "none",
      hasUpdate: false,
      authKind: "composio",
      composioToolkit: app.slug,
      payload: {
        name: COMPOSIO_ENTRY_NAME,
        composioToolkit: app.slug,
        server: {
          transport: "http",
          url: COMPOSIO_MCP_URL,
          bearerTokenEnv: null,
          oauth: { mode: "auto", scopes: ["openid", "profile", "email", "offline_access"] },
        } satisfies LibraryMcp,
        requiredEnv: [],
      },
    });
  }

  // 2. triggerPreset & notificationPreset packs
  packs.push(
    {
      id: "mkt_trig_morning_brief",
      category: "triggerPreset",
      slug: "morning-brief",
      title: "Morning Daily Brief",
      titleZh: "每日晨报简报",
      description: "Scheduled weekday digest summarizing pending matters and workspace updates",
      descriptionZh: "每个工作日上午自动汇总待办事项与工作区动态",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["schedule", "digest", "morning"],
      iconKind: "tile",
      iconRef: "sunrise",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        trigger: {
          slug: "morning-brief",
          title: "Morning Daily Brief",
          enabled: true,
          source: {
            type: "schedule",
            scheduleId: null,
            cadence: { kind: "daily", hour: 9, minute: 0 },
            timeZone: "UTC",
            missedPolicy: "skip",
          },
          fields: ["scheduledAt", "slug"],
          debounceMs: 1000,
          coalesceWindowSec: 0,
          cooldownSec: 300,
          overlap: "skip",
          quietHoursPolicy: "defer_digest",
          untrustedSource: false,
          grantCap: "standard",
          notificationMode: "inherit",
          instructionBrief: "Prepare a concise morning briefing of active matters and recent activity.",
        } satisfies PetTriggerRuleInput,
      },
    },
    {
      id: "mkt_trig_agent_error_watch",
      category: "triggerPreset",
      slug: "agent-failure-watch",
      title: "Agent Failure Watch",
      titleZh: "Agent 异常守望",
      description: "Listen to Host turn completion/failure events and triage failures immediately",
      descriptionZh: "监听 Host 运行事件并在任务失败时第一时间进行分诊",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["ramulus_event", "ops", "errors"],
      iconKind: "tile",
      iconRef: "radar",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        trigger: {
          slug: "agent-failure-watch",
          title: "Agent Failure Watch",
          enabled: true,
          source: {
            type: "ramulus_event",
            eventTypes: ["turn.upserted"],
          },
          filter: { "turn.status": "failed" },
          fields: ["type", "turn.turnId", "turn.agentId", "turn.status", "turn.error"],
          debounceMs: 500,
          coalesceWindowSec: 30,
          cooldownSec: 15,
          overlap: "merge",
          quietHoursPolicy: "defer_digest",
          untrustedSource: false,
          grantCap: "readonly_triage",
          notificationMode: "inherit",
          instructionBrief: "Inspect the failed turn summary and publish a brief alert only if intervention is needed.",
        } satisfies PetTriggerRuleInput,
      },
    },
    {
      id: "mkt_trig_inbox_calendar_brief",
      category: "triggerPreset",
      slug: "inbox-calendar-brief",
      title: "Morning Inbox & Calendar Brief",
      titleZh: "晨间邮件与日程简报",
      description: "Weekday morning digest reviewing unread priority emails and today's calendar via Composio",
      descriptionZh: "工作日早晨通过 Composio 自动整理今日会议日程与高优未读邮件",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["schedule", "digest", "gmail", "calendar", "composio", "featured"],
      iconKind: "tile",
      iconRef: "sunrise",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        trigger: {
          slug: "inbox-calendar-brief",
          title: "Morning Inbox & Calendar Brief",
          enabled: true,
          source: {
            type: "schedule",
            scheduleId: null,
            cadence: { kind: "daily", hour: 8, minute: 30 },
            timeZone: "UTC",
            missedPolicy: "skip",
          },
          fields: ["scheduledAt", "slug"],
          debounceMs: 1000,
          coalesceWindowSec: 0,
          cooldownSec: 300,
          overlap: "skip",
          quietHoursPolicy: "defer_digest",
          untrustedSource: false,
          grantCap: "standard",
          notificationMode: "inherit",
          instructionBrief:
            "Check today's Google Calendar events and important unread Gmail messages via Composio, then publish a crisp morning summary.",
        } satisfies PetTriggerRuleInput,
      },
    },
    {
      id: "mkt_notify_urgent_only",
      category: "notificationPreset",
      slug: "urgent-mobile-redacted",
      title: "Urgent Redacted Mobile Push",
      titleZh: "紧急脱敏移动端推送",
      description: "Enable local desktop alerts plus redacted mobile push notifications",
      descriptionZh: "开启桌面本地通知与严格脱敏的移动端推送提醒",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["notification", "push", "privacy"],
      iconKind: "tile",
      iconRef: "bell",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        mode: "custom",
        desktopLocal: true,
        mobileRedactedPush: true,
      },
    },
  );

  // 3. mcp packs
  for (const item of FEATURED_MCP_SERVERS) {
    const slug = toKebabSlug(item.name);
    packs.push({
      id: `mkt_mcp_${slug}`,
      category: "mcp",
      slug,
      title: item.title,
      description: item.description,
      author: "MCP Featured",
      version: "1.0.0",
      tags: [...item.tags],
      iconKind: "brand_svg",
      iconRef: slug,
      ...(item.iconUrl ? { iconUrl: item.iconUrl } : {}),
      installedTarget: "none",
      hasUpdate: false,
      ...(item.authKind ? { authKind: item.authKind } : {}),
      ...(item.requiredEnv.length ? { requiredEnv: [...item.requiredEnv] } : {}),
      ...(item.composioToolkit ? { composioToolkit: item.composioToolkit } : {}),
      ...(item.runtime ? { runtime: item.runtime } : {}),
      payload: {
        name: slug,
        server: item.server,
        requiredEnv: item.requiredEnv,
        ...(item.envSpecs ? { envSpecs: item.envSpecs } : {}),
        ...(item.sampleTools ? { sampleTools: item.sampleTools } : {}),
      },
    });
  }

  // 5. skill packs
  for (const sk of FEATURED_MARKET_SKILLS) {
    packs.push({
      id: `mkt_skill_${toKebabSlug(sk.name)}`,
      category: "skill",
      slug: toKebabSlug(sk.name),
      title: sk.name,
      description: sk.description,
      author: sk.repo,
      version: "1.0.0",
      tags: ["skill", "featured"],
      iconKind: "tile",
      iconRef: "sparkles",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: toKebabSlug(sk.name),
        description: sk.description,
        repo: sk.repo,
        ref: sk.ref,
        subpath: sk.subpath,
        text: `# ${sk.name}\n\n${sk.description}\n\nSource: ${sk.homepage ?? sk.repo}\n`,
      },
    });
  }

  // 6. petSkin / preview packs from PET_SPECIES
  for (const species of PET_SPECIES) {
    const defaultColorway = species.colorways[0];
    if (!defaultColorway) continue;
    const baseApp = makeAppearance(species.id, defaultColorway.id, species.defaultAccessoryId);
    packs.push({
      id: `mkt_skin_${species.id}_${defaultColorway.id}`,
      category: "petSkin",
      slug: `${species.id}-${defaultColorway.id}`,
      title: `${species.name.en} · ${defaultColorway.name.en}`,
      titleZh: `${species.name["zh-CN"]} · ${defaultColorway.name["zh-CN"]}`,
      description: species.desc.en,
      descriptionZh: species.desc["zh-CN"],
      author: "Ramulus Studio",
      version: "1.0.0",
      tags: [species.category, species.id, defaultColorway.id],
      iconKind: "pet_avatar",
      iconRef: species.id,
      previewAppearance: baseApp,
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        appearance: baseApp,
      },
    });
    if (species.colorways[1]) {
      const alt = species.colorways[1];
      const altApp = makeAppearance(species.id, alt.id, species.defaultAccessoryId);
      packs.push({
        id: `mkt_preview_${species.id}_${alt.id}`,
        category: "preview",
        slug: `${species.id}-${alt.id}-preview`,
        title: `${species.name.en} · ${alt.name.en} Look`,
        titleZh: `${species.name["zh-CN"]} · ${alt.name["zh-CN"]} 造型预览`,
        description: species.tagline.en,
        descriptionZh: species.tagline["zh-CN"],
        author: "Ramulus Studio",
        version: "1.0.0",
        tags: [species.category, species.id, alt.id, "preview"],
        iconKind: "pet_avatar",
        iconRef: species.id,
        previewAppearance: altApp,
        installedTarget: "none",
        hasUpdate: false,
        payload: {
          appearance: altApp,
        },
      });
    }
  }

  return packs;
}

export class PetMarketService {
  readonly #deps: PetMarketServiceDeps;
  readonly #now: () => number;
  readonly #builtInPacks: PetMarketPack[];

  constructor(deps: PetMarketServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#builtInPacks = buildBuiltInPacks();
  }

  private exportedTemplatesPath(): string {
    return join(this.#deps.petsDir, ".exported-templates.json");
  }

  private loadExportedTemplates(): PetMarketPack[] {
    const file = this.exportedTemplatesPath();
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as PetMarketPack[]) : [];
    } catch {
      return [];
    }
  }

  private saveExportedTemplate(pack: PetMarketPack): void {
    mkdirSync(this.#deps.petsDir, { recursive: true });
    const existing = this.loadExportedTemplates().filter((p) => p.id !== pack.id);
    existing.unshift(pack);
    writeFileSync(this.exportedTemplatesPath(), JSON.stringify(existing, null, 2), "utf8");
  }

  private allPacks(): PetMarketPack[] {
    return [...this.loadExportedTemplates(), ...this.#builtInPacks];
  }

  private findPack(packId: string): PetMarketPack | null {
    return this.allPacks().find((p) => p.id === packId || p.slug === packId) ?? null;
  }

  private computeInstalledTarget(
    pack: PetMarketPack,
    defaultBindings: readonly PetLibraryBinding[],
    pet: PetInstanceConfig | null,
    library: readonly LibraryEntry[],
  ): PetMarketPack["installedTarget"] {
    if (pack.category === "skill" || pack.category === "mcp" || pack.category === "connector") {
      const name = String(pack.payload.name ?? pack.slug);
      const kind = pack.category === "skill" ? "skill" : "mcp";
      const entry = library.find((e) => e.resource.kind === kind && e.resource.name === name && !e.disabled);
      if (!entry) return "none";
      const sharedEnabled =
        hasBindingEnabled(defaultBindings, entry.id) ||
        entry.targets.some((t) => t.workspaceId === null && t.mode !== "disable");
      const petEnabled = pet ? hasBindingEnabled(pet.libraryBindings, entry.id) : false;
      if (sharedEnabled && petEnabled) return "both";
      if (petEnabled) return "pet_scoped";
      if (sharedEnabled) return "host_shared";
      return "none";
    }
    if (pack.category === "triggerPreset" && pet) {
      const trigInput = pack.payload.trigger as Partial<PetTriggerRuleInput> | undefined;
      const slug = trigInput?.slug ?? pack.slug;
      const found = this.#deps.repo.petTriggerBySlug(pet.petId, slug);
      return found ? "pet_scoped" : "none";
    }
    if ((pack.category === "petSkin" || pack.category === "preview") && pack.previewAppearance && pet) {
      const matchPet =
        pet.appearance.speciesId === pack.previewAppearance.speciesId &&
        pet.appearance.colorwayId === pack.previewAppearance.colorwayId;
      return matchPet ? "pet_scoped" : "none";
    }
    return "none";
  }

  private enrichRuntimeState(
    pack: PetMarketPack,
    defaultBindings: readonly PetLibraryBinding[],
    pet: PetInstanceConfig | null,
    library: readonly LibraryEntry[],
  ): PetMarketPack {
    const installedTarget = this.computeInstalledTarget(pack, defaultBindings, pet, library);
    if (pack.category !== "mcp" && pack.category !== "connector") {
      return { ...pack, installedTarget };
    }
    const name = String(pack.payload.name ?? pack.slug);
    const entry = library.find((e) => e.resource.kind === "mcp" && e.resource.name === name);
    const accounts = entry && this.#deps.mcpOAuth ? this.#deps.mcpOAuth.listAccounts(entry.id) : [];
    const hasActiveOAuth = accounts.some((a) => !a.expired);
    const health =
      entry && this.#deps.mcpHealth
        ? this.#deps.mcpHealth.getAllHealth().find((h) => h.entryId === entry.id)
        : undefined;
    const hasApiKeyCred = Boolean(
      entry &&
        entry.resource.kind === "mcp" &&
        entry.resource.server.transport !== "stdio" &&
        (entry.resource.server.bearerCredentialId || entry.resource.server.headers?.some((h) => h.credentialId)),
    );
    return {
      ...pack,
      installedTarget,
      entryId: entry?.id ?? null,
      oauthConnected: hasActiveOAuth || hasApiKeyCred || health?.status === "ok",
      ...(health ? { toolCount: health.tools.length } : {}),
    };
  }

  list(query: { q?: string; category?: string; petId?: string }): PetMarketPack[] {
    const defaults = this.#deps.defaults.get();
    const pet = query.petId ? this.#deps.registry.getPet(query.petId) : null;
    const library = this.#deps.repo.library();
    const q = (query.q ?? "").trim();

    let packs = this.allPacks();
    if (query.category && query.category !== "all") {
      packs = packs.filter((p) => p.category === query.category);
    }

    const scored = packs
      .map((p) => ({
        pack: this.enrichRuntimeState(p, defaults.libraryBindings, pet, library),
        score: fuzzyScore(p, q),
      }))
      .filter((item) => !q || item.score > 0);

    if (q) {
      scored.sort((a, b) => b.score - a.score);
    }
    return scored.map((s) => s.pack);
  }

  /** Async search merging built-in Pet packs with live skills.sh & Official MCP Registry when searching. */
  async listLive(
    query: { q?: string; category?: string; petId?: string; live?: boolean },
    signal?: AbortSignal,
  ): Promise<PetMarketPack[]> {
    const base = this.list(query);
    const q = (query.q ?? "").trim();
    const wantsLive = Boolean(query.live) || q.length >= 2;
    if (!wantsLive || process.env.VITEST) return base;

    const defaults = this.#deps.defaults.get();
    const pet = query.petId ? this.#deps.registry.getPet(query.petId) : null;
    const library = this.#deps.repo.library();
    const seenIds = new Set(base.map((p) => p.id));
    const seenMcpSlugs = new Set(base.filter((p) => p.category === "mcp").map((p) => p.slug));
    const seenSkillSlugs = new Set(base.filter((p) => p.category === "skill").map((p) => p.slug));
    const extra: PetMarketPack[] = [];

    const wantMcp = !query.category || query.category === "all" || query.category === "mcp";
    const wantSkill = !query.category || query.category === "all" || query.category === "skill";

    const [liveMcps, liveSkills] = await Promise.all([
      wantMcp && this.#deps.mcpMarket && q.length >= 2
        ? this.#deps.mcpMarket.search(q, signal, { view: "popular" }).catch(() => [])
        : Promise.resolve([]),
      wantSkill && this.#deps.skillsSource && q.length >= 2
        ? this.#deps.skillsSource.searchMarket(q, signal).catch(() => [])
        : Promise.resolve([]),
    ]);

    for (const item of liveMcps.slice(0, 18)) {
      const slug = toKebabSlug(item.name);
      if (seenMcpSlugs.has(slug)) continue;
      const id = `mkt_mcp_live_${slug}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seenMcpSlugs.add(slug);
      extra.push(
        this.enrichRuntimeState(
          {
            id,
            category: "mcp",
            slug,
            title: item.title || item.name,
            description: item.description,
            author: item.source === "registry" ? "MCP Registry" : "MCP",
            version: item.version || "1.0.0",
            tags: [...item.tags, "registry"],
            iconKind: "brand_svg",
            iconRef: slug,
            ...(item.iconUrl ? { iconUrl: item.iconUrl } : {}),
            installedTarget: "none",
            hasUpdate: false,
            ...(item.authKind ? { authKind: item.authKind } : {}),
            ...(item.requiredEnv.length ? { requiredEnv: [...item.requiredEnv] } : {}),
            ...(item.runtime ? { runtime: item.runtime } : {}),
            ...(item.runtimeAvailable !== undefined ? { runtimeAvailable: item.runtimeAvailable } : {}),
            liveSource: true,
            payload: {
              name: slug,
              server: item.server,
              requiredEnv: item.requiredEnv,
              ...(item.envSpecs ? { envSpecs: item.envSpecs } : {}),
            },
          },
          defaults.libraryBindings,
          pet,
          library,
        ),
      );
    }

    for (const sk of liveSkills.slice(0, 18)) {
      const slug = toKebabSlug(sk.name);
      if (seenSkillSlugs.has(slug)) continue;
      const id = `mkt_skill_live_${slug}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seenSkillSlugs.add(slug);
      extra.push(
        this.enrichRuntimeState(
          {
            id,
            category: "skill",
            slug,
            title: sk.name,
            description: sk.description === `${sk.repo}/${sk.name}` ? `Skill from ${sk.repo}` : sk.description,
            author: sk.repo,
            version: "1.0.0",
            tags: ["skill", "skills.sh", ...(sk.category ? [sk.category] : [])],
            iconKind: "tile",
            iconRef: "sparkles",
            installedTarget: "none",
            hasUpdate: false,
            liveSource: true,
            payload: {
              name: slug,
              skillId: sk.skillId ?? sk.name,
              description: sk.description,
              repo: sk.repo,
              ref: sk.ref || "main",
              ...(sk.subpath ? { subpath: sk.subpath } : {}),
              text: `# ${sk.name}\n\n${sk.description}\n\nSource: ${sk.homepage ?? sk.repo}\n`,
            },
          },
          defaults.libraryBindings,
          pet,
          library,
        ),
      );
    }

    return [...base, ...extra];
  }

  preflight(input: {
    packId: string;
    target: "host_shared" | "pet_scoped";
    petId?: string | null;
  }): PetMarketPreflightResult {
    const pack = this.findPack(input.packId);
    if (!pack) throw new CommandError("not_found", `Marketplace pack not found: ${input.packId}`);

    let targetPet: PetInstanceConfig | null = null;
    if (input.petId) {
      targetPet = this.#deps.registry.getPet(input.petId);
      if (!targetPet) throw new CommandError("not_found", `Pet not found: ${input.petId}`);
    } else if (input.target === "pet_scoped" && pack.category !== "petTemplate") {
      throw new CommandError("invalid_input", "petId is required for pet_scoped preflight");
    }

    const reused: PetMarketPreflightItem[] = [];
    const created: PetMarketPreflightCreateItem[] = [];
    const conflicts: PetMarketPreflightItem[] = [];
    const requiredCapabilities: string[] = [];
    const warnings: string[] = [];
    const library = this.#deps.repo.library();
    const defaults = this.#deps.defaults.get();

    if (pack.category === "skill") {
      const name = String(pack.payload.name ?? pack.slug);
      const existing = library.find((e) => e.resource.kind === "skill" && e.resource.name === name);
      if (existing) {
        reused.push({
          kind: "skill",
          id: existing.id,
          name,
          reason: `Reuses existing Library skill '${name}'`,
        });
      } else {
        created.push({
          kind: "skill",
          name,
          detail: `Creates Library skill '${name}'`,
        });
      }
      if (input.target === "host_shared") {
        if (hasBindingEnabled(defaults.libraryBindings, existing?.id)) {
          reused.push({ kind: "defaultBinding", name, reason: "Already enabled in host defaults" });
        } else {
          created.push({ kind: "defaultBinding", name, detail: "Enables skill in host defaults" });
        }
      } else if (targetPet) {
        if (hasBindingEnabled(targetPet.libraryBindings, existing?.id)) {
          reused.push({
            kind: "petBinding",
            id: targetPet.petId,
            name,
            reason: `Already enabled on Pet '${targetPet.persona.name}'`,
          });
        } else {
          created.push({
            kind: "petBinding",
            id: targetPet.petId,
            name,
            detail: `Enables skill on Pet '${targetPet.persona.name}'`,
          });
        }
      }
      requiredCapabilities.push("skills");
    } else if (pack.category === "mcp" || pack.category === "connector") {
      const name = String(pack.payload.name ?? pack.slug);
      const desiredServer = pack.payload.server as LibraryMcp | undefined;
      const existing = library.find((e) => e.resource.kind === "mcp" && e.resource.name === name);
      if (existing && existing.resource.kind === "mcp") {
        if (desiredServer && existing.resource.server.transport !== desiredServer.transport) {
          conflicts.push({
            kind: "mcp",
            id: existing.id,
            name,
            reason: `Existing Library MCP '${name}' uses '${existing.resource.server.transport}' instead of '${desiredServer.transport}'`,
          });
        } else {
          reused.push({
            kind: "mcp",
            id: existing.id,
            name,
            reason: `Reuses existing Library MCP '${name}'`,
          });
        }
      } else {
        created.push({
          kind: "mcp",
          name,
          detail:
            pack.category === "connector"
              ? `Sets up Composio Connector gateway in Library`
              : `Creates Library MCP '${name}'`,
        });
      }
      if (desiredServer && desiredServer.transport !== "stdio" && desiredServer.oauth) {
        requiredCapabilities.push("mcp", "oauth");
      } else {
        requiredCapabilities.push("mcp");
      }
      if (pack.composioToolkit) {
        requiredCapabilities.push(`composio:${pack.composioToolkit}`);
      }
    } else if (pack.category === "triggerPreset") {
      const trigInput = pack.payload.trigger as Partial<PetTriggerRuleInput> | undefined;
      const slug = trigInput?.slug ?? pack.slug;
      const petForCheck = targetPet ?? this.#deps.repo.primaryPet();
      if (petForCheck) {
        const existing = this.#deps.repo.petTriggerBySlug(petForCheck.petId, slug);
        if (existing) {
          conflicts.push({
            kind: "trigger",
            id: existing.triggerId,
            name: slug,
            reason: `Trigger slug '${slug}' already exists on Pet '${petForCheck.persona.name}'`,
          });
        } else {
          created.push({
            kind: "trigger",
            name: slug,
            detail: `Creates trigger '${slug}' on Pet '${petForCheck.persona.name}'`,
          });
        }
      } else {
        created.push({
          kind: "trigger",
          name: slug,
          detail: `Creates trigger '${slug}'`,
        });
      }
    } else if (pack.category === "notificationPreset") {
      const scopeId = input.target === "host_shared" ? null : (targetPet?.petId ?? null);
      const existingRule = this.#deps.repo.petNotificationRuleForPet(scopeId);
      if (existingRule) {
        warnings.push(`Updates existing notification rule (${existingRule.ruleId})`);
        reused.push({
          kind: "notificationRule",
          id: existingRule.ruleId,
          name: scopeId ?? "host",
          reason: "Updates existing notification rule",
        });
      } else {
        created.push({
          kind: "notificationRule",
          name: scopeId ?? "host",
          detail: "Creates notification rule",
        });
      }
    } else if (pack.category === "petSkin" || pack.category === "preview") {
      const effectivePet = targetPet ?? this.#deps.repo.primaryPet();
      created.push({
        kind: "pet.appearance",
        ...(effectivePet ? { id: effectivePet.petId } : {}),
        name: effectivePet?.persona.name ?? "primary",
        detail: "Updates Pet appearance",
      });
    } else if (pack.category === "petTemplate") {
      if (targetPet && input.target === "pet_scoped") {
        created.push({
          kind: "pet.configure",
          id: targetPet.petId,
          name: targetPet.persona.name,
          detail: "Applies template persona and appearance to Pet",
        });
      } else {
        created.push({
          kind: "pet.create",
          name: pack.slug,
          detail: `Creates new Pet from template '${pack.title}'`,
        });
      }
      const bundledSkills = Array.isArray(pack.payload.librarySkillNames)
        ? (pack.payload.librarySkillNames as string[])
        : [];
      for (const skName of bundledSkills) {
        const existing = library.find((e) => e.resource.kind === "skill" && e.resource.name === skName);
        if (existing) {
          reused.push({
            kind: "skill",
            id: existing.id,
            name: skName,
            reason: `Reuses Library skill '${skName}'`,
          });
        } else {
          warnings.push(`Template references optional skill '${skName}' not yet in Library`);
        }
      }
    }

    return {
      packId: pack.id,
      category: pack.category,
      target: input.target,
      canInstall: conflicts.length === 0,
      reused,
      created,
      conflicts,
      requiredCapabilities,
      warnings,
    };
  }

  async install(cmd: CommandOf<"pet.market.install">): Promise<{
    packId: string;
    category: PetMarketPackCategory;
    target: "host_shared" | "pet_scoped";
    installedEntryId: string | null;
    petId: string | null;
    triggerId: string | null;
    oauthRequired: boolean;
    applied: string[];
  }> {
    const pack = this.findPack(cmd.packId);
    if (!pack) throw new CommandError("not_found", `Marketplace pack not found: ${cmd.packId}`);

    if (cmd.target === "pet_scoped" && !cmd.petId && pack.category !== "petTemplate") {
      throw new CommandError("invalid_input", "petId is required for pet_scoped install");
    }
    const targetPet = cmd.petId ? this.#deps.registry.getPet(cmd.petId) : null;
    if (cmd.petId && !targetPet) {
      throw new CommandError("not_found", `Pet not found: ${cmd.petId}`);
    }

    const pre = this.preflight({
      packId: pack.id,
      target: cmd.target,
      petId: cmd.petId ?? null,
    });
    if (!pre.canInstall) {
      const overrideSlug = typeof cmd.options?.slug === "string" ? cmd.options.slug.trim() : "";
      if (pack.category === "triggerPreset" && overrideSlug.length > 0) {
        const effectivePet = targetPet ?? this.#deps.repo.primaryPet();
        if (effectivePet && this.#deps.repo.petTriggerBySlug(effectivePet.petId, overrideSlug)) {
          throw new CommandError(
            "conflict",
            `Trigger slug '${overrideSlug}' already exists on Pet '${effectivePet.persona.name}'`,
          );
        }
      } else if (cmd.options?.force !== true) {
        throw new CommandError("conflict", pre.conflicts[0]?.reason ?? "Marketplace install preflight conflict");
      }
    }

    const applied: string[] = [];
    let installedEntryId: string | null = null;
    let outPetId: string | null = targetPet?.petId ?? null;
    let triggerId: string | null = null;
    let oauthRequired = false;
    const ts = this.#now();

    if (pack.category === "skill") {
      const name = toKebabSlug(String(pack.payload.name ?? pack.slug));
      let entry = this.#deps.repo.library().find((e) => e.resource.kind === "skill" && e.resource.name === name);
      if (!entry) {
        // Download the real full Skill package from GitHub when available outside offline unit tests
        const repo = typeof pack.payload.repo === "string" ? pack.payload.repo.trim() : "";
        const ref = typeof pack.payload.ref === "string" && pack.payload.ref.trim() ? pack.payload.ref.trim() : "main";
        const subpath = typeof pack.payload.subpath === "string" ? pack.payload.subpath.trim() : "";
        if (!process.env.VITEST && repo && this.#deps.skillsSource) {
          try {
            const source = subpath ? `https://github.com/${repo}/tree/${ref}/${subpath}` : `${repo}@${ref}`;
            const installedRes = await this.#deps.skillsSource.installFromSource({
              source,
              ...(subpath ? { subpaths: [subpath] } : {}),
              skillName: typeof pack.payload.skillId === "string" ? pack.payload.skillId : name,
            });
            const createdId = installedRes.installed[0]?.entryId;
            if (createdId) {
              entry = this.#deps.repo.libraryEntry(createdId) ?? undefined;
              if (entry) applied.push(`library:installedFromSource:${entry.id}`);
            }
          } catch {
            // Graceful fallback to embedded skill markdown when offline
          }
        }
      }
      if (!entry) {
        const text =
          typeof pack.payload.text === "string" && pack.payload.text.trim()
            ? pack.payload.text
            : `# ${name}\n\n${pack.description}\n`;
        const created: LibraryEntry = {
          id: newId("lib"),
          revision: 1,
          createdAt: ts,
          updatedAt: ts,
          origin: {
            kind: "market",
            registry: "ramulus-pet-market",
            packageId: pack.id,
          },
          resource: {
            kind: "skill",
            name,
            description: String(pack.payload.description ?? pack.description).slice(0, 1024),
            text,
            source: "library",
          },
          targets: [],
        };
        entry = created;
        this.#deps.repo.write(() => this.#deps.repo.saveLibraryEntry(created));
        applied.push(`library:created:${created.id}`);
      } else if (!applied.some((a) => a.startsWith("library:installedFromSource:"))) {
        applied.push(`library:reused:${entry.id}`);
      }
      installedEntryId = entry.id;
      this.bindEntry(entry.id, cmd.target, targetPet);
      applied.push(cmd.target === "host_shared" ? `hostDefaults:bound:${entry.id}` : `pet:bound:${entry.id}`);
    } else if (pack.category === "mcp" || pack.category === "connector") {
      const name = toKebabSlug(String(pack.payload.name ?? pack.slug));
      const overrideParsed = cmd.options?.server ? LibraryMcp.safeParse(cmd.options.server) : null;
      const server = overrideParsed?.success ? overrideParsed.data : (pack.payload.server as LibraryMcp);
      let entry = this.#deps.repo.library().find((e) => e.resource.kind === "mcp" && e.resource.name === name);
      if (!entry) {
        const created: LibraryEntry = {
          id: newId("lib"),
          revision: 1,
          createdAt: ts,
          updatedAt: ts,
          note: pack.description.slice(0, 200),
          origin: {
            kind: "market",
            registry: "ramulus-pet-market",
            packageId: pack.id,
          },
          resource: {
            kind: "mcp",
            name,
            server,
          },
          targets: [],
        };
        entry = created;
        this.#deps.repo.write(() => this.#deps.repo.saveLibraryEntry(created));
        applied.push(`library:created:${created.id}`);
      } else {
        if (overrideParsed?.success) {
          const updated: LibraryEntry = {
            ...entry,
            revision: entry.revision + 1,
            updatedAt: ts,
            disabled: false,
            resource: { kind: "mcp", name, server },
          };
          entry = updated;
          this.#deps.repo.write(() => this.#deps.repo.saveLibraryEntry(updated));
          applied.push(`library:updated:${entry.id}`);
        } else {
          applied.push(`library:reused:${entry.id}`);
        }
      }
      installedEntryId = entry.id;
      this.bindEntry(entry.id, cmd.target, targetPet);
      applied.push(cmd.target === "host_shared" ? `hostDefaults:bound:${entry.id}` : `pet:bound:${entry.id}`);
      if (server.transport !== "stdio" && server.oauth) {
        const accts = this.#deps.mcpOAuth ? this.#deps.mcpOAuth.listAccounts(entry.id) : [];
        oauthRequired = !accts.some((a) => !a.expired);
      }
    } else if (pack.category === "triggerPreset") {
      const pet = targetPet ?? this.#deps.repo.primaryPet();
      if (!pet) throw new CommandError("not_found", "No Pet available for triggerPreset install");
      outPetId = pet.petId;
      if (!this.#deps.triggers) {
        throw new CommandError("unavailable", "Trigger subsystem not initialized");
      }
      const rawTrigger = pack.payload.trigger as PetTriggerRuleInput;
      const createdRule = this.#deps.triggers.upsertTrigger({
        type: "pet.trigger.upsert",
        commandId: newId("cmd"),
        petId: pet.petId,
        trigger: {
          ...rawTrigger,
          ...(typeof cmd.options?.slug === "string" ? { slug: cmd.options.slug } : {}),
        },
      });
      triggerId = createdRule.triggerId;
      applied.push(`trigger:created:${createdRule.triggerId}`);
    } else if (pack.category === "notificationPreset") {
      if (!this.#deps.triggers) {
        throw new CommandError("unavailable", "Trigger subsystem not initialized");
      }
      const rule = this.#deps.triggers.updateNotificationRule({
        type: "pet.notify.rule.update",
        commandId: newId("cmd"),
        petId: cmd.target === "host_shared" ? null : (targetPet?.petId ?? null),
        mode: (pack.payload.mode as "inherit" | "always" | "silent_inbox" | "custom") ?? "custom",
        ...(typeof pack.payload.desktopLocal === "boolean" ? { desktopLocal: pack.payload.desktopLocal } : {}),
        ...(typeof pack.payload.mobileRedactedPush === "boolean"
          ? { mobileRedactedPush: pack.payload.mobileRedactedPush }
          : {}),
      });
      applied.push(`notificationRule:${rule.ruleId}`);
    } else if (pack.category === "petSkin" || pack.category === "preview") {
      const appearance = pack.previewAppearance ?? (pack.payload.appearance as PetAppearance);
      const effectivePet = targetPet ?? this.#deps.repo.primaryPet();
      if (!effectivePet) throw new CommandError("not_found", "No Pet available for appearance apply");
      this.#deps.registry.configurePet({
        type: "pet.configure",
        commandId: newId("cmd"),
        petId: effectivePet.petId,
        patch: { appearance },
      });
      outPetId = effectivePet.petId;
      applied.push(`pet:appearance:${effectivePet.petId}`);
    } else if (pack.category === "petTemplate") {
      const rawApp = (pack.payload.appearance as Partial<PetAppearance> | undefined) ?? {};
      const speciesId = String(rawApp.speciesId ?? pack.payload.speciesId ?? "ramulus");
      const species = getPetSpecies(speciesId);
      const colorwayId = String(rawApp.colorwayId ?? pack.payload.colorwayId ?? species.defaultColorwayId);
      const accessoryId = String(rawApp.accessoryId ?? pack.payload.accessoryId ?? species.defaultAccessoryId);
      const appearance = makeAppearance(speciesId, colorwayId, accessoryId);
      const persona =
        (pack.payload.persona as PetInstanceConfig["persona"]) ?? defaultPersonaForSpecies(speciesId, "en");
      const paceOverride =
        pack.payload.paceOverride === "urgent" ||
        pack.payload.paceOverride === "normal" ||
        pack.payload.paceOverride === "all"
          ? pack.payload.paceOverride
          : null;
      const customName =
        typeof cmd.options?.name === "string" && cmd.options.name.trim()
          ? cmd.options.name.trim().slice(0, 40)
          : pack.title.slice(0, 40);

      if (targetPet && cmd.target === "pet_scoped" && cmd.options?.createNew !== true) {
        const updated = this.#deps.registry.configurePet({
          type: "pet.configure",
          commandId: newId("cmd"),
          petId: targetPet.petId,
          patch: {
            appearance,
            persona,
            paceOverride,
          },
        });
        outPetId = updated.petId;
        applied.push(`pet:configured:${updated.petId}`);
      } else {
        const created = this.#deps.registry.createPet({
          type: "pet.create",
          commandId: newId("cmd"),
          name: customName,
          appearance,
          persona,
          paceOverride,
          fromMarketPackId: pack.id,
        });
        outPetId = created.petId;
        applied.push(`pet:created:${created.petId}`);
      }

      // Bind any Library skills referenced by the template that exist on this Host.
      const skillNames = Array.isArray(pack.payload.librarySkillNames)
        ? pack.payload.librarySkillNames.filter((s): s is string => typeof s === "string")
        : [];
      if (outPetId && skillNames.length > 0) {
        const library = this.#deps.repo.library();
        for (const skillName of skillNames) {
          const entry = library.find((e) => e.resource.kind === "skill" && e.resource.name === skillName);
          if (!entry) continue;
          const currentPet = this.#deps.registry.getPet(outPetId);
          if (!currentPet) break;
          this.bindEntry(entry.id, "pet_scoped", currentPet);
          applied.push(`pet:boundSkill:${entry.id}`);
        }
      }

      // Install sanitized triggers shipped with the template onto the target Pet.
      const rawTriggers = Array.isArray(pack.payload.sanitizedTriggers)
        ? (pack.payload.sanitizedTriggers as Array<Record<string, unknown>>)
        : [];
      if (outPetId && this.#deps.triggers && rawTriggers.length > 0) {
        for (const rt of rawTriggers) {
          const slug = typeof rt.slug === "string" ? rt.slug : "";
          const title = typeof rt.title === "string" ? rt.title : slug;
          const rawSource =
            rt.source && typeof rt.source === "object" ? { ...(rt.source as Record<string, unknown>) } : null;
          if (!slug || !rawSource) continue;
          if (rawSource.type === "schedule") {
            rawSource.scheduleId = null;
          }
          const needsVaultCred =
            rawSource.type === "webhook" && rawSource.secretCredentialId === "<USER_VAULT_CREDENTIAL_REQUIRED>";
          if (rawSource.type === "webhook") {
            rawSource.relayPublicHookId = null;
          }
          try {
            const installedTrig = this.#deps.triggers.upsertTrigger({
              type: "pet.trigger.upsert",
              commandId: newId("cmd"),
              petId: outPetId,
              trigger: PetTriggerRuleInput.parse({
                slug,
                title,
                enabled: needsVaultCred ? false : rt.enabled !== false,
                source: rawSource,
                ...(Array.isArray(rt.fields) ? { fields: rt.fields } : {}),
                ...(rt.grantCap === "readonly_triage" || rt.grantCap === "standard" ? { grantCap: rt.grantCap } : {}),
              }),
            });
            applied.push(`pet:trigger:${installedTrig.triggerId}`);
          } catch {
            // Skip invalid/incomplete template triggers without aborting template install
          }
        }
      }
    }

    return {
      packId: pack.id,
      category: pack.category,
      target: cmd.target,
      installedEntryId,
      petId: outPetId,
      triggerId,
      oauthRequired,
      applied,
    };
  }

  bindLibraryEntry(entryId: string, petId: string | null, target: "host_shared" | "pet_scoped"): void {
    const pet = petId ? this.#deps.registry.getPet(petId) : null;
    this.bindEntry(entryId, target, pet);
  }

  private bindEntry(entryId: string, target: "host_shared" | "pet_scoped", pet: PetInstanceConfig | null): void {
    const defaults = this.#deps.defaults.get();
    if (target === "host_shared") {
      this.#deps.defaults.update({
        libraryBindings: upsertEnableBinding(defaults.libraryBindings, entryId),
      });
      // Re-sync active pets so host_shared library bindings appear immediately.
      for (const p of this.#deps.repo.pets()) {
        if (p.status !== "archived" && existsSync(p.workspacePath)) {
          this.#deps.workspaceSync.syncWorkspace(p, this.#deps.defaults.get());
        }
      }
      return;
    }
    if (pet) {
      this.#deps.registry.configurePet({
        type: "pet.configure",
        commandId: newId("cmd"),
        petId: pet.petId,
        patch: {
          libraryBindings: upsertEnableBinding(pet.libraryBindings, entryId),
        },
      });
    }
  }

  /** Exports a sanitized Pet Template stripping all secrets, memory entries, matters, turns, and private history. */
  exportTemplate(cmd: CommandOf<"pet.market.exportTemplate">): PetMarketPack {
    const pet = this.#deps.registry.getPet(cmd.petId);
    if (!pet) throw new CommandError("not_found", `Pet not found: ${cmd.petId}`);

    const library = this.#deps.repo.library();
    const skillNames: string[] = [];
    for (const binding of pet.libraryBindings) {
      if (binding.mode !== "enable") continue;
      const entry = library.find((e) => e.id === binding.entryId);
      if (entry && entry.resource.kind === "skill") {
        skillNames.push(entry.resource.name);
      }
    }

    // Sanitize trigger schemas: strip Vault credential IDs, relay public hook IDs, and Host workspace IDs.
    const sanitizedTriggers = this.#deps.repo.petTriggers(pet.petId).map((t) => {
      if (t.source.type === "webhook") {
        return {
          slug: t.slug,
          title: t.title,
          source: {
            type: "webhook" as const,
            authKind: t.source.authKind,
            secretCredentialId: "<USER_VAULT_CREDENTIAL_REQUIRED>",
            relayPublicHookId: null,
            offlinePolicy: t.source.offlinePolicy,
          },
          fields: [...t.fields],
          grantCap: t.grantCap,
        };
      }
      if (t.source.type === "filesystem") {
        return {
          slug: t.slug,
          title: t.title,
          source: {
            type: "filesystem" as const,
            workspaceId: null,
            basePath: ".",
            globs: [...t.source.globs],
          },
          fields: [...t.fields],
          grantCap: t.grantCap,
        };
      }
      return {
        slug: t.slug,
        title: t.title,
        source: { ...t.source },
        fields: [...t.fields],
        grantCap: t.grantCap,
      };
    });

    const sanitizedPayload = {
      appearance: { ...pet.appearance },
      paceOverride: pet.paceOverride,
      quietHoursOverride: pet.quietHoursOverride,
      persona: {
        name: pet.persona.name,
        tone: pet.persona.tone,
        greeting: pet.persona.greeting,
        rules: [...pet.persona.rules],
      },
      librarySkillNames: skillNames,
      sanitizedTriggers,
    };

    const secretCheck = scanMemorySecrets(JSON.stringify(sanitizedPayload));
    if (!secretCheck.ok) {
      throw new CommandError(
        "secret_rejected",
        `Export aborted: template contains potential secret (${secretCheck.reason})`,
      );
    }

    const pack: PetMarketPack = {
      id: newId("mkt"),
      category: "petTemplate",
      slug: `${toKebabSlug(cmd.title ?? pet.slug)}-template`,
      title: cmd.title ?? `${pet.persona.name} Template`,
      description:
        cmd.description ??
        `Sanitized template exported from ${pet.persona.name} (excludes secrets, memory, and history)`,
      author: pet.persona.name,
      version: "1.0.0",
      tags: ["exported", pet.appearance.speciesId],
      iconKind: "pet_avatar",
      iconRef: pet.appearance.speciesId,
      previewAppearance: { ...pet.appearance },
      installedTarget: "none",
      hasUpdate: false,
      payload: sanitizedPayload,
    };

    this.saveExportedTemplate(pack);
    return pack;
  }
}
