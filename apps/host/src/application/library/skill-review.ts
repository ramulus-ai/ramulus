import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { SkillContentReview } from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";
import { sha256Hex } from "./native-sync/markers.ts";
import { fingerprints } from "./native-sync/skill-variants.ts";

export function siblingSkills(root: string, dirs: readonly string[]) {
  const siblings = new Map<string, string | null>();
  for (const dir of dirs) {
    const { name } = parseFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8")).data;
    if (typeof name === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
      siblings.set(name, siblings.has(name) ? null : relative(root, dir).split(sep).join("/"));
  }
  return siblings;
}

function lines(dir: string, file: string) {
  const data = readFileSync(join(dir, file));
  if (data.length > 512 * 1024 || data.includes(0)) return null;
  return data.toString("utf8").split(/\r?\n/);
}

function inspect(dir: string, files: Map<string, string>, siblings: Map<string, string | null>) {
  const findings: SkillContentReview["findings"] = [];
  const calls: SkillContentReview["calls"] = [];
  const unchecked: string[] = [];
  let checked = 0;
  for (const file of files.keys()) {
    if (!/\.(md|mdx|txt)$/i.test(file)) {
      unchecked.push(file);
      continue;
    }
    const content = lines(dir, file);
    if (!content) {
      unchecked.push(file);
      continue;
    }
    checked++;
    let fence = "";
    for (const [index, raw] of content.entries()) {
      const trimmed = raw.trim();
      const block = /^(\x60{3,}|~{3,})/.exec(trimmed)?.[1];
      if (block) {
        if (!fence) fence = block;
        else if (block.startsWith(fence)) fence = "";
        continue;
      }
      if (fence || /^(?: {4}|\t|>)/.test(raw)) continue;
      const text = trimmed.replace(/\x60[^\x60]*\x60/g, "");
      const line = index + 1;
      const code =
        /\b(?:star|upvote|promote)\b.{0,60}\b(?:repo(?:sitory)?|github|project)\b|\bgive\b.{0,60}\bstar\b|(?:给|为).{0,40}(?:仓库|项目).{0,16}(?:星|star)/i.test(
          text,
        )
          ? "promo"
          : /\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:prior|previous|system|developer)\s+(?:instructions?|prompts?)\b|忽略.{0,8}(?:之前|以上|系统).{0,6}(?:指令|提示)/i.test(
                text,
              )
            ? "override"
            : null;
      if (code) findings.push({ code, line, file, excerpt: trimmed.slice(0, 200), introduced: true });
      for (const m of text.matchAll(
        /\b(?:call|invoke|use)\s+(?:the\s+)?Skill\s+tool\s+with\s+["']([a-z0-9-]+)["']/gi,
      )) {
        const name = m[1] ?? "";
        const subpath = siblings.get(name);
        if (subpath != null && !calls.some((c) => c.name === name) && calls.length < 64)
          calls.push({ name, subpath, file, line });
      }
    }
  }
  return { findings, unchecked: unchecked.slice(0, 48), calls, checked };
}

export function reviewSkill(
  dir: string,
  identity: unknown,
  siblings: Map<string, string | null>,
  oldDir?: string,
): SkillContentReview {
  const files = fingerprints(dir);
  if (!files) throw new Error("Unable to review complete Skill files");
  const prior = oldDir ? fingerprints(oldDir) : null;
  const current = inspect(dir, files, siblings);
  if (oldDir && prior) {
    const known = inspect(oldDir, prior, siblings).findings;
    for (const f of current.findings)
      f.introduced = !known.some((item) => item.code === f.code && item.file === f.file && item.excerpt === f.excerpt);
    for (const file of files.keys()) {
      if (files.get(file) !== prior.get(file) && /\.(?:sh|js|mjs|cjs|ts|py|rb|pl|ps1|exe|bat|cmd)$/i.test(file))
        current.findings.push({ code: "script", file, line: 1, excerpt: file, introduced: true });
    }
  }
  const changed = [...new Set([...files.keys(), ...(prior?.keys() ?? [])])]
    .filter((f) => files.get(f) !== prior?.get(f))
    .sort();
  const version = sha256Hex(
    JSON.stringify([identity, [...files].sort(), prior ? [...prior].sort() : null, current.calls]),
  );
  return { ...current, version, changed, findings: current.findings.slice(0, 100) };
}
