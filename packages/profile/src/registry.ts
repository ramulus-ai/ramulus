// Built-in self-contained Skill, Profile, and Suite catalog loaded directly from portable
// directories under the unified root `builtins/` directory (with optional programmatic registration).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ProfilePackage, SkillPackage, SuitePackage } from "@ramulus/core";
import { resolveBuiltinsDir } from "./builtins-dir.ts";
import { loadProfileDirectory, loadSkillDirectory, loadSuiteDirectory } from "./loader.ts";

export class ProfileCatalog {
  private readonly skills = new Map<string, SkillPackage>();
  private readonly profiles = new Map<string, ProfilePackage>();
  private readonly suites = new Map<string, SuitePackage>();
  private cachedSkills: readonly SkillPackage[] | null = null;
  private cachedProfiles: readonly ProfilePackage[] | null = null;
  private cachedSuites: readonly SuitePackage[] | null = null;
  private loadedBuiltins = false;

  private readonly explicitBuiltinsDir: string | undefined;
  private resolvedBuiltinsDir: string | null = null;

  constructor(builtinsDir?: string) {
    this.explicitBuiltinsDir = builtinsDir;
  }

  getBuiltinsDir(): string {
    this.resolvedBuiltinsDir ??= this.explicitBuiltinsDir ?? resolveBuiltinsDir();
    return this.resolvedBuiltinsDir;
  }

  ensureLoaded(): void {
    if (this.loadedBuiltins) return;
    this.loadedBuiltins = true;
    const builtinsDir = this.getBuiltinsDir();
    const listSubdirs = (parent: string): string[] =>
      readdirSync(parent, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

    const skillsDir = join(builtinsDir, "skills");
    if (existsSync(skillsDir)) {
      for (const name of listSubdirs(skillsDir)) {
        const { pkg } = loadSkillDirectory(join(skillsDir, name), "builtin");
        if (pkg) this.skills.set(pkg.name, pkg);
      }
    } else if (!this.explicitBuiltinsDir) {
      console.warn(`[ramulus/profile] Built-in catalog directory missing expected skills/ at ${builtinsDir}`);
    }
    const profilesDir = join(builtinsDir, "profiles");
    if (existsSync(profilesDir)) {
      for (const name of listSubdirs(profilesDir)) {
        const { pkg } = loadProfileDirectory(join(profilesDir, name), "builtin");
        if (pkg) this.profiles.set(pkg.name, pkg);
      }
    }
    const suitesDir = join(builtinsDir, "suites");
    if (existsSync(suitesDir)) {
      const knownStandalone = new Set(this.profiles.keys());
      for (const name of listSubdirs(suitesDir)) {
        const { pkg } = loadSuiteDirectory(join(suitesDir, name), "builtin", {
          knownProfileNames: knownStandalone,
        });
        if (pkg) {
          this.suites.set(pkg.name, pkg);
        }
      }
    }
    this.cachedSkills = null;
    this.cachedProfiles = null;
    this.cachedSuites = null;
  }

  registerSkill(pkg: SkillPackage): void {
    this.ensureLoaded();
    this.skills.set(pkg.name, pkg);
    this.cachedSkills = null;
  }

  registerProfile(pkg: ProfilePackage): void {
    this.ensureLoaded();
    this.profiles.set(pkg.name, pkg);
    this.cachedProfiles = null;
  }

  registerSuite(pkg: SuitePackage): void {
    this.ensureLoaded();
    this.suites.set(pkg.name, pkg);
    this.cachedSuites = null;
  }

  listSkills(): SkillPackage[] {
    this.ensureLoaded();
    this.cachedSkills ??= [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [...this.cachedSkills];
  }

  getSkill(name: string): SkillPackage | null {
    this.ensureLoaded();
    return this.skills.get(name) ?? null;
  }

  listProfiles(): ProfilePackage[] {
    this.ensureLoaded();
    this.cachedProfiles ??= [...this.profiles.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [...this.cachedProfiles];
  }

  getProfile(name: string, suiteName?: string | null): ProfilePackage | null {
    this.ensureLoaded();
    if (suiteName) {
      const suite = this.suites.get(suiteName);
      const fromSuite = suite?.profiles.find((p) => p.name === name);
      if (fromSuite) return fromSuite;
    }
    const standalone = this.profiles.get(name);
    if (standalone) return standalone;
    // Fallback lookup for suite-local roles when queried without suiteName.
    for (const suite of this.suites.values()) {
      const hit = suite.profiles.find((p) => p.name === name);
      if (hit) return hit;
    }
    return null;
  }

  listSuites(): SuitePackage[] {
    this.ensureLoaded();
    this.cachedSuites ??= [...this.suites.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [...this.cachedSuites];
  }

  getSuite(name: string): SuitePackage | null {
    this.ensureLoaded();
    return this.suites.get(name) ?? null;
  }
}

export const defaultProfileCatalog = new ProfileCatalog();
