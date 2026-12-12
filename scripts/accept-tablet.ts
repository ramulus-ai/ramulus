#!/usr/bin/env node
/**
 * Reusable live Tablet (Landscape H5/PWA + Portrait) geometry & visual acceptance runner.
 *
 * Drives an isolated `accept:env` Web/H5 URL via outer `"$RAMULUS_CLI_BIN" browser`,
 * captures the canonical landscape & portrait tablet screenshots (`860×640`, `1024×640`,
 * `1180×820`, `820×1180`), and hard-asserts zero menu overflow, zero topbar collision,
 * zero English footer clipping, in-place Language/Display drill-ins, seamless Navigation
 * rail re-anchoring, toggle-on-reclick dismissal, `medium-sheet` topbar `inert`, and zero
 * console errors.
 *
 * Usage:
 *   pnpm accept:tablet --url http://127.0.0.1:<port>/ --out /abs/path/to/shots [--json]
 *   pnpm accept:tablet --env <accept-env-name> [--out /abs/path/to/shots] [--json]
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

interface CliOptions {
  url: string | null;
  envName: string | null;
  outDir: string | null;
  session: string;
  backend: "desktop_bridge" | "auto";
  keepSession: boolean;
  json: boolean;
}

interface CheckResult {
  name: string;
  viewport: string;
  ok: boolean;
  detail: Record<string, unknown>;
  screenshot?: string;
  error?: string;
}

function usage(): string {
  return [
    "pnpm accept:tablet — Automated Landscape & Portrait Tablet H5/PWA verification matrix",
    "",
    "Usage:",
    "  pnpm accept:tablet --url <webUrl> --out <absOutDir> [options]",
    "  pnpm accept:tablet --env <acceptEnvName> [--out <absOutDir>] [options]",
    "",
    "Options:",
    "  --url <url>          Target Web/H5 base URL (from `pnpm accept:env up --json`)",
    "  --env <name>         Resolve webUrl & default artifacts dir from `pnpm accept:env status --name <name>`",
    "  --out <dir>          Absolute output directory outside the Git repo for captured PNGs",
    "  --session <slug>     Outer ramulus browser session name (default: accept-tablet-matrix)",
    "  --backend <mode>     auto (default) | desktop_bridge",
    "  --keep-session       Keep the browser session open after completion",
    "  --json               Print structured JSON report",
    "  -h, --help           Show this help",
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    url: null,
    envName: null,
    outDir: null,
    session: "accept-tablet-matrix",
    backend: "auto",
    keepSession: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--url") {
      opts.url = argv[++i] ?? null;
    } else if (arg === "--env") {
      opts.envName = argv[++i] ?? null;
    } else if (arg === "--out") {
      opts.outDir = argv[++i] ?? null;
    } else if (arg === "--session") {
      opts.session = argv[++i] ?? opts.session;
    } else if (arg === "--backend") {
      const next = argv[++i];
      if (next !== "desktop_bridge" && next !== "auto") {
        throw new Error(`Invalid --backend value "${next ?? ""}". Expected "desktop_bridge" or "auto".`);
      }
      opts.backend = next;
    } else if (arg === "--keep-session") {
      opts.keepSession = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function getBrowserCli(): string {
  const bin = process.env.RAMULUS_CLI_BIN?.trim();
  if (!bin) {
    throw new Error(
      "RAMULUS_CLI_BIN is not set. Run inside a Ramulus session with outer `ramulus browser`, or set RAMULUS_CLI_BIN.",
    );
  }
  return bin;
}

function runJson(bin: string, args: string[], timeoutMs = 45_000): Record<string, unknown> {
  const out = execFileSync(bin, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out) as Record<string, unknown>;
}

function resolveEnvTarget(envName: string): { webUrl: string; artifactsDir: string } {
  const raw = execFileSync(process.execPath, ["scripts/accept-env.ts", "status", "--name", envName, "--json"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const parsed = JSON.parse(raw) as {
    ok?: boolean;
    error?: string;
    webUrl?: string;
    artifactsDir?: string;
    environments?: { webUrl?: string; artifactsDir?: string };
  };
  const target = parsed.environments ?? parsed;
  if (!parsed.ok || !target.webUrl || !target.artifactsDir) {
    throw new Error(parsed.error || `Acceptance environment "${envName}" has no active webUrl.`);
  }
  return { webUrl: target.webUrl, artifactsDir: target.artifactsDir };
}

function buildUrl(base: string, params: Record<string, string>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const cliBin = getBrowserCli();

  let baseUrl = opts.url;
  let outDir = opts.outDir;

  if (opts.envName) {
    const resolved = resolveEnvTarget(opts.envName);
    baseUrl ??= resolved.webUrl;
    outDir ??= join(resolved.artifactsDir, "tablet-shots");
  }
  if (!baseUrl) {
    throw new Error("Pass --url <webUrl> or --env <acceptEnvName>. Run with --help for usage.");
  }
  if (!outDir) {
    throw new Error("Pass --out <absOutDir> (outside the Git repository) when using --url.");
  }
  const absOut = isAbsolute(outDir) ? outDir : resolve(outDir);
  const repoRoot = resolve(import.meta.dirname, "..");
  if (absOut === repoRoot || absOut.startsWith(`${repoRoot}/`)) {
    throw new Error(`--out directory must stay outside the Git repository (got ${absOut}).`);
  }
  mkdirSync(absOut, { recursive: true });

  const session = opts.session;
  const br = (...args: string[]) => runJson(cliBin, ["browser", ...args, "--json"]);
  const evalVal = <T>(expr: string): T => {
    const res = br("eval", session, expr);
    const data = res.data as { ok?: boolean; value?: T } | undefined;
    return data?.value as T;
  };
  const shot = (filename: string): string => {
    const dest = join(absOut, filename);
    br("screenshot", session, "--format", "png", "--settle", "--output", dest);
    return dest;
  };

  const checks: CheckResult[] = [];
  const screenshots: string[] = [];
  let opened = false;

  const record = (
    name: string,
    viewport: string,
    fn: () => { detail: Record<string, unknown>; screenshot?: string },
  ) => {
    try {
      const { detail, screenshot } = fn();
      if (screenshot) screenshots.push(screenshot);
      checks.push({ name, viewport, ok: true, detail, ...(screenshot ? { screenshot } : {}) });
    } catch (err) {
      checks.push({
        name,
        viewport,
        ok: false,
        detail: {},
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const assertCond = (cond: boolean, message: string) => {
    if (!cond) throw new Error(message);
  };

  try {
    const initialUrl = buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "light" });
    br(
      "open",
      initialUrl,
      "--name",
      session,
      "--reuse",
      "--backend",
      opts.backend,
      "--viewport",
      "custom",
      "--width",
      "860",
      "--height",
      "640",
      "--lifecycle",
      "task",
    );
    opened = true;

    // 1. 860×640 Landscape Tablet H5 (Light, zh-CN, coarse, rail=off)
    br("viewport", session, "--preset", "custom", "--width", "860", "--height", "640", "--settle");
    br(
      "wait",
      session,
      "--until",
      "selector",
      "--selector",
      ".sb-dock .avatar.is-dock, .rail .avatar",
      "--timeout",
      "15000",
    );

    // Ensure clean starting state: rail=off & coarse pointer
    evalVal(`(() => {
      document.documentElement.dataset.pointer = "coarse";
      document.documentElement.dataset.hover = "none";
      const railAv = document.querySelector(".rail .avatar");
      if (railAv) railAv.click();
      return Boolean(railAv);
    })()`);
    evalVal(`(() => {
      const sw = document.querySelector('.pop.avatar-menu [role="switch"][aria-checked="true"]');
      if (sw) sw.click();
      return Boolean(sw);
    })()`);
    br("wait", session, "--until", "selector", "--selector", ".sb-dock .avatar.is-dock", "--timeout", "5000");
    evalVal(`(() => {
      if (document.querySelector(".pop.avatar-menu")) document.querySelector(".sb-dock .avatar.is-dock")?.click();
      return true;
    })()`);

    record("landscape-h5-root-compact-coarse", "860×640", () => {
      br("click", session, ".sb-dock .avatar.is-dock");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu", "--timeout", "5000");
      const m = evalVal<{
        tier: string;
        vhBand: string;
        top: number;
        bottom: number;
        height: number;
        overflow: number;
        clippedFoot: string[];
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        const clippedFoot = [...document.querySelectorAll(".avatar-foot-btn .ell")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent ?? "");
        return {
          tier: document.documentElement.dataset.tier ?? "",
          vhBand: document.documentElement.dataset.vhBand ?? "",
          top: Math.round(r?.top ?? 0),
          bottom: Math.round(r?.bottom ?? 0),
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
          clippedFoot,
        };
      })()`);
      const file = shot("tablet-01-h5-860x640-root-coarse.png");
      assertCond(m.tier === "medium-dock", `Expected tier=medium-dock, got ${m.tier}`);
      assertCond(m.vhBand === "tight", `Expected vhBand=tight, got ${m.vhBand}`);
      assertCond(m.overflow <= 1, `AvatarMenu overflowed vertically by ${m.overflow}px on 860×640`);
      assertCond(m.top >= 40, `AvatarMenu collided with topbar (top=${m.top}px < 40px) on 860×640`);
      assertCond(m.clippedFoot.length === 0, `Clipped footer labels: ${m.clippedFoot.join(", ")}`);
      return { detail: m, screenshot: file };
    });

    record("landscape-h5-display-subview-inplace", "860×640", () => {
      br("click", session, ".pop.avatar-menu .avatar-drill:not(.avatar-lang-btn)");
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ".pop.avatar-menu .avatar-display-sub",
        "--timeout",
        "5000",
      );
      const m = evalVal<{ popCount: number; height: number; overflow: number; top: number }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          popCount: document.querySelectorAll(".pop").length,
          height: Math.round(r?.height ?? 0),
          top: Math.round(r?.top ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
        };
      })()`);
      const file = shot("tablet-02-h5-860x640-display-coarse.png");
      assertCond(m.popCount === 1, `Expected 1 popover for Display subview, got ${m.popCount}`);
      assertCond(m.overflow <= 1, `Display subview overflowed by ${m.overflow}px on 860×640`);
      return { detail: m, screenshot: file };
    });

    record("landscape-h5-language-subview-inplace", "860×640", () => {
      br("click", session, ".pop.avatar-menu .m-subhead-back");
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ".pop.avatar-menu .avatar-lang-btn",
        "--timeout",
        "5000",
      );
      br("click", session, ".pop.avatar-menu .avatar-lang-btn");
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ".pop.avatar-menu .avatar-lang-sub",
        "--timeout",
        "5000",
      );
      const m = evalVal<{ popCount: number; localeRows: number }>(`(() => ({
        popCount: document.querySelectorAll(".pop").length,
        localeRows: document.querySelectorAll('.pop.avatar-menu [role="menuitemradio"]').length,
      }))()`);
      const file = shot("tablet-03-h5-860x640-lang-coarse.png");
      assertCond(m.popCount === 1, `Language picker spawned stacked popover (popCount=${m.popCount})`);
      assertCond(m.localeRows >= 11, `Expected >=11 locale choices, got ${m.localeRows}`);
      return { detail: m, screenshot: file };
    });

    record("landscape-h5-rail-toggle-reanchor-and-close", "860×640", () => {
      br("click", session, ".pop.avatar-menu .m-subhead-back");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu [role='switch']", "--timeout", "5000");
      br("click", session, ".pop.avatar-menu [role='switch']");
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ".rail .avatar[aria-expanded='true']",
        "--timeout",
        "5000",
      );
      try {
        br("wait", session, "--until", "quiet", "--timeout", "2000");
      } catch {
        // quiet wait is best-effort
      }
      const m = evalVal<{ stillOpen: boolean; rail: string; side: string; left: number; top: number }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          stillOpen: Boolean(p),
          rail: document.querySelector(".app")?.dataset.rail ?? "",
          side: p?.dataset.side ?? "",
          left: Math.round(r?.left ?? 0),
          top: Math.round(r?.top ?? 0),
        };
      })()`);
      const file = shot("tablet-04-h5-860x640-rail-reanchor.png");
      assertCond(m.stillOpen, "AvatarMenu closed unexpectedly when toggling Navigation rail");
      assertCond(m.rail === "on", `Expected rail=on, got ${m.rail}`);
      assertCond(m.left >= 48, `Re-anchored menu overlapped the 54px rail (left=${m.left}px < 48px)`);

      // Toggle closed cleanly by clicking migrated rail avatar, then restore rail=off
      br("click", session, ".rail .avatar");
      const closedOnToggle = evalVal<boolean>(`(() => !document.querySelector(".pop.avatar-menu"))()`);
      assertCond(closedOnToggle, "Re-clicking migrated rail avatar failed to toggle AvatarMenu closed");

      // Restore rail=off so subsequent shots start from dock
      br("click", session, ".rail .avatar");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu [role='switch']", "--timeout", "5000");
      br("click", session, ".pop.avatar-menu [role='switch']");
      br("wait", session, "--until", "selector", "--selector", ".sb-dock .avatar.is-dock", "--timeout", "5000");
      return { detail: { ...m, closedOnToggle }, screenshot: file };
    });

    // 2. 1024×640 Android Landscape Tablet H5 (Dark + Ramulus palette, coarse)
    record("landscape-h5-1024x640-dark-ramulus", "1024×640", () => {
      br("viewport", session, "--preset", "custom", "--width", "1024", "--height", "640", "--settle");
      br("navigate", session, buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "dark" }));
      br("wait", session, "--until", "selector", "--selector", ".sb-dock .avatar.is-dock", "--timeout", "15000");
      evalVal(`(() => {
        document.documentElement.dataset.pointer = "coarse";
        document.documentElement.dataset.hover = "none";
        return true;
      })()`);
      br("click", session, ".sb-dock .avatar.is-dock");
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ".pop.avatar-menu .dots button[data-tv='ramulus']",
        "--timeout",
        "5000",
      );
      br("click", session, ".pop.avatar-menu .dots button[data-tv='ramulus']");
      try {
        br("wait", session, "--until", "quiet", "--timeout", "2000");
      } catch {
        // best-effort settle
      }
      const m = evalVal<{ theme: string; appearance: string; top: number; height: number; overflow: number }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        return {
          theme: document.documentElement.dataset.theme ?? "",
          appearance: document.documentElement.dataset.appearance ?? "",
          top: Math.round(r?.top ?? 0),
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
        };
      })()`);
      const file = shot("tablet-05-h5-1024x640-dark-ramulus.png");
      assertCond(m.theme === "ramulus", `Expected theme=ramulus, got ${m.theme}`);
      assertCond(m.appearance === "dark", `Expected appearance=dark, got ${m.appearance}`);
      assertCond(m.overflow <= 1, `1024×640 Dark AvatarMenu overflowed by ${m.overflow}px`);
      assertCond(m.top >= 40, `1024×640 Dark AvatarMenu collided with topbar (top=${m.top}px)`);
      return { detail: m, screenshot: file };
    });

    // 3. 1180×820 iPad Air Landscape Tablet PWA (Light, English, wide, coarse)
    record("landscape-pwa-1180x820-en-wide", "1180×820", () => {
      br("viewport", session, "--preset", "custom", "--width", "1180", "--height", "820", "--settle");
      br("navigate", session, buildUrl(baseUrl, { skipOnboarding: "1", locale: "en", appearance: "light" }));
      br(
        "wait",
        session,
        "--until",
        "selector",
        "--selector",
        ':root[data-tier="wide"] .sb-dock .avatar.is-dock',
        "--timeout",
        "15000",
      );
      evalVal(`(() => {
        document.documentElement.dataset.pointer = "coarse";
        document.documentElement.dataset.hover = "none";
        return true;
      })()`);
      br("click", session, ".sb-dock .avatar.is-dock");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu", "--timeout", "5000");
      const m = evalVal<{
        lang: string;
        tier: string;
        height: number;
        overflow: number;
        clippedFoot: string[];
      }>(`(() => {
        const p = document.querySelector(".pop.avatar-menu");
        const r = p?.getBoundingClientRect();
        const clippedFoot = [...document.querySelectorAll(".avatar-foot-btn .ell")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent ?? "");
        return {
          lang: document.documentElement.lang,
          tier: document.documentElement.dataset.tier ?? "",
          height: Math.round(r?.height ?? 0),
          overflow: (p?.scrollHeight ?? 0) - (p?.clientHeight ?? 0),
          clippedFoot,
        };
      })()`);
      const file = shot("tablet-06-pwa-1180x820-en-wide.png");
      assertCond(m.tier === "wide", `Expected tier=wide on 1180×820, got ${m.tier}`);
      assertCond(m.lang === "en", `Expected lang=en, got ${m.lang}`);
      assertCond(m.overflow <= 1, `1180×820 English AvatarMenu overflowed by ${m.overflow}px`);
      assertCond(m.clippedFoot.length === 0, `English footer labels truncated: ${m.clippedFoot.join(", ")}`);
      return { detail: m, screenshot: file };
    });

    // 4. 820×1180 Portrait Tablet (medium-sheet, topbar avatar + left sheet inert)
    record("portrait-tablet-820x1180-topbar-and-inert", "820×1180", () => {
      br("viewport", session, "--preset", "custom", "--width", "820", "--height", "1180", "--settle");
      br("navigate", session, buildUrl(baseUrl, { skipOnboarding: "1", locale: "zh-CN", appearance: "light" }));
      br("wait", session, "--until", "selector", "--selector", "header.topbar .avatar.is-topbar", "--timeout", "15000");
      br("click", session, "header.topbar .avatar.is-topbar");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu", "--timeout", "5000");
      const file = shot("tablet-07-portrait-820x1180-topbar-avatar.png");
      br("click", session, "header.topbar .avatar.is-topbar");
      const closedOnToggle = evalVal<boolean>(`(() => !document.querySelector(".pop.avatar-menu"))()`);
      br("click", session, "header.topbar [data-act='toggle-left']");
      const m = evalVal<{ tier: string; sheet: string; topAvatarInert: boolean; brandInert: boolean }>(`(() => ({
        tier: document.documentElement.dataset.tier ?? "",
        sheet: document.querySelector(".app")?.dataset.sheet ?? "",
        topAvatarInert: Boolean(document.querySelector("header.topbar .avatar.is-topbar")?.hasAttribute("inert")),
        brandInert: Boolean(document.querySelector('header.topbar [data-act="dest-switcher"]')?.hasAttribute("inert")),
      }))()`);
      assertCond(m.tier === "medium-sheet", `Expected medium-sheet on 820×1180, got ${m.tier}`);
      assertCond(closedOnToggle, "Topbar avatar re-click failed to close AvatarMenu");
      assertCond(m.sheet === "on", `Expected sheet=on, got ${m.sheet}`);
      assertCond(m.topAvatarInert && m.brandInert, "Dimmed topbar controls were not inert while left sheet was open");
      return { detail: { ...m, closedOnToggle }, screenshot: file };
    });

    // 4b. 820×1180 Portrait Tablet Right Inspector Sheet tab bar non-collision
    record("portrait-tablet-820x1180-right-sheet-tabs", "820×1180", () => {
      br("click", session, ".drawer-scrim");
      br("click", session, "header.topbar [data-act='toggle-right']");
      br("wait", session, "--until", "selector", "--selector", ".rb .rb-tabs .rtab-track", "--timeout", "5000");
      const m = evalVal<{ trackRight: number; closeLeft: number; overlapPx: number; tagName: string }>(`(() => {
        const track = document.querySelector(".rb .rb-tabs .rtab-track");
        const close = document.querySelector(".rb .rb-tabs .rclose");
        const tr = track?.getBoundingClientRect();
        const cr = close?.getBoundingClientRect();
        return {
          trackRight: Math.round(tr?.right ?? 0),
          closeLeft: Math.round(cr?.left ?? 0),
          overlapPx: Math.round((tr?.right ?? 0) - (cr?.left ?? 0)),
          tagName: track?.tagName ?? "",
        };
      })()`);
      const file = shot("tablet-08-portrait-820x1180-right-sheet.png");
      br("click", session, ".drawer-scrim");
      assertCond(m.tagName !== "FIELDSET", `Expected non-fieldset .rtab-track, got ${m.tagName}`);
      assertCond(
        m.overlapPx <= 1,
        `Right sheet .rtab-track overlapped .rclose by ${m.overlapPx}px (trackRight=${m.trackRight}, closeLeft=${m.closeLeft})`,
      );
      return { detail: m, screenshot: file };
    });

    // 4c. 860×640 Landscape Tablet H5 Settings breadcrumb & sidebar fit
    record("landscape-h5-860x640-settings-fit", "860×640", () => {
      br("viewport", session, "--preset", "custom", "--width", "860", "--height", "640", "--settle");
      br("wait", session, "--until", "selector", "--selector", ".sb-dock .avatar.is-dock", "--timeout", "10000");
      br("click", session, ".sb-dock .avatar.is-dock");
      br("wait", session, "--until", "selector", "--selector", ".pop.avatar-menu", "--timeout", "5000");
      evalVal(`(() => {
        const item = [...document.querySelectorAll(".pop.avatar-menu .mi")].find((el) => /设置|Settings/.test(el.textContent ?? ""));
        item?.click();
        return Boolean(item);
      })()`);
      br("wait", session, "--until", "selector", "--selector", ".set-veil .set-hd .crumb", "--timeout", "8000");
      const m = evalVal<{ navW: number; crumbW: number; headerW: number; destActCount: number }>(`(() => {
        const nav = document.querySelector(".set-veil .set-nav");
        const crumb = document.querySelector(".set-veil .set-hd .crumb");
        const hd = document.querySelector(".set-veil .set-hd");
        return {
          navW: Math.round(nav?.getBoundingClientRect().width ?? 0),
          crumbW: Math.round(crumb?.getBoundingClientRect().width ?? 0),
          headerW: Math.round(hd?.getBoundingClientRect().width ?? 0),
          destActCount: document.querySelectorAll(".hd-left .hd-end [data-dest-act]").length,
        };
      })()`);
      const file = shot("tablet-09-h5-860x640-settings.png");
      br("click", session, '.set-hd [data-act="set-close"]');
      assertCond(m.navW <= 232, `Expected compact medium-dock Settings nav <=232px, got ${m.navW}px`);
      assertCond(
        m.crumbW >= Math.floor(m.headerW * 0.6),
        `Settings breadcrumb squeezed (crumbW=${m.crumbW}px vs headerW=${m.headerW}px)`,
      );
      assertCond(m.destActCount === 0, `Destination HeaderAction leaked into Settings header (${m.destActCount})`);
      return { detail: m, screenshot: file };
    });

    // 5. Console errors check
    record("console-zero-errors", "all", () => {
      const res = br("console", session, "--level", "error");
      const errors = Array.isArray(res.data) ? res.data : [];
      assertCond(errors.length === 0, `Detected ${errors.length} console error(s)`);
      return { detail: { consoleErrorCount: errors.length } };
    });
  } finally {
    if (opened && !opts.keepSession) {
      try {
        br("close", session);
      } catch {
        // best-effort cleanup
      }
    }
  }

  const failed = checks.filter((c) => !c.ok);
  const summary = {
    ok: failed.length === 0,
    url: baseUrl,
    outDir: absOut,
    session,
    passedCount: checks.length - failed.length,
    failedCount: failed.length,
    screenshots,
    checks,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const c of checks) {
      console.log(`${c.ok ? "PASS" : "FAIL"} [${c.viewport}] ${c.name}${c.error ? ` — ${c.error}` : ""}`);
    }
    console.log(`\nTablet acceptance: ${summary.passedCount}/${checks.length} passed · shots: ${absOut}`);
  }
  if (!summary.ok) process.exit(1);
}

main();
