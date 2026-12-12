// Object URLs are held by individual consumers. Only the latest version of a resource can stay warm.
interface PoolEntry {
  key: string;
  scopeKey: string;
  url: string;
  blob: Blob;
  refs: number;
  timer?: ReturnType<typeof setTimeout>;
}

const GRACE_MS = 30_000;

class ObjectUrlPool {
  private readonly latest = new Map<string, PoolEntry>();
  private readonly leased = new Map<string, PoolEntry>();
  private readonly idle = new Set<PoolEntry>();
  private readonly dropListeners = new Set<(url: string) => void>();
  private idleBytes = 0;

  onDrop(listener: (url: string) => void): () => void {
    this.dropListeners.add(listener);
    return () => {
      this.dropListeners.delete(listener);
    };
  }

  peek(key: string): string | null;
  peek(scopeKey: string, key: string): string | null;
  peek(scopeKeyOrFullKey: string, key?: string): string | null {
    return this.latest.get(key === undefined ? scopeKeyOrFullKey : `${scopeKeyOrFullKey}|${key}`)?.url ?? null;
  }

  /** Read-only check returning a warm URL only when the pooled latest entry matches the exact Blob. */
  peekBlob(scopeKey: string, key: string, blob: Blob): string | null {
    const entry = this.latest.get(`${scopeKey}|${key}`);
    return entry?.blob === blob ? entry.url : null;
  }

  private removeIdle(entry: PoolEntry): void {
    if (!this.idle.delete(entry)) return;
    this.idleBytes -= entry.blob.size;
    clearTimeout(entry.timer);
    delete entry.timer;
  }

  private drop(entry: PoolEntry): void {
    this.removeIdle(entry);
    if (this.latest.get(entry.key) === entry) this.latest.delete(entry.key);
    this.leased.delete(entry.url);
    for (const listener of this.dropListeners) {
      listener(entry.url);
    }
    URL.revokeObjectURL(entry.url);
  }

  retain(scopeKey: string, key: string): string | null {
    const entry = this.latest.get(`${scopeKey}|${key}`);
    return entry ? this.retainEntry(entry) : null;
  }

  private retainEntry(entry: PoolEntry): string {
    this.removeIdle(entry);
    entry.refs++;
    return entry.url;
  }

  acquire(scopeKey: string, key: string, blob: Blob): string {
    const fullKey = `${scopeKey}|${key}`;
    const existing = this.latest.get(fullKey);
    if (existing?.blob === blob) return this.retainEntry(existing);
    const url = URL.createObjectURL(blob);
    if (existing?.refs === 0) this.drop(existing);
    const entry = { key: fullKey, scopeKey, url, blob, refs: 1 };
    this.latest.set(fullKey, entry);
    this.leased.set(url, entry);
    return url;
  }

  /** Release the version this consumer acquired, even if the file has since been refreshed. */
  release(url: string): void {
    const entry = this.leased.get(url);
    if (!entry || entry.refs === 0) return;
    entry.refs--;
    if (entry.refs > 0) return;
    if (this.latest.get(entry.key) !== entry) {
      this.drop(entry);
      return;
    }
    this.idle.add(entry);
    this.idleBytes += entry.blob.size;
    entry.timer = setTimeout(() => this.drop(entry), GRACE_MS);
    const compact = typeof window !== "undefined" && window.innerWidth < 720;
    const maxBytes = (compact ? 16 : 48) * 1024 * 1024;
    for (const oldest of this.idle) {
      if (this.idleBytes <= maxBytes && this.latest.size <= (compact ? 48 : 128)) break;
      this.drop(oldest);
    }
  }

  purgeScope(scopeKey: string): void {
    for (const entry of this.leased.values()) {
      if (scopeKey === "*" || entry.scopeKey === scopeKey) this.drop(entry);
    }
  }

  trimUnused(): void {
    for (const entry of this.idle) this.drop(entry);
  }
}

export const mediaUrlPool = new ObjectUrlPool();
