import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buildSkillRouterDescription, SKILL_ROUTER_NAME } from "@ramulus/agents";
import type { LibrarySkill, NativeSyncProblem } from "@ramulus/core";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { sha256Hex } from "./markers.ts";
import type { NativePluginSkills } from "./plugin-skills.ts";
import { nativeSkillHash, writeNativeSkill } from "./skill-swap.ts";

type Item = { entryId: string | null; resource: LibrarySkill; revision: number; isLive: boolean };
interface Options {
  repo: CommandStore;
  plugins: NativePluginSkills;
  executor: string;
  root: string;
  now: number;
  delivery: "copy" | "link";
  stub: "command" | "skill" | null;
  previous: NativeAppliedRecord[];
  problems: NativeSyncProblem[];
  materialize: (item: Item) => string;
  legacyHash: (path: string) => string;
  ownedLink: (path: string) => boolean;
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function fileHash(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || s.size > 4 * 1024 * 1024) throw Error("Unexpected router file");
  return sha256Hex(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
}

function matches(path: string, prev: NativeAppliedRecord, legacyHash: Options["legacyHash"]) {
  try {
    if (prev.meta?.router) return nativeSkillHash(path) === prev.hash;
    // Pre-migration slash stubs had only the file hash or a directory
    // hash that omitted links and empty directories. Check the exact layout.
    if (prev.entryKey.startsWith("cmd:")) return fileHash(path) === prev.hash;
    if (!lstatSync(path).isDirectory()) return false;
    const codex = prev.executor === "codex";
    if (readdirSync(path).sort().join("/") !== (codex ? "SKILL.md/agents" : "SKILL.md")) return false;
    fileHash(join(path, "SKILL.md"));
    if (codex) {
      const agents = join(path, "agents");
      if (!lstatSync(agents).isDirectory() || readdirSync(agents).join("/") !== "openai.yaml") return false;
      fileHash(join(agents, "openai.yaml"));
    }
    return legacyHash(path) === prev.hash;
  } catch {
    return false;
  }
}

function removeEmpty(path: string) {
  try {
    rmdirSync(path);
  } catch {
    /* Leave all untracked children in place. */
  }
}

/** The router is shared by independently updated Skills. Only replace exact
 * receipt matches. A path under the router is never sufficient proof. */
export function syncSkillRouter(options: Options, wanted: Item[]) {
  const { repo, plugins, executor, root, delivery, previous, now, problems, legacyHash } = options;
  const dir = join(root, SKILL_ROUTER_NAME);
  const index = join(dir, "SKILL.md");
  const hidden = join(dir, ".skills");
  const commands = join(dirname(root), "commands");
  const id = (key: string) => `${executor}:skill:${key}`;
  const receipts = new Map(previous.map((r) => [r.entryKey, r]));
  const old = receipts.get(SKILL_ROUTER_NAME);
  if (!old && !previous.length && !wanted.length) return false;
  const plugin = (entryId: string | null) => !!entryId && !!repo.libraryEntry(entryId)?.pluginBundle;
  const problem = (key: string, path: string, entryId: string | null, code: NativeSyncProblem["code"]) => {
    problems.push({
      id: `skill:${executor}:${key}`,
      executor,
      kind: "skill",
      entryId,
      name: key.replace(/^(routed|cmd):/, ""),
      path,
      code,
      detectedAt: now,
      ...(plugin(entryId) ? { pluginSkill: true } : {}),
      message:
        code === "io_error" ? "Skill Router delivery failed. Retry sync." : "Local Skill Router files were preserved.",
    });
    return false;
  };
  const fail = (code: NativeSyncProblem["code"]) => problem(SKILL_ROUTER_NAME, dir, null, code);
  const rootPresent = stat(dir);
  let currentIndex: string | undefined;
  if (rootPresent) {
    if (!old || old.path !== dir) return fail("user_owned_clash");
    if (!rootPresent.isDirectory()) return fail("user_modified");
    try {
      const folder = stat(hidden);
      if (folder && !folder.isDirectory()) return fail("user_modified");
      if (stat(index)) currentIndex = fileHash(index);
      if (old.meta?.router === "index" || old.meta?.router === "pending") {
        if (currentIndex && old.hash !== currentIndex) return fail("user_modified");
      } else {
        // The old aggregate hash omitted symlinks. Only split entries named in
        // the exact, unchanged index and verify each link's native destination.
        if (!currentIndex || legacyHash(dir) !== old.hash) return fail("user_modified");
        const body = readFileSync(index, "utf8");
        for (const name of folder ? readdirSync(hidden) : []) {
          const path = join(hidden, name);
          if (!body.includes(`  Read: \`${join(path, "SKILL.md")}\``)) continue;
          if (lstatSync(path).isSymbolicLink()) {
            const to = basename(resolve(dirname(path), readlinkSync(path)));
            if (
              !options.ownedLink(path) ||
              (to !== name && !(to.startsWith(`${name}@rev-`) && /^\d+$/.test(to.slice(name.length + 5))))
            )
              continue;
          } else if (!stat(path)?.isDirectory() || !stat(join(path, "SKILL.md"))?.isFile()) continue;
          const item = wanted.find((i) => i.resource.name === name);
          if (item?.entryId && plugin(item.entryId) && !plugins.legacyRouterTarget(item.entryId, name, path)) continue;
          const key = `routed:${name}`;
          const hash = nativeSkillHash(path);
          receipts.set(key, {
            id: id(key),
            executor,
            kind: "skill",
            entryKey: key,
            entryId: item?.entryId ?? null,
            path,
            hash,
            syncedAt: old.syncedAt,
            meta: {
              router: "member",
              ...(lstatSync(path).isSymbolicLink() ? { link: resolve(dirname(path), readlinkSync(path)) } : {}),
              ...(item && plugin(item.entryId) && !lstatSync(path).isSymbolicLink() ? { pluginDigest: hash } : {}),
            },
          });
        }
      }
    } catch {
      return fail("user_modified");
    }
  }
  const keep = new Set<string>();
  const replace = (
    key: string,
    path: string,
    entryId: string | null,
    role: "stub" | "member",
    write: (temp: string) => void,
  ) => {
    keep.add(key);
    const prev = receipts.get(key);
    try {
      const present = stat(path);
      if (present && (!prev || prev.path !== path)) return problem(key, path, entryId, "user_owned_clash");
      if (present && prev && !matches(path, prev, legacyHash)) return problem(key, path, entryId, "user_modified");
      writeNativeSkill(
        repo,
        path,
        present && prev ? (backup) => matches(backup, prev, legacyHash) : undefined,
        (temp) => {
          write(temp);
          const hash = nativeSkillHash(temp);
          const receipt: NativeAppliedRecord = {
            id: id(key),
            executor,
            kind: "skill",
            path,
            entryId,
            entryKey: key,
            hash,
            syncedAt: now,
            meta: { router: role },
          };
          if (!present || prev?.hash !== hash) return receipt;
          if (!matches(path, prev, legacyHash)) throw Error("Router target changed");
          repo.saveNativeApplied(receipt);
        },
      );
      return true;
    } catch {
      return problem(key, path, entryId, "io_error");
    }
  };
  const routed: Item[] = [];
  const indexReceipt = (hash = ""): NativeAppliedRecord => ({
    id: id(SKILL_ROUTER_NAME),
    executor,
    kind: "skill",
    entryKey: SKILL_ROUTER_NAME,
    entryId: null,
    path: dir,
    hash,
    syncedAt: now,
    meta: { router: hash ? "index" : "pending" },
  });
  // Persist the split before changing any member. A restart can no longer
  // verify the old aggregate after the first member has moved.
  if (rootPresent && old && !old.meta?.router) {
    repo.write(() => {
      for (const rec of receipts.values()) if (rec.meta?.router === "member") repo.saveNativeApplied(rec);
      repo.saveNativeApplied(indexReceipt(currentIndex));
    });
  }
  if (wanted.length) {
    if (!rootPresent) {
      mkdirSync(dir);
      repo.saveNativeApplied(indexReceipt());
    }
    mkdirSync(hidden, { recursive: true });
  }
  for (const item of wanted) {
    const { entryId, resource: skill, revision } = item;
    const name = skill.name;
    const key = `routed:${name}`;
    const path = join(hidden, name);
    keep.add(key);
    if (entryId && plugin(entryId)) {
      const delivered = plugins.deliver(
        { executor, entryId, revision, name, path, delivery, now, problems, routed: true, root },
        receipts.get(key),
      );
      if (!delivered) continue;
      // Keep the index and command descriptions aligned with the actual member.
      if (delivered.revision === revision) routed.push(item);
      else {
        const previousSkill =
          Number.isSafeInteger(delivered.revision) && repo.libraryEntryRevision(entryId, delivered.revision);
        if (previousSkill && previousSkill.kind === "skill" && previousSkill.name === name)
          routed.push({ ...item, resource: previousSkill, revision: delivered.revision, isLive: false });
        else return fail("io_error");
      }
    } else if (
      replace(key, path, entryId, "member", (temp) => {
        const src = options.materialize(item);
        if (delivery === "link") {
          try {
            symlinkSync(src, temp, process.platform === "win32" ? "junction" : "dir");
            return;
          } catch {
            /* Fall back to a copy. */
          }
        }
        cpSync(src, temp, { recursive: true });
      })
    )
      routed.push(item);
  }

  if (routed.length) {
    const routerDesc = buildSkillRouterDescription(routed.map((e) => e.resource));
    const indexLines = routed.map((e) => {
      const skillPath = join(hidden, e.resource.name, "SKILL.md");
      const codeLine = e.resource.hasCode ? `\n  With code: \`skills.${e.resource.name}(args)\` in \`run_code\`` : "";
      return `- **${e.resource.name}**: ${e.resource.description.replace(/\s+/g, " ").trim()}\n  Read: \`${skillPath}\`${codeLine}`;
    });
    const body = `---\nname: ${SKILL_ROUTER_NAME}\ndescription: ${JSON.stringify(routerDesc)}\n---\n\n# Ramulus Library Skills Index\n\nWhen a task matches one of the skills below, read its \`SKILL.md\` (and any referenced files in its \`references/\` directory) and follow it:\n\n${indexLines.join("\n")}\n`;
    const hash = sha256Hex(body);
    const receipt = indexReceipt(hash);
    if (currentIndex === hash) repo.saveNativeApplied(receipt);
    else {
      if (currentIndex ? fileHash(index) !== currentIndex : stat(index)) return fail("user_modified");
      writeNativeSkill(
        repo,
        index,
        currentIndex ? (backup) => fileHash(backup) === currentIndex : undefined,
        (temp) => {
          writeFileSync(temp, body, { flag: "wx", flush: true });
          return receipt;
        },
      );
    }
  } else {
    if (currentIndex && fileHash(index) === currentIndex) unlinkSync(index);
    if (wanted.length) repo.saveNativeApplied(indexReceipt());
    else if (old) repo.deleteNativeApplied(old.id);
  }

  if (options.stub)
    for (const { entryId, resource: skill } of routed) {
      if (skill.userInvocable === false) continue;
      const command = options.stub === "command";
      const key = command ? `cmd:${skill.name}` : skill.name;
      const dest = command ? join(commands, `${skill.name}.md`) : join(root, skill.name);
      if (command) {
        if (stat(commands) && !lstatSync(commands).isDirectory()) {
          problem(key, dest, entryId, "user_owned_clash");
          continue;
        }
        mkdirSync(commands, { recursive: true });
      }
      const targetMd = join(hidden, skill.name, "SKILL.md");
      const front = [
        ...(!command ? [`name: ${skill.name}`] : []),
        `description: ${JSON.stringify(skill.description)}`,
        "disable-model-invocation: true",
        ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
      ].join("\n");
      replace(key, dest, entryId, "stub", (tmp) => {
        if (command) {
          writeFileSync(
            tmp,
            `---\n${front}\n---\n\nRead \`${targetMd}\` and follow its instructions with arguments: $ARGUMENTS\n`,
          );
        } else {
          mkdirSync(tmp);
          writeFileSync(
            join(tmp, "SKILL.md"),
            `---\n${front}\n---\n\nRead and follow the full skill instructions at \`${targetMd}\`.\n`,
          );
          if (executor === "codex") {
            mkdirSync(join(tmp, "agents"));
            writeFileSync(join(tmp, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
          }
        }
      });
    }

  for (const [key, prev] of receipts) {
    if (key === SKILL_ROUTER_NAME || keep.has(key)) continue;
    const member = prev.meta?.router === "member";
    const command = key.startsWith("cmd:");
    const expected = member
      ? join(hidden, key.slice("routed:".length))
      : command
        ? join(commands, `${key.slice(4)}.md`)
        : join(root, key);
    if (prev.path === expected && (!command || stat(commands)?.isDirectory())) {
      if (prev.meta?.pluginDigest) {
        plugins.withdraw(prev);
        continue;
      }
      if (matches(prev.path, prev, legacyHash)) rmSync(prev.path, { recursive: true });
    }
    repo.deleteNativeApplied(prev.id);
  }
  if (!wanted.length) {
    removeEmpty(hidden);
    removeEmpty(dir);
  }
  // Claude's grant covers the entire subtree. Never grant it over foreign
  // siblings or a failed delivery.
  return (
    routed.length > 0 &&
    routed.length === wanted.length &&
    readdirSync(dir).every((name) => name === "SKILL.md" || name === ".skills") &&
    readdirSync(hidden).every((name) => keep.has(`routed:${name}`))
  );
}
