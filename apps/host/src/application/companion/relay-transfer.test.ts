import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_CHUNK_BYTES, type RelayUploadManifest } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { CommandError } from "../command-error.ts";
import { RelayTransferStore } from "./relay-transfer.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function storage(direction: "accept" | "result" = "accept", multiple = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "relay-uploads-")));
  const root = join(dir, "staged");
  const dest = join(dir, "out");
  const row = join(dir, "saved.json");
  const prior = direction === "result" ? { version: 1, attachments: [], resultArtifacts: [] } : null;
  let readable = true;
  let time = 100;
  let allowed = true;
  let enabled = true;
  const make = () =>
    new RelayTransferStore({
      root,
      now: () => time,
      sourcePath: () => "unused",
      enabled: () => enabled,
      lookupDelegation: () => {
        if (!readable) throw new Error("Database unavailable");
        return existsSync(row) ? JSON.parse(readFileSync(row, "utf8")) : prior;
      },
      authorize: () => {
        if (!allowed) throw new CommandError("forbidden", "revoked");
      },
    });
  let store = make();
  cleanups.push(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const buf = Buffer.alloc(RELAY_CHUNK_BYTES + 3, 7);
  const manifest: RelayUploadManifest = {
    direction,
    delegationId: "d",
    version: direction === "result" ? 2 : 1,
    fromCompanion: { hostId: "a", companionId: "p", dataEpoch: "a1" },
    toCompanion: { hostId: "b", companionId: "q", dataEpoch: "b1" },
    files: [{ name: "sample.bin", mime: "application/octet-stream", sizeBytes: buf.length, sha256: hash(buf) }],
  };
  if (multiple)
    manifest.files.push({ name: "empty.bin", mime: "text/plain", sizeBytes: 0, sha256: hash(Buffer.alloc(0)) });
  const saved = {
    version: 2,
    attachments: direction === "accept" ? manifest.files : [],
    resultArtifacts: direction === "result" ? manifest.files : [],
  };
  const start = async () => {
    const session = await store.transfer("operator", { op: "begin", manifest });
    if (session.op !== "begin") throw new Error("Invalid reply");
    return session;
  };
  const { uploadId, expiresAt } = await start();
  const put = (offset: number, bytes = buf.subarray(offset, offset + RELAY_CHUNK_BYTES), owner = "operator") =>
    store.transfer(owner, {
      op: "append",
      index: 0,
      offset,
      uploadId,
      sha256: hash(bytes),
      contentBase64: bytes.toString("base64"),
    });
  const commit = (save: () => void, m = manifest) => store.commit("operator", uploadId, m, dest, save);
  return {
    root,
    dest,
    buf,
    manifest,
    put,
    start,
    commit,
    uploadId,
    complete: async () => {
      await put(0);
      await put(RELAY_CHUNK_BYTES);
    },
    save: () => writeFileSync(row, JSON.stringify(saved)),
    cancelRow: (version: number) =>
      writeFileSync(
        row,
        JSON.stringify({
          version,
          status: "cancelled",
          cancelRequested: true,
          attachments: [],
          resultArtifacts: [],
        }),
      ),
    lookupAvailable: (value: boolean) => {
      readable = value;
    },
    recover: () => store.recover(),
    crash: (phase: "partial" | "before" | "after" | "cancelled" | "cleanup") => {
      store.close();
      const module = new URL("./relay-transfer.ts", import.meta.url).href;
      // Terminate a separate Node process inside the real publication path.
      // No test hooks in production, no cleanup or catch/finally in this process.
      const input = `
        import fs from "node:fs";
        import { join } from "node:path";
        import { syncBuiltinESMExports } from "node:module";
        import { RelayTransferStore } from ${JSON.stringify(module)};
        const {root, dest, manifest, uploadId, prior, row, saved, phase} = ${JSON.stringify({
          root,
          dest,
          manifest,
          uploadId,
          prior,
          row,
          saved,
          phase,
        })};
        if (phase === "partial") {
          const link = fs.linkSync;
          fs.linkSync = (...args) => { link(...args); process.exit(71); };
          syncBuiltinESMExports();
        }
        if (phase === "cleanup") {
          const remove = fs.promises.rm;
          fs.promises.rm = async (dir, options) => {
            if (dir === join(root, uploadId)) {
              fs.unlinkSync(join(dir, "manifest.json"));
              process.exit(74);
            }
            return remove(dir, options);
          };
          syncBuiltinESMExports();
        }
        const store = new RelayTransferStore({
          root, now: () => 100, authorize() {}, sourcePath: () => "unused", lookupDelegation: () => prior,
        });
        await store.commit("operator", uploadId, manifest, dest, () => {
          if (phase === "cancelled") {
            return store.transfer("operator", { op: "cancel", uploadId }).then(() => process.exit(73));
          }
          if (phase === "after" || phase === "cleanup") fs.writeFileSync(row, JSON.stringify(saved), { flush: true });
          if (phase === "cleanup") return;
          process.exit(72);
        });
      `;
      const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
        input,
        encoding: "utf8",
        timeout: 10000,
      });
      const exit = { partial: 71, before: 72, after: 72, cancelled: 73, cleanup: 74 }[phase];
      expect(child.status, child.error?.message ?? child.stderr).toBe(exit);
      store = make();
    },
    restart: () => {
      store.close();
      store = make();
    },
    expire: () => {
      time = expiresAt;
    },
    advance: (ms: number) => {
      time += ms;
    },
    disable: () => {
      enabled = false;
    },
    transfer: (req: Parameters<RelayTransferStore["transfer"]>[1]) => store.transfer("operator", req),
    revoke: () => {
      allowed = false;
    },
    cancel: () => store.transfer("operator", { op: "cancel", uploadId }),
  };
}

it("resumes at the durable offset, requires the same owner, content and delegation, and publishes once", async () => {
  const s = await storage();
  await expect(s.put(RELAY_CHUNK_BYTES)).rejects.toMatchObject({ code: "conflict" });
  await expect(s.put(0, undefined, "other")).rejects.toMatchObject({ code: "not_found" });
  await s.put(0);
  s.restart();
  expect(await s.start()).toMatchObject({ uploadId: s.uploadId, offsets: [RELAY_CHUNK_BYTES] });
  await s.put(0);
  await expect(s.put(0, Buffer.alloc(RELAY_CHUNK_BYTES, 9))).rejects.toMatchObject({ code: "conflict" });
  await s.put(RELAY_CHUNK_BYTES);
  let saves = 0;
  const save = () => {
    saves++;
  };
  await expect(s.commit(save, { ...s.manifest, version: 2 })).rejects.toMatchObject({ code: "conflict" });
  await expect(
    s.commit(() => {
      throw new Error("transaction rolled back");
    }),
  ).rejects.toThrow("rolled back");
  expect(await readdir(s.dest)).toEqual([]);
  await expect(
    s.commit(async () => {
      throw new Error("save rejected");
    }),
  ).rejects.toThrow("save rejected");
  expect(await readdir(s.dest)).toEqual([]);
  await s.commit(save);
  await expect(s.commit(save)).rejects.toMatchObject({ code: "not_found" });
  expect(saves).toBe(1);
  expect(await readdir(s.root)).toEqual([]);
  expect((await readFile(join(s.dest, "sample.bin"))).equals(s.buf)).toBe(true);
});
it.each(["accept", "result"] as const)(
  "lets a %s commit wait for a replayed block without losing publication or changing its bytes",
  async (direction) => {
    const s = await storage(direction);
    await s.complete();
    const save = vi.fn(s.save);
    const [ack] = await Promise.all([s.put(0), s.commit(save)]);
    expect(ack).toEqual({ op: "append", offset: s.buf.length });
    await expect(s.commit(save)).rejects.toMatchObject({ code: "not_found" });
    expect(save).toHaveBeenCalledOnce();
    expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
    expect(await readdir(s.root)).toEqual([]);
  },
);

it("honors a cancellation while publication is waiting for a duplicate block", async () => {
  const s = await storage();
  await s.complete();
  const save = vi.fn(s.save);
  const [append, commit, cancel] = await Promise.allSettled([s.put(0), s.commit(save), s.cancel()]);
  expect(append.status).toBe("rejected");
  expect(commit).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
  expect(cancel.status).toBe("fulfilled");
  expect(save).not.toHaveBeenCalled();
  expect(existsSync(s.dest)).toBe(false);
});

it("renews on durable progress, survives restart and lets an active upload finish beyond the initial lease", async () => {
  const s = await storage();
  s.advance(10 * 60_000);
  await s.put(0);
  s.restart();
  s.advance(8 * 60_000);
  const session = await s.start();
  expect(session.uploadId).toBe(s.uploadId);
  expect(session.offsets).toEqual([RELAY_CHUNK_BYTES]);
  await s.put(RELAY_CHUNK_BYTES);
  await s.commit(s.save);
  expect(await readdir(s.root)).toEqual([]);
});

it("does not extend a reservation for queries or duplicate blocks", async () => {
  const s = await storage();
  await s.put(0);
  s.advance(12 * 60_000);
  await s.start();
  await s.put(0);
  s.expire();
  await expect(s.put(RELAY_CHUNK_BYTES)).rejects.toBeDefined();
  expect(await readdir(s.root)).toEqual([]);
});

it.each(["expire", "revoke", "cancel", "corrupt"] as const)("removes uncommitted files on %s", async (mode) => {
  const s = await storage();
  await s.put(0);
  if (mode === "corrupt") {
    await s.put(RELAY_CHUNK_BYTES, Buffer.alloc(3, 1));
    await expect(s.commit(() => {})).rejects.toMatchObject({ code: "integrity_error" });
  } else {
    await s[mode]();
    await expect(s.put(RELAY_CHUNK_BYTES)).rejects.toBeDefined();
  }
  expect(await readdir(s.root)).toEqual([]);
});

it.each(["accept", "result"] as const)(
  "resumes %s without creating a new session on an enabled receiver",
  async (direction) => {
    const s = await storage(direction);
    await s.put(0);
    s.restart();
    const manifest = s.manifest;
    await expect(
      s.transfer({ op: "resume", manifest: { ...manifest, version: manifest.version + 1 } }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await readdir(s.root)).toEqual([s.uploadId]);
    await expect(s.transfer({ op: "resume", manifest })).resolves.toMatchObject({
      op: "resume",
      uploadId: s.uploadId,
      offsets: [RELAY_CHUNK_BYTES],
    });
    await s.put(RELAY_CHUNK_BYTES);
    await s.commit(s.save);
    expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
    expect(await readdir(s.root)).toEqual([]);
  },
);

it("discards a torn frame on restart and drains existing transfers when negotiation is disabled", async () => {
  const s = await storage();
  await s.put(0);
  await appendFile(join(s.root, s.uploadId, "0"), Buffer.from([5, 6]));
  s.disable();
  s.restart();
  await expect(s.transfer({ op: "capabilities" })).rejects.toMatchObject({ code: "not_found" });
  await expect(s.transfer({ op: "begin", manifest: { ...s.manifest, version: 2 } })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(await s.start()).toMatchObject({ uploadId: s.uploadId, offsets: [RELAY_CHUNK_BYTES] });
  await s.put(RELAY_CHUNK_BYTES);
  await s.commit(() => {});
  expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
  expect(await readdir(s.root)).toEqual([]);
});

it("rolls back only owned links after a process exit mid-publication and resumes the same upload", async () => {
  const s = await storage("accept", true);
  await s.complete();
  s.crash("partial");
  const intent = join(s.root, s.uploadId, "publication.json");
  const data = await readFile(intent, "utf8");
  expect(data).not.toContain(s.dest);
  expect(data).not.toContain("operator");
  expect(data).not.toContain("sample.bin");
  if (process.platform !== "win32") expect((await stat(intent)).mode & 0o077).toBe(0);
  expect(await readdir(s.dest)).toEqual(["sample.bin"]);
  await s.recover();
  expect(await readdir(s.dest)).toEqual([]);
  expect(await s.start()).toMatchObject({ uploadId: s.uploadId, offsets: [s.buf.length, 0] });
  await s.commit(s.save);
  expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
  expect(await readFile(join(s.dest, "empty.bin"))).toHaveLength(0);
  expect(await readdir(s.root)).toEqual([]);
});

it.each(["before", "after"] as const)("reconciles an expired result after a process exit %s save", async (phase) => {
  const s = await storage("result", true);
  await s.complete();
  await mkdir(s.dest);
  const existing = join(s.dest, "empty.bin");
  await writeFile(existing, "");
  const before = await stat(existing, { bigint: true });
  s.crash(phase);
  const out = join(s.dest, "sample.bin");
  expect((await stat(out)).nlink).toBe(2);
  s.disable();
  s.expire();
  await s.recover();
  expect((await stat(existing, { bigint: true })).ino).toBe(before.ino);
  if (phase === "after") {
    expect(await readFile(out)).toEqual(s.buf);
    expect((await stat(out)).nlink).toBe(1);
  } else {
    expect(existsSync(out)).toBe(false);
  }
  expect(await readdir(s.root)).toEqual([]);
});

it.each([2, 3])(
  "reconciles an interrupted result when cancellation advanced the row to version %i",
  async (version) => {
    const s = await storage("result");
    await s.complete();
    s.crash("before");
    const out = join(s.dest, "sample.bin");
    expect((await stat(out)).nlink).toBe(2);
    s.cancelRow(version);
    await s.recover();
    // Version 2 is cancellation alone. Version 3 may supersede a committed result.
    expect(existsSync(out)).toBe(version !== 2);
    expect(await readdir(s.root)).toEqual([]);
  },
);

it("reclaims remaining parts after a crash during committed cleanup without losing the result", async () => {
  const s = await storage("result");
  await s.complete();
  s.crash("cleanup");
  expect(await readdir(join(s.root, s.uploadId))).toEqual(["0"]);
  await s.recover();
  expect(await readdir(s.root)).toEqual([]);
  expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
});

it("recovers an interrupted volume probe without removing foreign contents", async () => {
  const s = await storage();
  const owned = join(s.root, ".link-test-123abc");
  const other = join(s.root, ".link-test-456xyz");
  await mkdir(join(owned, "source"), { recursive: true });
  await writeFile(join(owned, "source", "empty"), "");
  await link(join(owned, "source", "empty"), join(owned, "peer"));
  await mkdir(other);
  await writeFile(join(other, "peer"), "unrelated");
  s.restart();
  await s.recover();
  expect(existsSync(owned)).toBe(false);
  expect(await readFile(join(other, "peer"), "utf8")).toBe("unrelated");
});

it("does not restore a cancelled busy upload after exiting immediately after acknowledgement", async () => {
  const s = await storage();
  await s.complete();
  s.crash("cancelled");
  expect(existsSync(join(s.dest, "sample.bin"))).toBe(true);
  await s.recover();
  expect(await readdir(s.root)).toEqual([]);
  expect(await readdir(s.dest)).toEqual([]);
  await expect(s.transfer({ op: "resume", manifest: s.manifest })).rejects.toMatchObject({ code: "not_found" });
});

it("keeps a failed cleanup for retry and never removes a replacement at the same path", async () => {
  const s = await storage();
  await s.put(0);
  const owned = join(s.root, s.uploadId);
  const held = join(s.root, "..", "held");
  await rename(owned, held);
  await mkdir(owned);
  const other = join(owned, "foreign");
  await writeFile(other, "untouched");
  await expect(s.cancel()).rejects.toMatchObject({ code: "invalid_path" });
  await expect(s.put(RELAY_CHUNK_BYTES)).rejects.toMatchObject({ code: "not_found" });
  expect(await readFile(other, "utf8")).toBe("untouched");
  await rename(owned, join(s.root, "..", "other"));
  await rename(held, owned);
  s.advance(30_001);
  const fresh = await s.start();
  expect(fresh.uploadId).not.toBe(s.uploadId);
  await vi.waitFor(async () => expect(await readdir(s.root)).toEqual([fresh.uploadId]));
  expect(await readFile(join(s.root, "..", "other", "foreign"), "utf8")).toBe("untouched");
});

it("keeps a committed attachment when the save callback throws after the transaction", async () => {
  const s = await storage();
  await s.complete();
  await expect(
    s.commit(() => {
      s.save();
      throw new Error("after commit");
    }),
  ).rejects.toThrow("after commit");
  expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
  expect(await readdir(s.root)).toEqual([]);
  await expect(s.commit(s.save)).rejects.toMatchObject({ code: "not_found" });
});

it("keeps an unrelated replacement even when it has identical bytes", async () => {
  const s = await storage("accept", true);
  await s.complete();
  const out = join(s.dest, "sample.bin");
  await expect(
    s.commit(() => {
      unlinkSync(out);
      writeFileSync(out, s.buf);
      throw new Error("rolled back");
    }),
  ).rejects.toThrow("rolled back");
  expect(await readdir(s.dest)).toEqual(["sample.bin"]);
  expect(await readFile(out)).toEqual(s.buf);
  await s.cancel();
  expect(await readFile(out)).toEqual(s.buf);
});

it("leaves an interrupted publication for the next store when closed during recovery", async () => {
  const s = await storage();
  await s.complete();
  await expect(
    s.commit(() => {
      s.lookupAvailable(false);
      throw new Error("unknown transaction");
    }),
  ).rejects.toThrow("unknown transaction");
  const intent = join(s.root, s.uploadId, "publication.json");
  const out = join(s.dest, "sample.bin");
  s.lookupAvailable(true);
  s.disable();
  s.restart();

  // begin enters the shared restore synchronously. Close before its first
  // filesystem await can settle, without racing a timer or the disk.
  const stale = s.start();
  s.restart();
  await expect(stale).rejects.toMatchObject({ code: "invalid_state" });
  expect(existsSync(intent)).toBe(true);
  expect(existsSync(out)).toBe(true);

  await s.recover();
  expect(existsSync(intent)).toBe(false);
  expect(existsSync(out)).toBe(false);
  expect(await s.start()).toMatchObject({ uploadId: s.uploadId, offsets: [s.buf.length] });
  await s.commit(s.save);
  expect(await readFile(out)).toEqual(s.buf);
  expect(await readdir(s.root)).toEqual([]);
});

it("retains the journal through unavailable readback and cleans only the recorded link after restart", async () => {
  const s = await storage();
  await s.complete();
  const out = join(s.dest, "sample.bin");
  await expect(
    s.commit(() => {
      s.lookupAvailable(false);
      throw new Error("unknown transaction");
    }),
  ).rejects.toThrow("unknown transaction");
  const other = join(s.dest, "unrelated");
  await link(out, other);
  s.expire();
  s.restart();
  await s.recover();
  expect(existsSync(join(s.root, s.uploadId, "publication.json"))).toBe(true);
  expect(existsSync(out)).toBe(true);
  s.lookupAvailable(true);
  s.restart();
  await s.recover();
  expect(await readdir(s.dest)).toEqual(["unrelated"]);
  expect(await readFile(other)).toEqual(s.buf);
  expect(await readdir(s.root)).toEqual([]);
});

it("does not truncate a hard-linked partial frame", async () => {
  const s = await storage();
  const src = join(s.root, s.uploadId, "0");
  await appendFile(src, "abc");
  await link(src, s.dest);
  await expect(s.start()).rejects.toMatchObject({ code: "integrity_error" });
  expect(await readFile(s.dest, "utf8")).toBe("abc");
  expect(await readdir(s.root)).toEqual([]);
});

it("discards revoked uploads during begin even while disabled", async () => {
  const s = await storage();
  await s.put(0);
  s.restart();
  s.disable();
  s.revoke();
  await expect(s.start()).rejects.toMatchObject({ code: "forbidden" });
  expect(await readdir(s.root)).toEqual([]);
});

it("protects an existing committed reference when a failed retry restored a missing link", async () => {
  const s = await storage("result");
  await s.complete();
  s.save();
  await expect(
    s.commit(() => {
      throw new Error("retry failed");
    }),
  ).rejects.toThrow("retry failed");
  expect(await readFile(join(s.dest, "sample.bin"))).toEqual(s.buf);
  expect(await readdir(s.root)).toEqual([]);
});

it("retains evidence if the output directory becomes a symlink during recovery", async () => {
  const s = await storage();
  await s.complete();
  await expect(
    s.commit(() => {
      s.lookupAvailable(false);
      throw new Error("unknown");
    }),
  ).rejects.toThrow("unknown");
  const moved = join(s.root, "..", "moved");
  await rename(s.dest, moved);
  await symlink(moved, s.dest, "junction");
  s.lookupAvailable(true);
  s.expire();
  s.restart();
  await s.recover();
  expect(await readFile(join(moved, "sample.bin"))).toEqual(s.buf);
  expect(existsSync(join(s.root, s.uploadId, "publication.json"))).toBe(true);
});

it("keeps upload identifiers and private filesystem paths out of transfer errors", async () => {
  const s = await storage();
  await rm(join(s.root, s.uploadId, "0"));
  await expect(s.put(0)).rejects.toMatchObject({
    code: "workspace_unavailable",
    message: "Delegation transfer unavailable or inconsistent",
  });
});
