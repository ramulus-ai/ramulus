import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type LibraryPluginEntry, type LibraryPluginFormat, PluginImpact } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../../storage/db.ts";
import { Repo } from "../../storage/repo.ts";
import { PluginFiles, resourceDigest } from "./plugin-files.ts";
import { NativeObjectClaims } from "./plugin-object-claims.ts";
import { LibraryPluginService } from "./plugins.ts";
import { SkillStoreService } from "./skill-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(format: LibraryPluginFormat = "claude") {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugins-"));
  const source = join(root, "source");
  const dataDir = join(root, "host");
  const home = join(root, "home");
  const skill = "summary-card";
  const name = "review-kit";
  const pluginMeta = format === "pi" ? source : join(source, `.${format}-plugin`);
  const skillSource = join(source, "skills", skill);
  for (const path of [pluginMeta, dataDir, home, skillSource]) mkdirSync(path, { recursive: true });
  function version(version: string) {
    writeFileSync(
      join(pluginMeta, format === "pi" ? "package.json" : "plugin.json"),
      JSON.stringify({ name, version, ...(format === "pi" ? { pi: { skills: ["skills"] } } : {}) }),
    );
    writeFileSync(join(skillSource, "SKILL.md"), `---\nname: ${skill}\ndescription: Example\n---\n\n# ${version}\n`);
    writeFileSync(join(skillSource, "asset.txt"), version);
  }
  function open() {
    const db = openDb(join(dataDir, "host.db"));
    const repo = new Repo(db, () => {
      throw new Error("Unexpected workspace lookup");
    });
    const skillStore = new SkillStoreService(dataDir);
    const plugins = new LibraryPluginService({ repo, skillStore, dataDir, home, env: {}, checkPath: false });
    return { db, repo, plugins, skillStore, asset: join(skillStore.skillDirPath(skill), "asset.txt") };
  }
  let current = open();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    current.plugins.stop();
    current.db.close();
  }
  function reopen() {
    close();
    current = open();
    closed = false;
    return current;
  }
  cleanups.push(() => {
    close();
    rmSync(root, { recursive: true, force: true });
  });
  version("1.0.0");
  function interrupt(point: string) {
    close();
    const worker = fileURLToPath(new URL("../../testing/plugin-install-crash-child.ts", import.meta.url));
    const outcome = spawnSync(process.execPath, [worker, root, point], {
      cwd: root,
      env: {
        HOME: home,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
      },
      encoding: "utf8",
      timeout: 20000,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.stdout, outcome.stderr).toContain(`reached ${point}\n`);
    if (process.platform === "win32") expect(outcome.status).not.toBe(0);
    else expect(outcome.signal).toBe("SIGKILL");
  }
  return { ...current, name, skill, source, dataDir, version, reopen, interrupt };
}

it.each(["claude", "codex", "pi"] as const)(
  "keeps %s identity, local settings, targets and revisions across replacement",
  async (format) => {
    const f = fixture(format);
    const first = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed[0]!;
    const initial = f.repo.library()[0]!;
    const targets = [
      { workspaceId: null, executor: "codex" as const, pinnedRevision: 1 },
      { workspaceId: "w-test", executor: "codex" as const, mode: "disable" as const },
    ];
    f.repo.write(() => f.repo.saveLibraryEntry({ ...initial, note: "local", offHere: true, targets }));
    f.plugins.toggle(f.name, true);
    f.version("1.1.0");
    const next = await f.plugins.update(f.name);
    const { repo, plugins, asset } = f.reopen();
    expect(next).toMatchObject({
      entryIds: [initial.id],
      installedAt: first.installedAt,
      disabled: true,
      version: "1.1.0",
    });
    expect(plugins.list()).toEqual([next]);
    expect(repo.library()).toMatchObject([
      { id: initial.id, note: "local", offHere: true, targets, disabled: true, revision: 3 },
    ]);
    expect(repo.listLibraryEntryRevisions(initial.id).map((r) => r.revision)).toEqual([3, 2, 1]);
    expect(repo.plugins.skillRevision(initial.id, 2)).toBe(repo.plugins.skillRevision(initial.id, 1));
    expect(repo.libraryEntryRevision(initial.id, 1)).toEqual(initial.resource);
    expect(readFileSync(asset, "utf8")).toBe("1.1.0");
    expect(readFileSync(join(first.dirPath, "skills", f.skill, "asset.txt"), "utf8")).toBe("1.0.0");
  },
);

it.each([
  ["beforeOwner", false],
  ["ownerWritten", false],
  ["copyInterrupted", false],
  ["staged", false],
  ["volumeStaged", false],
  ["volumeRevision", true],
  ["published", false],
  ["pointerWritten", false],
  ["libraryWritten", false],
  ["committed", true],
  ["previousMoved", true],
  ["newMoved", true],
  ["delivered", true],
  ["receiptWritten", true],
] as const)(
  "reopens one complete generation after process termination at %s",
  async (point, committed) => {
    const f = fixture();
    const first = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed[0]!;
    const initial = f.repo.library()[0]!;
    f.repo.write(() => f.repo.saveLibraryEntry({ ...initial, note: "keep" }));
    f.plugins.toggle(f.name, true);
    const memo = join(f.dataDir, "library", "plugins-data", f.name, "memo");
    writeFileSync(memo, "private");
    f.version("2.0.0");
    f.interrupt(point);
    const expected = committed ? "2.0.0" : "1.0.0";
    for (let attempt = 0; attempt < 2; attempt++) {
      const { plugins, repo, asset } = f.reopen();
      const [current] = plugins.list();
      expect(current).toMatchObject({
        version: expected,
        installedAt: first.installedAt,
        entryIds: [initial.id],
        disabled: true,
        generation: committed ? 3 : 2,
      });
      expect(current?.delivery).toBeUndefined();
      expect(repo.plugins.pendingDeliveries()).toEqual([]);
      expect(repo.library()).toMatchObject([
        { id: initial.id, note: "keep", targets: initial.targets, disabled: true, revision: committed ? 3 : 2 },
      ]);
      expect(repo.listLibraryEntryRevisions(initial.id).map((r) => r.revision)).toEqual(committed ? [3, 2, 1] : [2, 1]);
      expect(repo.libraryEntryRevision(initial.id, 1)).toEqual(initial.resource);
      expect(readFileSync(asset, "utf8")).toBe(expected);
      expect(readFileSync(join(current!.dirPath, "skills", f.skill, "asset.txt"), "utf8")).toBe(expected);
      expect(readFileSync(memo, "utf8")).toBe("private");
    }
  },
  30000,
);

it.each(["published", "pointerWritten", "libraryWritten", "staged", "committed"] as const)(
  "reclaims only uncommitted native objects a week after process termination at %s",
  async (point) => {
    const f = fixture();
    const first = (await f.plugins.install({ source: f.source })).installed[0]!;
    expect(f.repo.plugins.records("nativeObject")).toEqual([]);
    f.version("2.0.0");
    f.interrupt(point);
    const { repo, skillStore, plugins, asset } = f.reopen();
    const files = new PluginFiles(skillStore, new NativeObjectClaims(repo));
    const root = join(f.dataDir, "library", "plugin-objects");
    const tickets = repo.plugins.records("nativeObject");
    expect(tickets).toHaveLength(point === "committed" ? 0 : point === "published" || point === "staged" ? 1 : 2);
    const paths = tickets.map((t) => join(root, ...t.id.split(".")));
    files.collectUncommitted(Date.now() + 6 * 86400000);
    expect(repo.plugins.records("nativeObject")).toEqual(tickets);
    for (const path of paths) expect(existsSync(path)).toBe(point !== "staged");
    files.collectUncommitted(Date.now() + 8 * 86400000);
    expect(repo.plugins.records("nativeObject")).toEqual([]);
    for (const path of paths) expect(existsSync(path)).toBe(false);
    expect(existsSync(first.dirPath)).toBe(true);
    expect(readFileSync(asset, "utf8")).toBe(point === "committed" ? "2.0.0" : "1.0.0");
    expect((await plugins.update(f.name)).version).toBe("2.0.0");
    expect(readFileSync(f.reopen().asset, "utf8")).toBe("2.0.0");
  },
  30000,
);

it.each([
  "modified",
  "replaced",
  "marker",
  "alias",
  "restored",
  "referenced",
  "lateReference",
  "missingMarker",
  "live",
  "moved",
] as const)(
  "protects native object ownership and resumes collection with a %s candidate",
  async (reason) => {
    const f = fixture();
    await f.plugins.install({ source: f.source });
    f.version("2.0.0");
    f.interrupt("published");
    const { repo, skillStore, plugins } = f.reopen();
    const files = new PluginFiles(skillStore, new NativeObjectClaims(repo));
    const row = repo.plugins.records("nativeObject")[0]!;
    const info = row.data as { token: string; pid: number };
    const root = join(f.dataDir, "library", "plugin-objects");
    const dir = join(root, ...row.id.split("."));
    const marker = join(dirname(dir), `.pending-${f.name}`);
    const retired = join(dirname(dir), `.retiring-${info.token}`);
    const content = join(dir, "skills", f.skill, "asset.txt");
    if (reason === "modified") writeFileSync(content, "hand edited");
    if (reason === "replaced") {
      renameSync(dir, `${dir}.original`);
      cpSync(`${dir}.original`, dir, { recursive: true });
    }
    if (reason === "marker") writeFileSync(marker, "unknown owner");
    if (reason === "missingMarker") rmSync(marker);
    if (reason === "lateReference")
      vi.spyOn(repo.plugins, "referencesNativeObject").mockReturnValueOnce(false).mockReturnValue(true);
    if (reason === "alias") {
      renameSync(dir, `${dir}.original`);
      symlinkSync(`${dir}.original`, dir, process.platform === "win32" ? "junction" : "dir");
    }
    if (reason === "live") repo.write(() => repo.plugins.saveRecord({ ...row, data: { ...info, pid: process.pid } }));
    if (reason === "referenced") vi.spyOn(repo.plugins, "referencesNativeObject").mockReturnValue(true);
    if (reason === "moved") renameSync(dir, retired);
    if (reason === "restored") {
      expect((await plugins.update(f.name)).version).toBe("2.0.0");
      expect(existsSync(marker)).toBe(false);
      expect(repo.plugins.records("nativeObject")).toEqual([]);
      // Simulate only the old preparation ledger being restored.
      repo.write(() => repo.plugins.saveRecord(row));
      vi.spyOn(repo.plugins, "referencesNativeObject").mockReturnValue(false);
    }
    files.collectUncommitted(Date.now() + 8 * 86400000);
    if (reason === "moved") {
      expect(existsSync(retired)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } else expect(readFileSync(content, "utf8")).toBe(reason === "modified" ? "hand edited" : "2.0.0");
    if (reason === "live") expect(repo.plugins.records("nativeObject")).toHaveLength(1);
  },
  30000,
);

it("reaches an interrupted install behind a full startup batch of active processes", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  f.version("2.0.0");
  f.interrupt("published");
  const { repo, skillStore } = f.reopen();
  const files = new PluginFiles(skillStore, new NativeObjectClaims(repo));
  const row = repo.plugins.records("nativeObject")[0]!;
  const info = row.data as { createdAt: number };
  repo.write(() => {
    for (let i = 0; i < 32; i++) {
      repo.plugins.saveRecord({
        ...row,
        id: `${row.id}-${i}`,
        data: { ...info, createdAt: info.createdAt - 1, pid: process.pid },
      });
    }
  });
  const now = Date.now() + 8 * 86400000;
  const path = join(f.dataDir, "library", "plugin-objects", ...row.id.split("."));
  files.collectUncommitted(now);
  expect(existsSync(path)).toBe(true);
  files.collectUncommitted(now + 1);
  expect(existsSync(path)).toBe(false);
  expect(repo.plugins.records("nativeObject")).toHaveLength(32);
}, 30000);

it("keeps the whole installed bundle on a 501-file rejection and after reopening SQLite", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source, executors: ["codex"] });
  f.plugins.toggle(f.name, true);
  const before = f.plugins.list();
  const entries = f.repo.library();
  f.version("2.0.0");
  for (let i = 0; i < 501; i++) writeFileSync(join(f.source, `asset-${i}`), "");
  await expect(f.plugins.update(f.name)).rejects.toThrow(/size limits/);
  const next = f.reopen();
  expect(next.plugins.list()).toEqual(before);
  expect(next.repo.library()).toEqual(entries);
  expect(next.repo.libraryEntryRevision(entries[0]!.id, 1)).toEqual(entries[0]!.resource);
  expect(readFileSync(next.asset, "utf8")).toBe("1.0.0");
});

it.each(["beforeOwner", "ownerWritten", "copyInterrupted", "volumeStaged", "volumeRevision"] as const)(
  "checks ownership before recovering interrupted scratch at %s",
  async (point) => {
    const f = fixture();
    await f.plugins.install({ source: f.source });
    f.version("2.0.0");
    f.interrupt(point);
    const library = join(f.dataDir, "library");
    const staging =
      point === "volumeRevision"
        ? join(library, "skills", ".ramulus-plugin-staging")
        : point === "volumeStaged"
          ? join(library, "plugin-objects", "bundle", ".ramulus-plugin-staging")
          : join(library, "plugin-objects", ".staging");
    const names = readdirSync(staging);
    expect(names).toHaveLength(1);
    const dir = join(staging, names[0]!);
    const { skillStore, asset } = f.reopen();
    expect(existsSync(dir)).toBe(true);
    const files = new PluginFiles(skillStore);
    files.collectScratch(Date.now() + 2 * 86400000);
    expect(existsSync(dir)).toBe(point === "beforeOwner");
    expect(readFileSync(asset, "utf8")).toBe(point === "volumeRevision" ? "2.0.0" : "1.0.0");
  },
  30000,
);

it("only collects expired, abandoned staging directories after a real interrupted copy", async () => {
  const f = fixture();
  const original = (await f.plugins.install({ source: f.source })).installed[0]!;
  f.version("2.0.0");
  f.interrupt("staged");
  const staging = join(f.dataDir, "library", "plugin-objects", ".staging");
  const directories = readdirSync(staging);
  expect(directories).toHaveLength(1);
  const abandoned = join(staging, directories[0]!);
  const { skillStore } = f.reopen();
  expect(existsSync(abandoned)).toBe(true);
  const active = `.revision-${process.pid}-a1B2c3`;
  mkdirSync(join(staging, active));
  writeFileSync(join(staging, active, ".owner"), active);
  const unknown = join(staging, directories[0]!.replace(".stage-", ".revision-"));
  mkdirSync(unknown);
  writeFileSync(join(unknown, ".owner"), "foreign");
  const files = new PluginFiles(skillStore);
  files.collectScratch(Date.now() + 2 * 86400000);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(join(staging, active))).toBe(true);
  expect(readFileSync(join(unknown, ".owner"), "utf8")).toBe("foreign");
  expect(readFileSync(join(original.dirPath, "skills", f.skill, "asset.txt"), "utf8")).toBe("1.0.0");
  expect(readFileSync(f.asset, "utf8")).toBe("1.0.0");
}, 30000);

it("refuses to stage through a redirected object store and retains unrelated directories", async () => {
  const f = fixture();
  const objects = join(f.dataDir, "library", "plugin-objects");
  mkdirSync(join(f.dataDir, "library"), { recursive: true });
  symlinkSync(f.source, objects, process.platform === "win32" ? "junction" : "dir");
  await expect(f.plugins.install({ source: f.source })).rejects.toThrow(/link rejected/);
  expect(f.reopen().plugins.list()).toEqual([]);
  expect(existsSync(join(f.source, "bundle"))).toBe(false);
  expect(existsSync(join(f.source, ".staging"))).toBe(false);
});

it("does not replace or remove Skills through a redirected live directory", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  const original = f.plugins.list();
  const external = join(f.dataDir, "separate-skills");
  renameSync(f.skillStore.rootDir, external);
  symlinkSync(external, f.skillStore.rootDir, process.platform === "win32" ? "junction" : "dir");
  f.version("1.1.0");
  await expect(f.plugins.update(f.name)).rejects.toThrow(/link rejected/);
  expect(f.plugins.list()).toEqual(original);
  expect(readFileSync(join(external, f.skill, "asset.txt"), "utf8")).toBe("1.0.0");
  expect(readdirSync(external)).toEqual([f.skill]);
});

it("refuses a replaced parent even when the immutable Skill still has the expected bytes", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  const digest = f.repo.plugins.skillRevision(f.repo.library()[0]!.id, 1)!;
  const files = new PluginFiles(f.skillStore);
  const parent = dirname(files.skillObject(digest, f.skill));
  const external = join(f.dataDir, "separate-object");
  renameSync(parent, external);
  symlinkSync(external, parent, process.platform === "win32" ? "junction" : "dir");
  const dest = join(f.dataDir, "other", f.skill);
  expect(() => files.copyRevision(f.skill, digest, dest)).toThrow(/link rejected/);
  expect(existsSync(dest)).toBe(false);
  expect(readFileSync(join(external, f.skill, "asset.txt"), "utf8")).toBe("1.0.0");
});

it("restores the active skill and emits no updates if the database transaction fails", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  const before = f.plugins.list();
  const entries = f.repo.library();
  const listener = vi.fn();
  f.repo.subscribe(listener);
  f.version("1.1.0");
  f.db.exec("CREATE TRIGGER fail_update BEFORE INSERT ON library_entries BEGIN SELECT RAISE(ABORT,'test abort'); END");
  await expect(f.plugins.update(f.name)).rejects.toThrow("test abort");
  expect(listener).not.toHaveBeenCalled();
  const next = f.reopen();
  expect(next.plugins.list()).toEqual(before);
  expect(next.repo.library()).toEqual(entries);
  expect(readFileSync(next.asset, "utf8")).toBe("1.0.0");
});

it("refuses replacement over locally changed assets", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  writeFileSync(f.asset, "mine");
  f.version("1.1.0");
  await expect(f.plugins.update(f.name)).rejects.toThrow(/changed|conflict/i);
  expect(readFileSync(f.asset, "utf8")).toBe("mine");
  expect(f.plugins.list()[0]?.version).toBe("1.0.0");
  expect(existsSync(f.asset)).toBe(true);
});

it("repairs a missing Skill object only from an identical projection", async () => {
  const f = fixture();
  const installed = (await f.plugins.install({ source: f.source })).installed[0]!;
  const id = installed.entryIds[0]!;
  const hash = f.repo.plugins.skillRevision(id, 1)!;
  const path = new PluginFiles(f.skillStore).skillObject(hash, f.skill);
  rmSync(path, { recursive: true });
  const healthy = f.reopen();
  expect(healthy.plugins.list()).toEqual([installed]);
  expect(readFileSync(join(path, "asset.txt"), "utf8")).toBe("1.0.0");
  rmSync(path, { recursive: true });
  writeFileSync(f.asset, "my local edits");
  const broken = f.reopen();
  expect(broken.plugins.list()[0]).toMatchObject({ disabled: true, delivery: "needsAttention", generation: 2 });
  expect(broken.repo.libraryEntry(id)?.disabled).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(() => broken.plugins.toggle(f.name, false)).toThrow();
  expect(readFileSync(f.asset, "utf8")).toBe("my local edits");
  expect(f.reopen().plugins.list()[0]?.generation).toBe(2);
});

it.each(["bundle", "skill"])("pauses only the damaged %s and permits a disabled same-source repair", async (kind) => {
  const f = fixture();
  const installed = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed[0]!;
  const initial = f.repo.library()[0]!;
  const path =
    kind === "bundle"
      ? join(installed.dirPath, "skills", f.skill)
      : new PluginFiles(f.skillStore).skillObject(f.repo.plugins.skillRevision(initial.id, 1)!, f.skill);
  const otherSource = join(f.dataDir, "second");
  mkdirSync(join(otherSource, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(otherSource, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "other-tool", version: "1.0.0" }),
  );
  const otherSkill = join(otherSource, "skills", "independent");
  mkdirSync(otherSkill, { recursive: true });
  writeFileSync(join(otherSkill, "SKILL.md"), "---\nname: independent\ndescription: Separate\n---\n# Unrelated\n");
  const [other] = (await f.plugins.install({ source: otherSource })).installed;
  const unaffected = f.repo.libraryEntry(other!.entryIds[0]!)!;
  const damaged = join(path, "asset.txt");
  writeFileSync(damaged, "unexpected change");
  const broken = f.reopen();
  expect(broken.plugins.list()).toContainEqual(other);
  expect(broken.repo.libraryEntry(unaffected.id)).toEqual(unaffected);
  expect(broken.plugins.list().find((pkg) => pkg.name === f.name)).toMatchObject({
    disabled: true,
    delivery: "needsAttention",
    generation: 2,
  });
  expect(() => broken.plugins.toggle(f.name, false)).toThrow();
  expect(readFileSync(f.asset, "utf8")).toBe("1.0.0");
  f.version("2.0.0");
  const recovered = await broken.plugins.update(f.name);
  expect(recovered).toMatchObject({ disabled: true, generation: 3, version: "2.0.0" });
  expect(recovered.delivery).toBeUndefined();
  expect(readFileSync(damaged, "utf8")).toBe("unexpected change");
  const current = f.reopen();
  expect(current.repo.libraryEntry(initial.id)).toMatchObject({
    id: initial.id,
    targets: initial.targets,
    disabled: true,
    revision: 2,
  });
  expect(current.repo.libraryEntry(unaffected.id)).toEqual(unaffected);
  expect(readFileSync(current.asset, "utf8")).toBe("2.0.0");
  expect(current.plugins.toggle(f.name, false)).toMatchObject({ disabled: false, generation: 4 });
});

it.each(["beforeRename", "afterRename", "localEdit", "alreadyDisabled"] as const)(
  "repairs a damaged pending delivery at %s without overwriting local changes or clearing pauses",
  async (point) => {
    const f = fixture();
    await f.plugins.install({ source: f.source, executors: ["codex"] });
    const member = f.repo.library()[0]!;
    f.repo.write(() => f.repo.saveLibraryEntry({ ...member, disabled: true }));
    if (point === "alreadyDisabled") f.plugins.toggle(f.name, true);
    f.version("2.0.0");
    vi.spyOn(PluginFiles.prototype, "deliver").mockImplementationOnce((item) => {
      if (point === "afterRename" || point === "alreadyDisabled")
        renameSync(
          f.skillStore.skillDirPath(item.name),
          join(f.skillStore.rootDir, `.previous-${resourceDigest([item.id, item.generation, item.name])}`),
        );
      if (point === "localEdit") writeFileSync(f.asset, "hand edited");
      throw new Error("interrupted");
    });
    const next = await f.plugins.update(f.name);
    expect(next.delivery).toBe("needsAttention");
    const damaged = join(next.dirPath, "skills", f.skill, "asset.txt");
    writeFileSync(damaged, "broken");
    const broken = f.reopen();
    expect(broken.plugins.list()[0]).toMatchObject({ disabled: true, delivery: "needsAttention" });
    expect(readFileSync(f.asset, "utf8")).toBe(point === "localEdit" ? "hand edited" : "1.0.0");
    f.version("3.0.0");
    if (point === "localEdit") {
      await expect(broken.plugins.update(f.name)).rejects.toThrow(/changed locally/);
      expect(readFileSync(f.asset, "utf8")).toBe("hand edited");
      expect(broken.repo.plugins.pendingDeliveries()).toHaveLength(1);
      return;
    }
    const repaired = await broken.plugins.update(f.name);
    expect(repaired).toMatchObject({ version: "3.0.0", disabled: true, entryIds: [member.id] });
    expect(repaired.delivery).toBeUndefined();
    expect(readFileSync(damaged, "utf8")).toBe("broken");
    expect(readFileSync(f.asset, "utf8")).toBe("3.0.0");
    const current = f.reopen();
    current.plugins.toggle(f.name, false);
    expect(current.repo.libraryEntry(member.id)).toMatchObject({ disabled: true, targets: member.targets });
    expect(current.repo.plugins.pendingDeliveries()).toEqual([]);
  },
);

it.each(["bundle", "skill", "paused", "olderHealthy", "manyToggles"] as const)(
  "recovers a verified text Skill as a new revision and preserves current settings after %s damage",
  async (kind) => {
    const f = fixture();
    const first = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed[0]!;
    const id = first.entryIds[0]!;
    if (kind === "olderHealthy") {
      f.version("1.2.0");
      await f.plugins.update(f.name);
    }
    f.version("2.0.0");
    const second = await f.plugins.update(f.name);
    const current = f.repo.libraryEntry(id)!;
    const targets = [{ workspaceId: "w-here", executor: "codex" as const, pinnedRevision: 1 }];
    f.repo.write(() => f.repo.saveLibraryEntry({ ...current, targets, note: "kept", disabled: kind === "paused" }));
    if (kind === "paused") f.plugins.toggle(f.name, true);
    if (kind === "manyToggles") {
      for (let i = 0; i < 52; i++) f.plugins.toggle(f.name, i % 2 === 0);
      const history = f.repo.plugins.deliveredBundles(f.name, f.repo.plugins.bundle(f.name)!.generation);
      expect(history.map((row) => row.record.version)).toEqual(["2.0.0", "1.0.0"]);
    }
    if (kind === "olderHealthy") {
      const middle = f.repo.plugins.deliveredBundles(f.name, second.generation!)[0]!;
      writeFileSync(join(middle.record.dirPath, "skills", f.skill, "asset.txt"), "older damage");
    }
    const path =
      kind === "skill"
        ? new PluginFiles(f.skillStore).skillObject(f.repo.plugins.skillRevision(id, current.revision)!, f.skill)
        : join(second.dirPath, "skills", f.skill);
    const beforeDamage = f.repo.libraryEntry(id)!.revision;
    expect(beforeDamage).toBe(current.revision + (kind === "manyToggles" ? 52 : 0));
    const corrupt = join(path, "asset.txt");
    writeFileSync(corrupt, "damaged bytes");
    const recovered = f.reopen();
    const result = recovered.plugins.list()[0]!;
    expect(result).toMatchObject({
      version: "1.0.0",
      entryIds: [id],
      installedAt: first.installedAt,
      disabled: kind === "paused",
      recovery: "restored",
    });
    expect(result.delivery).toBeUndefined();
    expect(recovered.repo.libraryEntry(id)).toMatchObject({
      revision: beforeDamage + 1,
      note: "kept",
      targets,
      disabled: kind === "paused",
      resource: { text: "# 1.0.0" },
    });
    expect(recovered.repo.libraryEntryRevision(id, current.revision)).toMatchObject({ text: "# 2.0.0" });
    expect(readFileSync(corrupt, "utf8")).toBe("damaged bytes");
    expect(readFileSync(f.asset, "utf8")).toBe("1.0.0");
    const again = f.reopen();
    expect(again.plugins.list()).toEqual([result]);
    if (kind === "paused") {
      again.plugins.toggle(f.name, false);
      expect(again.repo.libraryEntry(id)?.disabled).toBe(true);
    }
    f.version("3.0.0");
    expect((await again.plugins.update(f.name)).recovery).toBeUndefined();
  },
);

it.each(["current", "previous"] as const)(
  "requires explicit repair when the %s generation includes a native command alongside a text Skill",
  async (generation) => {
    const f = fixture();
    const commands = join(f.source, "commands");
    mkdirSync(commands);
    const memo = join(commands, "memo.md");
    if (generation === "previous") writeFileSync(memo, "Old command");
    const [first] = (await f.plugins.install({ source: f.source, executors: ["claude"] })).installed;
    expect(first?.counts.commands).toBe(generation === "previous" ? 1 : 0);
    f.version("2.0.0");
    if (generation === "previous") rmSync(memo);
    else writeFileSync(memo, "Current command");
    const current = await f.plugins.update(f.name);
    expect(current.counts.commands).toBe(generation === "current" ? 1 : 0);
    expect(current.entryIds).toEqual(first?.entryIds);
    writeFileSync(join(current.dirPath, "skills", f.skill, "asset.txt"), "damaged");

    const broken = f.reopen();
    expect(broken.plugins.list()[0]).toMatchObject({
      version: "2.0.0",
      disabled: true,
      recovery: "needsRepair",
      delivery: "needsAttention",
    });
    expect(broken.repo.libraryEntry(current.entryIds[0]!)?.disabled).toBe(true);
    expect(readFileSync(broken.asset, "utf8")).toBe("2.0.0");
    const assets = () => broken.repo.librarySettings().nativeAssets ?? [];
    if (generation === "current")
      expect(assets()).toMatchObject([{ name: `${f.name}/memo`, text: "Current command", disabled: true }]);
    else expect(assets()).toEqual([]);

    const repaired = await broken.plugins.update(f.name);
    expect(repaired.disabled).toBe(true);
    expect(repaired.recovery).toBeUndefined();
    expect(assets().some((asset) => !asset.disabled)).toBe(false);
    broken.plugins.toggle(f.name, false);
    if (generation === "current") expect(assets()).toMatchObject([{ name: `${f.name}/memo`, disabled: false }]);
    else expect(assets()).toEqual([]);
  },
);

it.each(["drift", "invalidPin", "widerInvocation", "code", "removed", "repeat"] as const)(
  "quarantines instead of widening recovery after %s",
  async (kind) => {
    const f = fixture();
    if (kind === "code") writeFileSync(join(f.source, "skills", f.skill, "code.js"), "export default 1");
    await f.plugins.install({ source: f.source });
    if (kind === "removed") f.plugins.remove(f.name);
    f.version("2.0.0");
    if (kind === "widerInvocation") {
      const md = join(f.source, "skills", f.skill, "SKILL.md");
      writeFileSync(
        md,
        readFileSync(md, "utf8").replace("description:", "disable-model-invocation: true\ndescription:"),
      );
    }
    const next =
      kind === "removed"
        ? (await f.plugins.install({ source: f.source })).installed[0]!
        : await f.plugins.update(f.name);
    const id = next.entryIds[0]!;
    const entry = f.repo.libraryEntry(id)!;
    if (kind === "invalidPin")
      f.repo.write(() =>
        f.repo.saveLibraryEntry({
          ...entry,
          targets: [{ executor: "codex", workspaceId: null, pinnedRevision: 99 }],
        }),
      );
    if (kind === "drift") writeFileSync(f.asset, "edited");
    writeFileSync(join(next.dirPath, "skills", f.skill, "asset.txt"), "damaged");
    if (kind === "repeat") {
      const restored = f.reopen().plugins.list()[0]!;
      expect(restored.recovery).toBe("restored");
      writeFileSync(join(restored.dirPath, "skills", f.skill, "asset.txt"), "damaged again");
    }
    const broken = f.reopen();
    expect(broken.plugins.list()[0]).toMatchObject({
      disabled: true,
      recovery: "needsRepair",
      delivery: "needsAttention",
    });
    expect(broken.repo.libraryEntry(id)?.disabled).toBe(true);
    if (kind === "drift") expect(readFileSync(f.asset, "utf8")).toBe("edited");
  },
);

it.each(["bundle", "skill", "afterRecovery"] as const)(
  "repairs the original release in place after %s damage while preserving the damaged bytes",
  async (kind) => {
    const f = fixture();
    let installed = (await f.plugins.install({ source: f.source })).installed[0]!;
    if (kind === "afterRecovery") {
      f.version("2.0.0");
      installed = await f.plugins.update(f.name);
    }
    const id = installed.entryIds[0]!;
    const dir =
      kind === "skill"
        ? new PluginFiles(f.skillStore).skillObject(f.repo.plugins.skillRevision(id, 1)!, f.skill)
        : installed.dirPath;
    const rel = kind === "skill" ? "asset.txt" : join("skills", f.skill, "asset.txt");
    writeFileSync(join(dir, rel), "damaged");
    const broken = f.reopen();
    const before = broken.plugins.list()[0]!;
    expect(before.recovery).toBe(kind === "afterRecovery" ? "restored" : "needsRepair");
    const other = join(f.dataDir, "other");
    cpSync(f.source, other, { recursive: true });
    await expect(broken.plugins.install({ source: other, replaceExisting: true })).rejects.toThrow();
    expect(readFileSync(join(dir, rel), "utf8")).toBe("damaged");
    const repaired = await broken.plugins.update(f.name);
    expect(repaired).toMatchObject({
      version: installed.version,
      disabled: before.disabled,
      entryIds: [id],
      generation: before.generation! + 1,
    });
    expect(repaired.recovery).toBeUndefined();
    expect(repaired.delivery).toBeUndefined();
    expect(readFileSync(join(dir, rel), "utf8")).toBe(installed.version);
    const parent = dirname(dir);
    const saved = readdirSync(parent).filter((name) => name.startsWith(".damaged-"));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(parent, saved[0]!, basename(dir), rel), "utf8")).toBe("damaged");
    expect(f.reopen().plugins.list()).toEqual([repaired]);
  },
);

it("rejects a concurrent stale activation and a replacement from another source", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  f.version("1.1.0");
  const outcomes = await Promise.allSettled([f.plugins.update(f.name), f.plugins.update(f.name)]);
  expect(outcomes.map((out) => out.status).sort()).toEqual(["fulfilled", "rejected"]);
  const other = join(f.dataDir, "other");
  cpSync(f.source, other, { recursive: true });
  await expect(f.plugins.install({ source: other, replaceExisting: true })).rejects.toThrow(/source conflict/);
  const next = f.reopen();
  expect(next.plugins.list()).toMatchObject([{ source: f.source, generation: 2, version: "1.1.0" }]);
  expect(next.repo.library()).toMatchObject([{ revision: 2 }]);
});

it.each(["beforeRename", "afterRename", "afterCopy", "localEdit"] as const)(
  "reconciles a committed delivery interrupted at %s",
  async (point) => {
    const f = fixture();
    await f.plugins.install({ source: f.source });
    f.version("2.0.0");
    const deliver = PluginFiles.prototype.deliver;
    vi.spyOn(PluginFiles.prototype, "deliver").mockImplementationOnce(function (this: PluginFiles, item) {
      if (point === "afterRename")
        renameSync(
          f.skillStore.skillDirPath(item.name),
          join(f.skillStore.rootDir, `.previous-${resourceDigest([item.id, item.generation, item.name])}`),
        );
      if (point === "afterCopy") deliver.call(this, item);
      if (point === "localEdit") writeFileSync(f.asset, "hand edited");
      throw new Error("interrupted");
    });
    expect(await f.plugins.update(f.name)).toMatchObject({
      generation: 2,
      version: "2.0.0",
      delivery: "needsAttention",
    });
    const next = f.reopen();
    expect(next.plugins.list()[0]?.delivery).toBe(point === "localEdit" ? "needsAttention" : undefined);
    expect(readFileSync(next.asset, "utf8")).toBe(point === "localEdit" ? "hand edited" : "2.0.0");
    expect(next.repo.library()[0]?.revision).toBe(2);
    expect(next.repo.plugins.pendingDeliveries()).toHaveLength(point === "localEdit" ? 1 : 0);
  },
);

it.each(["update", "remove"] as const)(
  "reports an interrupted Skill delivery after a reviewed %s, including after the package leaves the list",
  async (action) => {
    const f = fixture();
    await f.plugins.install({ source: f.source });
    f.version("2.0.0");
    const input = { name: f.name, action };
    const preview = await f.plugins.review(input);
    expect(preview).not.toHaveProperty("delivery");
    vi.spyOn(PluginFiles.prototype, "deliver").mockImplementationOnce(() => {
      if (action === "remove") writeFileSync(f.asset, "hand edited");
      throw new Error("interrupted");
    });
    const impact = PluginImpact.parse(await f.plugins.review({ ...input, version: preview.version }));
    expect(impact).toMatchObject({ action, version: preview.version, status: "applied", delivery: "needsAttention" });
    expect(f.repo.plugins.pendingDeliveries()).toHaveLength(1);
    expect(f.plugins.list()).toHaveLength(action === "remove" ? 0 : 1);
    const next = f.reopen();
    expect(readFileSync(next.asset, "utf8")).toBe(action === "remove" ? "hand edited" : "2.0.0");
    expect(next.repo.plugins.pendingDeliveries()).toHaveLength(action === "remove" ? 1 : 0);
  },
);

it("changes hook approvals only when needed and never auto-targets new contributions", async () => {
  const f = fixture();
  const hooks = join(f.source, "hooks");
  mkdirSync(hooks);
  function hook(command: string) {
    writeFileSync(join(hooks, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command }] }] } }));
  }
  hook("echo before");
  await f.plugins.install({ source: f.source, executors: ["codex"] });
  const entry = f.repo.library().find((e) => e.resource.kind === "hook")!;
  expect(entry.targets).toEqual([]);
  f.repo.write(() => f.repo.saveLibraryEntry({ ...entry, targets: [{ workspaceId: null, executor: "codex" }] }));
  await f.plugins.update(f.name);
  expect(f.repo.libraryEntry(entry.id)?.targets).toHaveLength(1);
  hook("echo after");
  writeFileSync(join(f.source, ".mcp.json"), JSON.stringify({ sample: { command: "node" } }));
  await f.plugins.install({ source: f.source, replaceExisting: true, executors: ["codex"] });
  expect(f.repo.libraryEntry(entry.id)?.targets).toEqual([]);
  expect(f.repo.library().find((e) => e.resource.kind === "mcp")?.targets).toEqual([]);
});

it("never follows a candidate link and leaves user data intact on rejection or removal", async () => {
  const f = fixture();
  await f.plugins.install({ source: f.source });
  const data = join(f.dataDir, "library", "plugins-data", f.name, "memo");
  writeFileSync(data, "private");
  symlinkSync(data, join(f.source, "nested"));
  await expect(f.plugins.update(f.name)).rejects.toThrow(/link/);
  writeFileSync(f.asset, "modified");
  expect(() => f.plugins.remove(f.name)).toThrow(/Local edits/);
  expect(readFileSync(f.asset, "utf8")).toBe("modified");
  const input = { name: f.name, action: "remove" as const };
  const preview = await f.plugins.review(input);
  expect(preview.changes[0]?.edited).toBe(true);
  await expect(f.plugins.review({ ...input, version: preview.version })).rejects.toMatchObject({
    code: "command_conflict",
  });
  writeFileSync(f.asset, "changed again");
  await expect(f.plugins.review({ ...input, version: preview.version, replaceLocal: true })).rejects.toMatchObject({
    code: "command_conflict",
  });
  expect(readFileSync(f.asset, "utf8")).toBe("changed again");
  const latest = await f.plugins.review(input);
  expect((await f.plugins.review({ ...input, version: latest.version, replaceLocal: true })).status).toBe("applied");
  expect(f.reopen().plugins.list()).toEqual([]);
  expect(existsSync(f.asset)).toBe(false);
  expect(readFileSync(data, "utf8")).toBe("private");
});

function legacyRegistry(f: ReturnType<typeof fixture>, record: LibraryPluginEntry) {
  const legacy = join(f.dataDir, "library", "plugins");
  const dirPath = join(legacy, f.name);
  cpSync(record.dirPath, dirPath, { recursive: true });
  const path = join(legacy, "registry.json");
  const raw = JSON.stringify([{ ...record, generation: undefined, dirPath }]);
  writeFileSync(path, raw);
  f.db.exec(
    "DELETE FROM plugin_deliveries; DELETE FROM plugin_installations; DELETE FROM plugin_generations; DELETE FROM plugin_skill_revisions",
  );
  return { path, raw, dirPath };
}

it("keeps the imported original exact when old asset edits did not change the resource JSON", async () => {
  const f = fixture();
  const [record] = (await f.plugins.install({ source: f.source })).installed;
  const entry = f.repo.library()[0]!;
  // Old Skill resources listed asset paths only. An edit followed by a restore
  // could produce three identical resources despite different revision 2 bytes.
  f.repo.write(() => {
    f.repo.saveLibraryEntry({ ...entry, revision: 2 });
    f.repo.saveLibraryEntry({ ...entry, revision: 3 });
  });
  legacyRegistry(f, record!);
  const migrated = f.reopen();
  const original = migrated.repo.plugins.skillProjection(entry.id, 3);
  expect(original).toBeTruthy();
  expect(migrated.repo.plugins.skillProjection(entry.id, 1)).toBe(original);
  expect(migrated.repo.plugins.skillProjection(entry.id, 2)).toBeNull();
  f.version("2.0.0");
  await migrated.plugins.update(f.name);
  const { repo } = f.reopen();
  expect(repo.plugins.skillProjection(entry.id, 1)).toBe(original);
  expect(repo.plugins.skillProjection(entry.id, 2)).toBeNull();
  expect(repo.plugins.skillProjection(entry.id, 4)).not.toBe(original);
});

it.each(["missing", "edited"])("does not infer legacy Skill bytes across a %s revision", async (history) => {
  const f = fixture();
  const [record] = (await f.plugins.install({ source: f.source })).installed;
  const entry = f.repo.library()[0]!;
  f.repo.write(() => {
    if (history === "edited" && entry.resource.kind === "skill")
      f.repo.saveLibraryEntry({ ...entry, revision: 2, resource: { ...entry.resource, text: "local version" } });
    f.repo.saveLibraryEntry({ ...entry, revision: 3 });
  });
  legacyRegistry(f, record!);
  const { repo } = f.reopen();
  expect(repo.plugins.skillProjection(entry.id, 1)).toBeNull();
  expect(repo.plugins.skillProjection(entry.id, 2)).toBeNull();
  expect(repo.plugins.skillProjection(entry.id, 3)).toBeTruthy();
});

it.each([false, true])(
  "checks legacy profiles by value and preserves their stored shape (edited %s)",
  async (edited) => {
    const f = fixture();
    mkdirSync(join(f.source, "agents"));
    writeFileSync(
      join(f.source, "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Review tests\nmodel: sonnet\neffort: high\n---\nRead summaries.\n",
    );
    const [record] = (await f.plugins.install({ source: f.source, executors: ["claude"] })).installed;
    const entry = f.repo.library().find((e) => e.resource.kind === "profile")!;
    if (entry.resource.kind !== "profile") throw new Error("Missing profile");
    const { model, effort, ...fields } = entry.resource;
    const resource = { ...fields, model, effort: edited ? "low" : effort };
    f.repo.write(() => f.repo.saveLibraryEntry({ ...entry, resource }));
    legacyRegistry(f, record!);
    const { plugins, repo } = f.reopen();
    expect(repo.libraryEntry(entry.id)).toEqual({ ...entry, resource });
    if (edited) {
      expect(plugins.list()).toMatchObject([{ delivery: "needsAttention" }]);
      expect(() => plugins.remove(f.name)).toThrow(expect.objectContaining({ code: "command_conflict" }));
      expect(f.reopen().repo.libraryEntry(entry.id)?.resource).toEqual(resource);
      return;
    }
    expect(plugins.list()).toMatchObject([{ generation: 1 }]);
    expect(repo.plugins.bundle(f.name)?.members.find((m) => m.id === entry.id)?.resourceDigest).toEqual(
      resourceDigest(resource),
    );
    f.version("2.0.0");
    await plugins.update(f.name);
    expect(f.reopen().repo.libraryEntry(entry.id)).toMatchObject({ targets: entry.targets, resource });
  },
);

it("imports the read-only legacy registry exactly once and remembers removal", { timeout: 30_000 }, async () => {
  const f = fixture();
  const [record] = (await f.plugins.install({ source: f.source })).installed;
  const id = record!.entryIds[0]!;
  const { path, raw, dirPath } = legacyRegistry(f, record!);
  f.interrupt("migrating");
  const migrated = f.reopen();
  expect(migrated.plugins.list()).toMatchObject([{ entryIds: [id], generation: 1, dirPath }]);
  expect(migrated.repo.plugins.skillRevision(id, 1)).toBeTruthy();
  f.version("2.0.0");
  await migrated.plugins.update(f.name);
  expect(migrated.repo.libraryEntry(id)?.revision).toBe(2);
  migrated.plugins.remove(f.name);
  expect(f.reopen().plugins.list()).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(raw);
  expect(readFileSync(join(dirPath, "skills", f.skill, "asset.txt"), "utf8")).toBe("1.0.0");
});

it("isolates state and preserves its last revision on stale or oversized writes", () => {
  const f = fixture();
  const key = { installation: "test", workspace: "one", subject: "alice", key: "selection" };
  expect(f.repo.write(() => f.repo.plugins.setState(key, 0, "initial"))).toBe(1);
  expect(() => f.repo.write(() => f.repo.plugins.setState(key, 0, "stale"))).toThrow("state_conflict");
  expect(() => f.repo.write(() => f.repo.plugins.setState(key, 1, "a".repeat(10 * 1024 * 1024)))).toThrow(
    "quota_exceeded",
  );
  const next = f.reopen();
  for (const change of [{ workspace: "two" }, { subject: "bob" }, { installation: "other" }]) {
    expect(next.repo.plugins.state({ ...key, ...change })).toBeNull();
  }
  expect(next.repo.plugins.state(key)).toEqual({ revision: 1, value: "initial" });
});

it("previews the same immutable candidate without publishing it and rejects stale settings or changed bytes", async () => {
  const f = fixture();
  const first = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed[0]!;
  const objects = join(f.dataDir, "library", "plugin-objects", "bundle");
  const original = readdirSync(objects);
  const input = { name: f.name, action: "update" as const };
  f.version("2.0.0");
  writeFileSync(join(f.source, ".mcp.json"), JSON.stringify({ fresh: { command: "node" } }));
  const preview = await f.plugins.review(input);
  expect(preview.changes).toMatchObject([{ action: "update" }, { id: null, action: "add", targets: [] }]);
  expect(JSON.stringify(preview)).not.toContain(f.dataDir);
  expect(readdirSync(objects)).toEqual(original);
  expect((await f.plugins.review(input)).version).toEqual(preview.version);
  const entry = f.repo.library()[0]!;
  f.repo.write(() => f.repo.saveLibraryEntry({ ...entry, note: "keep this note" }));
  await expect(f.plugins.review({ ...input, version: preview.version })).rejects.toMatchObject({
    code: "command_conflict",
  });
  const afterEdit = await f.plugins.review(input);
  writeFileSync(join(f.source, "skills", f.skill, "asset.txt"), "different bytes");
  await expect(f.plugins.review({ ...input, version: afterEdit.version })).rejects.toMatchObject({
    code: "command_conflict",
  });
  expect(f.plugins.list()).toEqual([first]);
  expect(readdirSync(objects)).toEqual(original);
  const current = await f.plugins.review(input);
  expect((await f.plugins.review({ ...input, version: current.version })).status).toBe("applied");
  const next = f.reopen();
  expect(readFileSync(next.asset, "utf8")).toBe("different bytes");
  expect(next.repo.libraryEntry(entry.id)?.note).toBe("keep this note");
  expect(next.repo.library().find((e) => e.resource.kind === "mcp")?.targets).toEqual([]);
  expect((await next.plugins.review(input)).status).toBe("unchanged");
  await expect(next.plugins.review({ ...input, version: current.version })).rejects.toMatchObject({
    code: "command_conflict",
  });
});

it("requires new approval when a bundle changes behind an unchanged hook command", async () => {
  const f = fixture();
  const hooks = join(f.source, "hooks");
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "node tool.js" }] }] } }),
  );
  const tool = join(f.source, "tool.js");
  writeFileSync(tool, "// first");
  await f.plugins.install({ source: f.source });
  const entry = f.repo.library().find((e) => e.resource.kind === "hook")!;
  f.repo.write(() => f.repo.saveLibraryEntry({ ...entry, targets: [{ executor: "codex", workspaceId: null }] }));
  writeFileSync(tool, "// second");
  const input = { name: f.name, action: "update" as const };
  const preview = await f.plugins.review(input);
  expect(preview.changes.find((c) => c.kind === "hook")).toMatchObject({ approvalReset: true, targets: [] });
  expect(f.repo.libraryEntry(entry.id)?.targets).toHaveLength(1);
  await f.plugins.review({ ...input, version: preview.version });
  expect(f.reopen().repo.libraryEntry(entry.id)?.targets).toEqual([]);
});

it("migrates only previously active entries when an operator resumes a disabled legacy bundle", async () => {
  const f = fixture();
  const second = join(f.source, "skills", "another-skill");
  mkdirSync(second);
  writeFileSync(join(second, "SKILL.md"), "---\nname: another-skill\ndescription: Second\n---\n\nKeep paused.\n");
  const [record] = (await f.plugins.install({ source: f.source, executors: ["codex"] })).installed;
  const entries = f.repo.library();
  const active = entries.find((e) => e.resource.name === f.skill)!;
  const inactive = entries.find((e) => e.id !== active.id)!;
  const legacy = join(f.dataDir, "library", "plugins");
  const dirPath = join(legacy, f.name);
  cpSync(record!.dirPath, dirPath, { recursive: true });
  const original = JSON.stringify([{ ...record, generation: undefined, dirPath, disabled: true, paused: [active.id] }]);
  writeFileSync(join(legacy, "registry.json"), original);
  f.repo.write(() => {
    for (const entry of entries) f.repo.saveLibraryEntry({ ...entry, disabled: true });
  });
  f.db.exec(
    "DELETE FROM plugin_deliveries; DELETE FROM plugin_installations; DELETE FROM plugin_generations; DELETE FROM plugin_skill_revisions",
  );
  const migrated = f.reopen();
  expect(migrated.plugins.list()[0]).not.toHaveProperty("paused");
  const op = { name: f.name, action: "enable" as const };
  const review = await migrated.plugins.review(op);
  expect(review.changes.find((c) => c.id === inactive.id)?.action).toBe("keep");
  expect(review.changes.find((c) => c.id === active.id)?.action).toBe("enable");
  await migrated.plugins.review({ ...op, version: review.version });
  f.version("2.0.0");
  await migrated.plugins.update(f.name);
  const next = f.reopen();
  expect(next.repo.libraryEntry(active.id)?.disabled).toBe(false);
  expect(next.repo.libraryEntry(inactive.id)?.disabled).toBe(true);
  expect(readFileSync(join(legacy, "registry.json"), "utf8")).toEqual(original);
});
