// Shared Vite plugin for @ramulus/web and @ramulus/mobile.
// Injects the canonical first-paint boot script (zero Web/Mobile drift) and build SHA/timestamp metadata.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import { BRAND_EMBLEM_VIEWBOX, BRAND_MARK_BRANCH_PATH } from "./brand-mark.ts";
import { generateWorkbenchBootScript } from "./theme-chrome.ts";

export const WORKBENCH_BOOT_MARKER = "<!-- RAMULUS_WORKBENCH_BOOT -->";

export interface RamulusWorkbenchBootPluginOptions {
  /** Override build SHA (defaults to `VITE_RAMULUS_BUILD_SHA` or `git rev-parse --short HEAD`). */
  buildSha?: string;
  /** Override build timestamp (defaults to `VITE_RAMULUS_BUILD_TIME` or ISO build timestamp). */
  buildTime?: string;
}

function resolveGitSha(): string {
  const envSha = process.env.VITE_RAMULUS_BUILD_SHA?.trim();
  if (envSha) return envSha;
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!sha) return "dev";
    // Mark dirty working trees cleanly so QA can distinguish clean tagged builds from local WIP builds.
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "dev";
  }
}

export function ramulusWorkbenchBootPlugin(options: RamulusWorkbenchBootPluginOptions = {}): Plugin {
  const buildSha = options.buildSha ?? resolveGitSha();
  const isReleaseOrCi = Boolean(process.env.CI || process.env.RAMULUS_RELEASE_BUILD === "1");
  const buildTime =
    options.buildTime ??
    process.env.VITE_RAMULUS_BUILD_TIME?.trim() ??
    (isReleaseOrCi ? new Date().toISOString() : "dev");
  const bootScript = generateWorkbenchBootScript();

  return {
    name: "ramulus-workbench-boot",
    config() {
      return {
        define: {
          "import.meta.env.VITE_RAMULUS_BUILD_SHA": JSON.stringify(buildSha),
          "import.meta.env.VITE_RAMULUS_BUILD_TIME": JSON.stringify(buildTime),
        },
      };
    },
    transformIndexHtml(html) {
      if (!html.includes(WORKBENCH_BOOT_MARKER)) return html;
      const css = readFileSync(new URL("./client-boot.css", import.meta.url), "utf8");
      const screenScript = readFileSync(new URL("./client-boot.js", import.meta.url), "utf8");
      return html
        .replace(WORKBENCH_BOOT_MARKER, () => `<style>${css}</style><script>\n${bootScript}\n</script>`)
        .replace(
          "<!-- RAMULUS_CLIENT_BOOT_SCREEN -->",
          () => `
    <div id="client-boot" aria-label="Ramulus">
      <div class="client-boot-content">
        <svg class="client-boot-mark" viewBox="${BRAND_EMBLEM_VIEWBOX}" width="48" height="48" aria-hidden="true">
          <path d="${BRAND_MARK_BRANCH_PATH}"></path>
        </svg>
        <p class="client-boot-caption" role="status"></p>
        <p class="client-boot-detail" hidden></p>
        <button class="client-boot-retry" type="button" hidden></button>
      </div>
    </div>
    <script>${screenScript}</script>`,
        );
    },
  };
}
