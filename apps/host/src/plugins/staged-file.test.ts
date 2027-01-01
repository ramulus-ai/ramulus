import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { allowsStagedSource } from "./source-policy.ts";
import { applyStagedEdit, stagedPluginFile } from "./staged-file.ts";

const homes: string[] = [];
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { force: true, recursive: true });
});
function repo() {
  const root = mkdtempSync(join(tmpdir(), "selected-file-"));
  homes.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const add = (path: string, text: string | Buffer) => {
    writeFileSync(join(root, path), text);
    git("add", "--", path);
  };
  const signal = new AbortController().signal;
  const read = (path: string, write = false) => stagedPluginFile(root, path, { text: true, diff: true, write }, signal);
  return { root, git, add, read, signal };
}

it.runIf(process.platform === "darwin")(
  "limits reads to a single regular staged source and rejects unsafe paths, large objects, links and binary contents",
  async () => {
    const { root, add, read, git } = repo();
    for (const p of [
      "../b.ts",
      "env/secrets.ts",
      ".git/config",
      "keys/key.ts",
      "x.pem",
      "dir/.env.ts",
      "id_rsa.txt",
      "a\u202etxt.ts",
      "node_modules/mod/index.ts",
    ])
      expect(allowsStagedSource(p)).toBe(false);
    add("secret.ts", "public\n");
    await expect(read("secret.ts")).rejects.toMatchObject({ code: "permission_denied" });
    add("large.ts", "x".repeat(70000));
    await expect(read("large.ts")).rejects.toBeDefined();
    add("binary.ts", Buffer.from([0, 1, 2]));
    await expect(read("binary.ts")).rejects.toBeDefined();
    add("code.ts", "api_key = 'dummy_for_test'\n");
    await expect(read("code.ts")).rejects.toBeDefined();
    symlinkSync("code.ts", join(root, "link.ts"));
    git("add", "--", "link.ts");
    await expect(read("link.ts")).rejects.toBeDefined();
    add("src.ts", "unchanged\nold\n");
    git("commit", "-qm", "fixture");
    add("src.ts", "unchanged\nnew\n");
    const result = await read("src.ts");
    expect(result.diff).toContain("-old\n+new");
    expect(result.diff).not.toContain("unchanged");
    const minimal = await stagedPluginFile(root, "src.ts", { text: false, diff: true }, new AbortController().signal);
    expect(minimal.text).toBeUndefined();
    expect(minimal.diff).toEqual("@@ -2 +2 @@\n-old\n+new\n");
    add("code.ts", "api_key = 'changed_in_fixture'\n");
    await expect(
      stagedPluginFile(root, "code.ts", { text: false, diff: true }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "permission_denied" });
    add("src.ts", "token\u0007\n");
    await expect(read("src.ts")).rejects.toMatchObject({ code: "permission_denied" });
  },
);

it.runIf(process.platform === "darwin")(
  "refuses a replacement with identical contents and rolls back an interrupted final decision",
  async () => {
    const { root, add, read, signal } = repo();
    mkdirSync(join(root, "src"));
    const path = "src/a.ts",
      file = join(root, path);
    add(path, "original\n");
    const snapshot = await read(path, true);
    const patch = { path, version: snapshot.version, before: "original\n", after: "approved\n" };
    let didPrepare = false;
    await expect(
      applyStagedEdit(
        root,
        patch,
        true,
        () => {
          if (readdirSync(join(root, "src")).some((n) => n.startsWith(".ramulus-tmp-"))) {
            didPrepare = true;
            throw Error("revoked");
          }
        },
        signal,
      ),
    ).rejects.toThrow("revoked");
    expect(didPrepare).toBe(true);
    expect(readdirSync(join(root, "src"))).toEqual(["a.ts"]);
    expect(readFileSync(file, "utf8")).toBe(patch.before);
    await expect(
      applyStagedEdit(
        root,
        patch,
        true,
        () => {
          if (readdirSync(join(root, "src")).some((n) => n.startsWith(".ramulus-tmp-"))) add("other.ts", "new\n");
        },
        signal,
      ),
    ).rejects.toMatchObject({ code: "scope_changed" });
    expect(readFileSync(file, "utf8")).toBe(patch.before);
    unlinkSync(file);
    writeFileSync(file, patch.before);
    await expect(applyStagedEdit(root, patch, true, () => {}, signal)).rejects.toMatchObject({ code: "scope_changed" });
    linkSync(file, join(root, "alias.ts"));
    await expect(read(path, true)).rejects.toMatchObject({ code: "scope_changed" });
    expect(existsSync(file)).toBe(true);
  },
);

it
  .runIf(process.platform === "darwin")
  .each(["apply", "replaced", "other-index", "branch", "locked", "revoked", "cancelled"])(
  "stages only the previously approved blob with no clean filters or hooks (%s)",
  async (scenario) => {
    const { root, git, add, read, signal } = repo();
    const path = "a file.ts";
    add(path, "base\n");
    git("commit", "-qm", "base");
    const before = "reviewed\n",
      after = "approved\n";
    add(path, before);
    add("other.ts", "also staged\n");
    writeFileSync(join(root, "other.ts"), "not staged\n");
    const selected = await read(path, true);
    const plan = await applyStagedEdit(
      root,
      { path, before, after, version: selected.version },
      true,
      () => {},
      signal,
      true,
    );
    expect(plan).toMatchObject({
      head: git("rev-parse", "HEAD").trim(),
      branch: git("branch", "--show-current").trim(),
    });
    expect(git("show", `:${path}`)).toBe(before);
    if (scenario === "replaced") {
      unlinkSync(join(root, path));
      writeFileSync(join(root, path), after);
    }
    if (scenario === "other-index") add("later.ts", "later\n");
    if (scenario === "branch") git("checkout", "-qb", "new-branch");
    const lock = join(root, ".git", "index.lock");
    if (scenario === "locked") writeFileSync(lock, "owned by another writer");
    writeFileSync(join(root, ".gitattributes"), "*.ts filter=check\n");
    git("config", "filter.check.clean", "touch filter-ran && cat");
    const hook = join(root, ".git", "hooks", "post-index-change");
    writeFileSync(hook, "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
    const index = join(root, ".git", "index");
    const saved = readFileSync(index);
    const call = () =>
      plan!.apply(
        () => {
          if (scenario === "revoked" && existsSync(lock)) throw Error("revoked");
        },
        scenario === "cancelled" ? AbortSignal.abort() : signal,
      );
    if (scenario === "apply") {
      await call();
      expect(git("show", `:${path}`)).toBe(after);
      await expect(call()).rejects.toThrow();
    } else {
      await expect(call()).rejects.toThrow();
      expect(readFileSync(index)).toEqual(saved);
    }
    expect(git("show", ":other.ts")).toBe("also staged\n");
    expect(readFileSync(join(root, "other.ts"), "utf8")).toBe("not staged\n");
    expect(existsSync(join(root, "filter-ran"))).toBe(false);
    expect(existsSync(join(root, "hook-ran"))).toBe(false);
    if (scenario === "locked") expect(readFileSync(lock, "utf8")).toBe("owned by another writer");
    else expect(existsSync(lock)).toBe(false);
    expect(readdirSync(join(root, ".git")).some((name) => name.startsWith("ramulus-stage-"))).toBe(false);
  },
  15000,
);
