import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserDriverViewportSpec } from "./driver.ts";
import { FirefoxConnection, privateDirectory } from "./firefox-bidi.ts";
import { FirefoxPage } from "./firefox-page.ts";

export { BROWSER_STREAM_TYPE, encodeBrowserFrame } from "@ramulus/core";

export const FIREFOX_THEME_CONFLICT =
  "Firefox tabs in one profile share a color scheme. Use another profile for a different scheme.";
export const FIREFOX_THEME_UNAVAILABLE = "This Firefox could not apply the requested color scheme.";

interface Session {
  sessionId: string;
  profileId: string;
  viewport?: BrowserDriverViewportSpec;
  url?: string;
}

async function newTab(browser: FirefoxConnection, first: boolean, signal: AbortSignal) {
  // Reuse the initial blank tab only before any user navigation in a new process.
  if (first) {
    const { contexts } = await browser.call<{ contexts: { context: string; url: string }[] }>(
      "browsingContext.getTree",
      { maxDepth: 0 },
      signal,
    );
    const initial = contexts[0];
    if (contexts.length === 1 && initial?.url === "about:blank") return initial.context;
  }
  const { context } = await browser.call<{ context: string }>("browsingContext.create", { type: "tab" }, signal);
  return context;
}

export async function probeFirefox(executable: string, signal: AbortSignal) {
  const profile = mkdtempSync(join(tmpdir(), "ramulus-firefox-check-"));
  let browser: FirefoxConnection | undefined;
  try {
    browser = await FirefoxConnection.launch(executable, profile, signal);
    const context = await newTab(browser, true, signal);
    const page = new FirefoxPage(browser, context);
    await page.resize({ width: 480, height: 320 }, signal);
    await browser.call(
      "browsingContext.navigate",
      {
        context,
        wait: "complete",
        url: "data:text/html,<title>ramulus-browser-check</title><button>OK</button>",
      },
      signal,
    );
    const snapshot = await page.snapshot({ screenshot: "jpeg" }, signal);
    if (
      snapshot.title !== "ramulus-browser-check" ||
      !snapshot.nodes.length ||
      !snapshot.screenshotBase64?.startsWith("/9j/") ||
      snapshot.viewport.width !== 480
    ) {
      throw new Error("Firefox did not render the test page");
    }
  } finally {
    await browser?.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

// Serialize profile and tab lifetime changes. Input and frame reads use the existing page directly.
export class FirefoxSessions {
  private readonly profiles = new Map<string, FirefoxConnection>();
  private readonly pages = new Map<string, FirefoxPage>();
  private readonly executable: string;
  private readonly root: string;
  private queue = Promise.resolve();
  private closed = false;
  failed = false;

  constructor(executable: string, root: string) {
    this.executable = executable;
    this.root = root;
  }

  private exclusive<T>(fn: () => Promise<T>) {
    const job = this.queue.then(fn);
    this.queue = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  get(sessionId: string) {
    const page = this.pages.get(sessionId);
    if (!page?.browser.connected) throw new Error("Browser session is not attached");
    return page;
  }

  resize(sessionId: string, spec: BrowserDriverViewportSpec, signal: AbortSignal) {
    return this.exclusive(() => this.applyViewport(this.get(sessionId), spec, signal));
  }

  private async applyViewport(page: FirefoxPage, spec: BrowserDriverViewportSpec, signal: AbortSignal) {
    signal.throwIfAborted();
    const browser = page.browser;
    const previous = browser.appearance;
    if (!spec.appearance || spec.appearance === previous) return page.resize(spec, signal);
    // Firefox ESR applies a theme to the entire profile, even with separate windows.
    if ([...this.pages.values()].some((p) => p !== page && p.browser === browser)) {
      throw new Error(FIREFOX_THEME_CONFLICT);
    }
    try {
      await browser.setAppearance(spec.appearance, page.context);
      await page.resize(spec, signal);
    } catch (error) {
      await browser.setAppearance(previous, page.context).catch(() => {
        // An intentional close suppresses the disconnect callback. Retire the unusable tab first.
        this.forget(browser);
        return browser.close();
      });
      signal.throwIfAborted();
      throw new Error(FIREFOX_THEME_UNAVAILABLE, { cause: error });
    }
  }

  private forget(browser: FirefoxConnection) {
    for (const [key, value] of this.profiles) if (value === browser) this.profiles.delete(key);
    for (const [id, page] of this.pages) if (page.browser === browser) this.pages.delete(id);
  }

  private async launch(profileId: string, signal: AbortSignal) {
    privateDirectory(this.root);
    const profile = privateDirectory(join(this.root, profileId));
    const browser = await FirefoxConnection.launch(this.executable, join(profile, "firefox"), signal).catch((error) => {
      if (!signal.aborted) this.failed = true;
      throw error;
    });
    this.failed = false;
    this.profiles.set(profileId, browser);
    browser.onDisconnect = () => {
      this.failed = true;
      this.forget(browser);
    };
    browser.onEvent = (method, params) => {
      const context = (params.source as { context?: string } | undefined)?.context ?? params.context;
      for (const [id, page] of this.pages) {
        if (page.browser !== browser || context !== page.context) continue;
        if (method === "browsingContext.contextDestroyed") void this.close(id);
        else page.record(method, params);
      }
    };
    return browser;
  }

  async ensure({ sessionId, profileId, url, viewport }: Session, signal: AbortSignal) {
    if (!sessionId || typeof profileId !== "string" || !/^[a-z0-9_-]{1,32}$/.test(profileId))
      throw new Error("Invalid Firefox session");
    return this.exclusive(async () => {
      if (this.closed) throw new Error("Firefox bridge stopped");
      signal.throwIfAborted();
      const current = this.pages.get(sessionId);
      if (current) {
        if (this.profiles.get(profileId) !== current.browser) throw new Error("Browser profile changed");
        return current.info(signal);
      }
      const existing = this.profiles.get(profileId);
      const browser = existing ?? (await this.launch(profileId, signal));
      let stage = "opening a tab";
      try {
        const context = await newTab(browser, !existing, signal);
        const page = new FirefoxPage(browser, context);
        this.pages.set(sessionId, page);
        stage = "applying the viewport";
        await this.applyViewport(page, { appearance: "system", ...viewport }, signal);
        stage = "loading the page";
        return await (url ? page.navigate(url, signal) : page.info(signal));
      } catch (error) {
        await this.detach(sessionId, browser);
        if (
          !signal.aborted &&
          error instanceof Error &&
          error.message !== FIREFOX_THEME_CONFLICT &&
          error.message !== FIREFOX_THEME_UNAVAILABLE
        ) {
          throw new Error(`Firefox failed while ${stage}`, { cause: error });
        }
        throw error;
      }
    });
  }

  private async detach(id: string, browser: FirefoxConnection) {
    const page = this.pages.get(id);
    this.pages.delete(id);
    if ([...this.pages.values()].some((p) => p.browser === browser)) {
      if (page)
        await browser
          .call("browsingContext.close", { context: page.context }, AbortSignal.timeout(2000))
          .catch(() => {});
      return;
    }
    this.forget(browser);
    await browser.close();
  }

  close(id: string) {
    return this.exclusive(async () => {
      const page = this.pages.get(id);
      if (page) await this.detach(id, page.browser);
    });
  }

  reconcile(active: string[]) {
    return this.exclusive(async () => {
      const keep = new Set(active);
      for (const [id, page] of this.pages) if (!keep.has(id)) await this.detach(id, page.browser);
    });
  }

  shutdown() {
    this.closed = true;
    return this.reconcile([]);
  }
}
