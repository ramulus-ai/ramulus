// Host access: a local bearer token for Desktop/CLI, and paired browser sessions for Web/H5.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  BrowserSessionSummary,
  HostIdentity,
  PairCode,
  StepUpPendingChallenge,
  StepUpStartResult,
} from "@ramulus/core";
import type { Db } from "./storage/db.ts";

export const LEGACY_SESSION_COOKIE = "ramulus_session";
const COOKIE_UPGRADE_KEY = "browser_session_cookie_upgrade";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 365;
const STEP_UP_CHALLENGE_TTL_MS = 5 * 60_000;
export const STEP_UP_ELEVATION_TTL_MS = 12 * 60 * 60_000;
const STEP_UP_MAX_ATTEMPTS = 5;
const STEP_UP_RATE_WINDOW_MS = 60_000;
const STEP_UP_RATE_LIMIT = 5;
const MAX_STEP_UP_CHALLENGES = 128;
const PAIR_CODE_TTL_MS = 10 * 60_000;
const MAX_PAIR_CODES = 128;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readToken(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Host token must be a regular file");
    fchmodSync(fd, 0o600);
    const token = readFileSync(fd, "utf8").trim();
    if (!token) throw new Error("Host token is empty");
    return token;
  } finally {
    closeSync(fd);
  }
}

/** Reads the Host token, creating it (owner-only) on first start. */
export function loadToken(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "token");
  try {
    return readToken(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // The Host entry point holds the data-directory lease during initialization.
  const stage = mkdtempSync(join(dataDir, ".token-"));
  try {
    const stagedToken = join(stage, "token");
    writeFileSync(stagedToken, randomBytes(32).toString("base64url"), { mode: 0o600 });
    renameSync(stagedToken, file);
    return readToken(file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

interface StepUpChallenge {
  challengeId: string;
  code: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

export interface StepUpVerifyResult {
  ok: boolean;
  expiresAt: number | null;
  reason?: "invalid_session" | "not_found" | "expired" | "invalid_code" | "too_many_attempts";
}

export class Auth {
  private readonly token: string;
  private readonly db: Db;
  private readonly codes = new Map<string, number>();
  private readonly stepUpChallenges = new Map<string, StepUpChallenge>();
  private readonly stepUpStarts = new Map<string, number[]>();
  private readonly stepUpElevations = new Map<string, number>();

  readonly sessionCookieName: string;
  private readonly pendingCookieUpgrade = new Set<string>();

  constructor(token: string, db: Db, identity: Pick<HostIdentity, "hostId" | "dataEpoch">) {
    this.token = token;
    this.db = db;
    // Host-only cookies are shared by every port. Keep the name stable across
    // process restarts, port changes and reverse proxies, but isolate data epochs.
    const suffix = hash(JSON.stringify([identity.hostId, identity.dataEpoch])).slice(0, 32);
    this.sessionCookieName = `${LEGACY_SESSION_COOKIE}_${suffix}`;

    // Record only sessions present on the first upgraded start. The empty record
    // must survive restarts so a newly paired session can never use the old name.
    const stored = db
      .stmt<[string], { value: string }>("SELECT value FROM host_kv WHERE key = ?")
      .get(COOKIE_UPGRADE_KEY);
    if (!stored) {
      const old = db
        .stmt<[number], { id_hash: string }>("SELECT id_hash FROM browser_sessions WHERE created_at > ?")
        .all(Date.now() - SESSION_MAX_AGE * 1000);
      for (const row of old) this.pendingCookieUpgrade.add(row.id_hash);
      this.persistCookieUpgrade();
    } else {
      try {
        const record = JSON.parse(stored.value) as { name: string; pending: unknown };
        if (record.name === this.sessionCookieName && Array.isArray(record.pending)) {
          for (const id of record.pending) if (typeof id === "string") this.pendingCookieUpgrade.add(id);
        }
      } catch {
        // A corrupt migration record grants no legacy access.
      }
    }
  }

  private persistCookieUpgrade() {
    const value = JSON.stringify({ name: this.sessionCookieName, pending: Array.from(this.pendingCookieUpgrade) });
    this.db
      .stmt<[string, string, number]>("INSERT OR REPLACE INTO host_kv (key, value, updated_at) VALUES (?, ?, ?)")
      .run(COOKIE_UPGRADE_KEY, value, Date.now());
  }

  /** Keep concurrent bootstrap requests and lost responses recoverable until the browser returns the scoped name. */
  confirmCookieUpgrade(idHash: string) {
    if (this.pendingCookieUpgrade.delete(idHash)) this.persistCookieUpgrade();
  }

  legacyCookieMaxAge(id: string | undefined, now = Date.now()): number {
    if (!this.pendingCookieUpgrade.size || !id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return 0;
    const idHash = hash(id);
    if (!this.pendingCookieUpgrade.has(idHash) || !this.checkSessionHash(idHash, now)) return 0;
    const session = this.sessionCache.get(idHash);
    return session ? Math.max(0, Math.floor((session.createdAt + SESSION_MAX_AGE * 1000 - now) / 1000)) : 0;
  }

  checkBearer(header: string | undefined): boolean {
    const m = header?.match(/^Bearer\s+(.+)$/i);
    return !!m?.[1] && safeEqual(m[1], this.token);
  }

  /** A Host operator must deliberately send the token using the management scheme. */
  checkOperator(header: string | undefined): boolean {
    const match = /^Ramulus-Host ([^\s]+)$/.exec(header ?? "");
    return match?.[1] !== undefined && safeEqual(match[1], this.token);
  }

  private readonly sessionCache = new Map<string, { createdAt: number; lastSeenAt: number }>();
  private readonly dirtySessionTouches = new Map<string, number>();
  private touchFlushTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #browserWatches = new Map<string, { listeners: Set<() => void>; timer?: ReturnType<typeof setTimeout> }>();

  /** One absolute expiry per observed session. Listening never extends its lifetime. */
  watchBrowserSession(idHash: string, stop: () => void) {
    const session = this.checkSessionHash(idHash) && this.sessionCache.get(idHash);
    if (!session) {
      stop();
      return () => {};
    }
    let group = this.#browserWatches.get(idHash);
    if (!group) {
      group = { listeners: new Set() };
      this.#browserWatches.set(idHash, group);
      const deadline = session.createdAt + SESSION_MAX_AGE * 1000;
      const schedule = () => {
        const current = this.#browserWatches.get(idHash);
        if (!current || current !== group) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return this.#endWatches(idHash);
        current.timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
        current.timer.unref();
      };
      group.listeners.add(stop);
      schedule();
    } else group.listeners.add(stop);
    return () => {
      if (this.#browserWatches.get(idHash) !== group) return;
      group.listeners.delete(stop);
      if (group.listeners.size) return;
      clearTimeout(group.timer);
      this.#browserWatches.delete(idHash);
    };
  }

  #endWatches(idHash: string) {
    const group = this.#browserWatches.get(idHash);
    if (!group) return;
    this.#browserWatches.delete(idHash);
    clearTimeout(group.timer);
    for (const stop of group.listeners) {
      try {
        stop();
      } catch {
        // A failed subscriber cannot keep other consumers authorized.
      }
    }
    group.listeners.clear();
  }

  close() {
    this.flushSessionTouches();
    for (const idHash of this.#browserWatches.keys()) this.#endWatches(idHash);
  }

  private flushSessionTouches(): void {
    if (this.touchFlushTimer) {
      clearTimeout(this.touchFlushTimer);
      this.touchFlushTimer = null;
    }
    if (this.dirtySessionTouches.size === 0) return;
    const batch = [...this.dirtySessionTouches.entries()];
    this.dirtySessionTouches.clear();
    try {
      const stmt = this.db.stmt<[number, string]>("UPDATE browser_sessions SET last_seen_at = ? WHERE id_hash = ?");
      this.db.transaction(() => {
        for (const [idHash, ts] of batch) {
          stmt.run(ts, idHash);
        }
      })();
    } catch {
      // best-effort touch
    }
  }

  private scheduleSessionTouch(idHash: string, now: number): void {
    this.dirtySessionTouches.set(idHash, now);
    if (!this.touchFlushTimer) {
      this.touchFlushTimer = setTimeout(() => this.flushSessionTouches(), 5_000);
      this.touchFlushTimer.unref?.();
    }
  }

  /** Verifies a paired browser session cookie and returns its SHA-256 hash on success (avoids duplicate hashing). */
  verifySession(id: string | undefined, now = Date.now()): { ok: true; idHash: string } | { ok: false } {
    if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return { ok: false };
    const idHash = hash(id);
    if (!this.checkSessionHash(idHash, now)) return { ok: false };
    return { ok: true, idHash };
  }

  checkSession(id: string | undefined, now = Date.now()): boolean {
    return this.verifySession(id, now).ok;
  }

  checkSessionHash(idHash: string, now = Date.now()): boolean {
    const cutoff = now - SESSION_MAX_AGE * 1000;
    const cached = this.sessionCache.get(idHash);
    if (cached) {
      if (cached.createdAt <= cutoff) {
        this.sessionCache.delete(idHash);
        return false;
      }
      if (now - cached.lastSeenAt >= 60_000) {
        cached.lastSeenAt = now;
        this.scheduleSessionTouch(idHash, now);
      }
      return true;
    }
    const row = this.db
      .stmt<[string, number], { created_at: number; last_seen_at: number | null }>(
        "SELECT created_at, last_seen_at FROM browser_sessions WHERE id_hash = ? AND created_at > ?",
      )
      .get(idHash, cutoff);
    if (!row) return false;
    const lastSeenAt = row.last_seen_at ?? row.created_at;
    if (this.sessionCache.size >= 256) {
      const oldest = this.sessionCache.keys().next();
      if (!oldest.done) this.sessionCache.delete(oldest.value);
    }
    this.sessionCache.set(idHash, { createdAt: row.created_at, lastSeenAt });
    if (row.last_seen_at === null || now - row.last_seen_at >= 60_000) {
      const entry = this.sessionCache.get(idHash);
      if (entry) entry.lastSeenAt = now;
      this.scheduleSessionTouch(idHash, now);
    }
    return true;
  }

  createPairCode(now = Date.now()): PairCode | null {
    for (const [c, exp] of this.codes) if (exp <= now) this.codes.delete(c);
    if (this.codes.size >= MAX_PAIR_CODES) return null;
    const code = randomBytes(12).toString("base64url");
    const expiresAt = now + PAIR_CODE_TTL_MS;
    this.codes.set(code, expiresAt);
    return { code, expiresAt };
  }

  /** Consumes a pairing code and returns a new browser session id, or null. */
  redeem(code: string, now = Date.now(), label = ""): string | null {
    const exp = this.codes.get(code);
    if (exp === undefined || exp <= now) {
      this.codes.delete(code);
      return null;
    }
    const id = randomBytes(32).toString("base64url");
    const cleanLabel = label.trim().slice(0, 120);
    const idHash = hash(id);
    this.db
      .stmt<[string, number, string, number]>(
        "INSERT INTO browser_sessions (id_hash, created_at, label, last_seen_at) VALUES (?, ?, ?, ?)",
      )
      .run(idHash, now, cleanLabel, now);
    this.sessionCache.set(idHash, { createdAt: now, lastSeenAt: now });
    this.codes.delete(code);
    return id;
  }

  /** Revokes the caller's own browser session and clears any active step-up state. */
  logoutSession(sessionId: string | undefined): boolean {
    if (!sessionId || !/^[A-Za-z0-9_-]{43}$/.test(sessionId)) return false;
    return this.#revokeBrowser(hash(sessionId));
  }

  #revokeBrowser(sessionHash: string) {
    const info = this.db.stmt<[string]>("DELETE FROM browser_sessions WHERE id_hash = ?").run(sessionHash);
    this.sessionCache.delete(sessionHash);
    this.dirtySessionTouches.delete(sessionHash);
    this.stepUpChallenges.delete(sessionHash);
    this.stepUpElevations.delete(sessionHash);
    this.stepUpStarts.delete(sessionHash);
    this.#endWatches(sessionHash);
    this.confirmCookieUpgrade(sessionHash);
    return info.changes > 0;
  }

  /** Lists active paired browser sessions without ever exposing secret session tokens. */
  listBrowserSessions(currentSessionId?: string, now = Date.now()): BrowserSessionSummary[] {
    const cutoff = now - SESSION_MAX_AGE * 1000;
    const currentHash =
      currentSessionId && /^[A-Za-z0-9_-]{43}$/.test(currentSessionId) ? hash(currentSessionId) : null;
    const rows = this.db
      .stmt<[number], { id_hash: string; created_at: number; label: string | null; last_seen_at: number | null }>(
        "SELECT id_hash, created_at, label, last_seen_at FROM browser_sessions WHERE created_at > ? ORDER BY COALESCE(last_seen_at, created_at) DESC",
      )
      .all(cutoff);
    return rows.map((row) => {
      const elevated = this.stepUpElevations.get(row.id_hash);
      const elevatedUntil = elevated !== undefined && elevated > now ? elevated : null;
      return {
        id: row.id_hash.slice(0, 16),
        label: row.label?.trim() || "Web Browser",
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at ?? row.created_at,
        expiresAt: row.created_at + SESSION_MAX_AGE * 1000,
        elevatedUntil,
        ...(currentHash ? { current: row.id_hash === currentHash } : {}),
      };
    });
  }

  /** Revokes a paired browser session by its public non-secret 16-char prefix ID. */
  revokeBrowserSession(publicId: string): boolean {
    if (!/^[a-f0-9]{16}$/i.test(publicId)) return false;
    const row = this.db
      .stmt<[string], { id_hash: string }>("SELECT id_hash FROM browser_sessions WHERE substr(id_hash, 1, 16) = ?")
      .get(publicId.toLowerCase());
    if (!row) return false;
    return this.#revokeBrowser(row.id_hash);
  }

  /** Returns active (unexpired, unconsumed) step-up challenges for local-operator display ONLY. */
  listPendingStepUpChallenges(now = Date.now()): StepUpPendingChallenge[] {
    const active: StepUpPendingChallenge[] = [];
    for (const [key, challenge] of this.stepUpChallenges) {
      if (challenge.expiresAt <= now) {
        this.stepUpChallenges.delete(key);
        continue;
      }
      active.push({
        challengeId: challenge.challengeId,
        code: challenge.code,
        expiresAt: challenge.expiresAt,
        createdAt: challenge.createdAt,
      });
    }
    active.sort((a, b) => b.createdAt - a.createdAt);
    return active;
  }

  /**
   * Starts a short-lived single-use 6-digit step-up elevation challenge for a paired browser session.
   * Rate-limited per session; returns `code` only when explicitly requested (loopback/operator).
   */
  startStepUp(
    sessionId: string,
    options: { includeCode?: boolean; now?: number } = {},
  ): { ok: true; result: StepUpStartResult; code: string } | { ok: false; reason: "invalid_session" | "rate_limited" } {
    const now = options.now ?? Date.now();
    if (!this.checkSession(sessionId, now)) {
      return { ok: false, reason: "invalid_session" };
    }
    const sessionHash = hash(sessionId);
    for (const [k, challenge] of this.stepUpChallenges) {
      if (challenge.expiresAt <= now) this.stepUpChallenges.delete(k);
    }
    if (this.stepUpStarts.size > 256) {
      for (const [k, list] of this.stepUpStarts) {
        const fresh = list.filter((ts) => now - ts < STEP_UP_RATE_WINDOW_MS);
        if (fresh.length === 0) this.stepUpStarts.delete(k);
        else if (fresh.length !== list.length) this.stepUpStarts.set(k, fresh);
      }
    }
    if (this.stepUpElevations.size > 256) {
      for (const [k, exp] of this.stepUpElevations) {
        if (exp <= now) this.stepUpElevations.delete(k);
      }
    }
    const recent = (this.stepUpStarts.get(sessionHash) ?? []).filter((ts) => now - ts < STEP_UP_RATE_WINDOW_MS);
    if (
      recent.length >= STEP_UP_RATE_LIMIT ||
      (!this.stepUpChallenges.has(sessionHash) && this.stepUpChallenges.size >= MAX_STEP_UP_CHALLENGES)
    ) {
      this.stepUpStarts.set(sessionHash, recent);
      return { ok: false, reason: "rate_limited" };
    }
    recent.push(now);
    this.stepUpStarts.set(sessionHash, recent);

    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    const challengeId = randomUUID();
    const expiresAt = now + STEP_UP_CHALLENGE_TTL_MS;
    this.stepUpChallenges.set(sessionHash, {
      challengeId,
      code,
      codeHash: hash(code),
      createdAt: now,
      expiresAt,
      attempts: 0,
    });
    const result: StepUpStartResult = {
      challengeId,
      expiresAt,
      ...(options.includeCode ? { code } : {}),
    };
    return { ok: true, result, code };
  }

  /** Constant-time verifies a single-use step-up code and elevates the session for 15 minutes. */
  verifyStepUp(sessionId: string, code: string, now = Date.now()): StepUpVerifyResult {
    if (!this.checkSession(sessionId, now)) {
      return { ok: false, expiresAt: null, reason: "invalid_session" };
    }
    const sessionHash = hash(sessionId);
    const challenge = this.stepUpChallenges.get(sessionHash);
    if (!challenge) {
      return { ok: false, expiresAt: null, reason: "not_found" };
    }
    if (challenge.expiresAt <= now) {
      this.stepUpChallenges.delete(sessionHash);
      return { ok: false, expiresAt: null, reason: "expired" };
    }
    if (challenge.attempts >= STEP_UP_MAX_ATTEMPTS) {
      this.stepUpChallenges.delete(sessionHash);
      return { ok: false, expiresAt: null, reason: "too_many_attempts" };
    }
    const candidate = code.trim();
    if (!safeEqual(hash(candidate), challenge.codeHash)) {
      challenge.attempts += 1;
      if (challenge.attempts >= STEP_UP_MAX_ATTEMPTS) {
        this.stepUpChallenges.delete(sessionHash);
        return { ok: false, expiresAt: null, reason: "too_many_attempts" };
      }
      return { ok: false, expiresAt: null, reason: "invalid_code" };
    }
    // Single-use: consume immediately upon verification.
    this.stepUpChallenges.delete(sessionHash);
    const elevatedUntil = now + STEP_UP_ELEVATION_TTL_MS;
    this.stepUpElevations.set(sessionHash, elevatedUntil);
    return { ok: true, expiresAt: elevatedUntil };
  }

  /** Returns whether a browser session currently holds an active 15-minute step-up elevation. */
  isStepUpElevated(sessionId: string | undefined, now = Date.now()): { elevated: boolean; expiresAt: number | null } {
    if (!sessionId || !this.checkSession(sessionId, now)) {
      return { elevated: false, expiresAt: null };
    }
    const sessionHash = hash(sessionId);
    const expiresAt = this.stepUpElevations.get(sessionHash);
    if (expiresAt === undefined || expiresAt <= now) {
      this.stepUpElevations.delete(sessionHash);
      return { elevated: false, expiresAt: null };
    }
    return { elevated: true, expiresAt };
  }
}
