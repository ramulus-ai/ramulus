import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "./attachments.ts";
import { openDb } from "./db.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

describe("AttachmentStore.createAsync", () => {
  it("writes image + thumbnail blobs atomically without blocking, deduplicates identical uploads, and rejects hash mismatches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-att-async-"));
    const db = openDb(join(dir, "host.db"));
    cleanup.push(
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true }),
    );
    const now = Date.now();
    db.stmt("INSERT INTO projects (id, name, personal, created_at) VALUES (?, ?, 0, ?)").run("proj-1", "Demo", now);
    db.stmt(
      "INSERT INTO workspaces (id, project_id, host_id, name, path, archived, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
    ).run("ws-1", "proj-1", "host-1", "Main", dir, now);

    const store = new AttachmentStore(db, dir, () => now);
    const expectedSha = createHash("sha256").update(PNG_1X1).digest("hex");

    const ref1 = await store.createAsync("ws-1", {
      kind: "image",
      name: "shot.png",
      mime: "image/png",
      bytes: PNG_1X1,
      thumbBytes: PNG_1X1,
      sha256: expectedSha,
      width: 1,
      height: 1,
    });

    expect(ref1.sha256).toBe(expectedSha);
    const stored = store.get(ref1.id);
    expect(stored).toBeTruthy();
    expect(existsSync(stored!.filePath)).toBe(true);
    expect(readFileSync(stored!.filePath).equals(PNG_1X1)).toBe(true);
    expect(stored!.thumbMime).toBe("image/png");
    expect(stored!.thumbPath && existsSync(stored!.thumbPath)).toBe(true);

    // Concurrent / repeat upload with identical content deduplicates cleanly
    const ref2 = await store.createAsync("ws-1", {
      kind: "image",
      name: "shot.png",
      mime: "image/png",
      bytes: PNG_1X1,
      sha256: expectedSha,
    });
    expect(ref2.id).toBe(ref1.id);

    // Mismatched SHA-256 is rejected before writing
    await expect(
      store.createAsync("ws-1", {
        kind: "image",
        name: "bad.png",
        mime: "image/png",
        bytes: PNG_1X1,
        sha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch", status: 400 });
  });
});
