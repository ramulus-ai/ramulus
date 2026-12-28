// Disposable, credential-free MCP inventories. Keep the existing on-disk map
// format. A missed or interrupted cache write never prevents a live lookup.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpToolDefinition } from "@ramulus/mcp-client";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CARDS = 512;

interface ToolCard {
  serverName: string;
  description: string;
  tools: McpToolDefinition[];
  cachedAt: number;
}

export class McpToolCards {
  readonly #path: string | null;
  readonly #cards = new Map<string, { card: ToolCard; json: string; bytes: number }>();
  #bytes = 3;
  #dirty = false;
  #writing: Promise<void> | null = null;

  constructor(dataDir?: string) {
    this.#path = dataDir ? join(dataDir, "library", "mcp-hub-cards.json") : null;
    if (!this.#path) return;
    try {
      if (statSync(this.#path).size > MAX_BYTES) return;
      const parsed = JSON.parse(readFileSync(this.#path, "utf8")) as Record<string, ToolCard>;
      for (const [key, card] of Object.entries(parsed)) {
        if (
          typeof card?.serverName === "string" &&
          typeof card.description === "string" &&
          Number.isFinite(card.cachedAt) &&
          Array.isArray(card.tools) &&
          card.tools.every((t) => typeof t?.name === "string" && typeof t.description === "string")
        ) {
          this.set(key, card);
        }
      }
      this.#dirty = false;
    } catch {
      // A missing or malformed cache is a cold start.
    }
  }

  get(key: string) {
    return this.#cards.get(key)?.card;
  }

  delete(key: string) {
    const existing = this.#cards.get(key);
    if (!existing) return;
    this.#bytes -= existing.bytes;
    this.#cards.delete(key);
    this.#dirty = true;
  }

  set(key: string, card: ToolCard) {
    const json = `${JSON.stringify(key)}:${JSON.stringify(card)}`;
    const bytes = Buffer.byteLength(json) + 1;
    if (this.#cards.get(key)?.json === json) return;
    this.delete(key);
    if (bytes + 3 > MAX_BYTES) return;
    while (this.#cards.size >= MAX_CARDS || this.#bytes + bytes > MAX_BYTES) {
      const oldest = this.#cards.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.#cards.set(key, { card, bytes, json });
    this.#bytes += bytes;
    this.#dirty = true;
  }

  retain(current: (id: string, revision: number) => boolean) {
    for (const key of this.#cards.keys()) {
      const sep = key.lastIndexOf("@");
      if (sep < 0 || !current(key.slice(0, sep), Number(key.slice(sep + 1)))) this.delete(key);
    }
  }

  // Discovery owns the batch boundary. Serialize competing flushes and take
  // the next snapshot only after the previous rename has settled.
  async flush(): Promise<void> {
    const path = this.#path;
    if (!path) return;
    while (this.#writing) await this.#writing;
    if (!this.#dirty) return;
    this.#dirty = false;
    const json = `{${Array.from(this.#cards.values(), (v) => v.json).join(",")}}\n`;
    const temp = `${path}.${randomUUID()}.tmp`;
    this.#writing = (async () => {
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(temp, json, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      } catch {
        this.#dirty = true;
        await unlink(temp).catch(() => {});
      }
    })().finally(() => {
      this.#writing = null;
    });
    await this.#writing;
  }
}
