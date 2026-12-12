// Stable Node.js binary path classification and canonicalization across macOS, Linux, and Windows.
// Prevents generated shims and long-lived supervisors from pinning ephemeral versioned install paths
// (Homebrew Cellar, pnpm nodejs/<ver>, nvm, fnm, mise, asdf, Volta, Scoop, Nix) that break on Node/dylib updates.
import { accessSync, constants, statSync } from "node:fs";

const VERSIONED_NODE_PATTERNS: readonly RegExp[] = [
  // Homebrew Cellar on macOS (ARM64/Intel) and Linuxbrew
  /(?:^|\/)Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/i,
  // pnpm managed Node (macOS/Linux/Windows)
  /(?:^|[/\\])pnpm[/\\]nodejs[/\\][^/\\]+[/\\](?:bin[/\\])?node(?:\.exe)?$/i,
  // nvm (POSIX & nvm-windows)
  /(?:^|\/)\.nvm\/versions\/node\/[^/]+\/bin\/node$/i,
  /(?:^|[/\\])nvm[/\\]v?\d+\.\d+\.\d+[^/\\]*[/\\]node\.exe$/i,
  // fnm
  /(?:^|[/\\])fnm[/\\]node-versions[/\\][^/\\]+[/\\]installation[/\\](?:bin[/\\])?node(?:\.exe)?$/i,
  // mise / rtx
  /(?:^|[/\\])(?:mise|rtx)[/\\]installs[/\\]node[/\\][^/\\]+[/\\](?:bin[/\\])?node(?:\.exe)?$/i,
  // asdf
  /(?:^|\/)\.asdf\/installs\/nodejs\/[^/]+\/bin\/node$/i,
  // nodenv
  /(?:^|\/)\.nodenv\/versions\/[^/]+\/bin\/node$/i,
  // Volta internal image store
  /(?:^|[/\\])\.?volta[/\\]tools[/\\]image[/\\]node[/\\][^/\\]+[/\\](?:bin[/\\])?node(?:\.exe)?$/i,
  // Scoop versioned nodejs app dir on Windows (excluding `current`)
  /(?:^|[/\\])scoop[/\\]apps[/\\]nodejs(?:-[^/\\]+)?[/\\](?!current[/\\])[^/\\]+[/\\]node\.exe$/i,
  // `n` version manager
  /(?:^|\/)n\/versions\/node\/[^/]+\/bin\/node$/i,
  // Nix store derivations
  /^\/nix\/store\/[^/]+-nodejs[^/]*\/bin\/node$/i,
];

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Returns `true` when `filePath` points into a version-pinned Node installation directory. */
export function isVersionedNodePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  return VERSIONED_NODE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Returns deterministic stable (non-versioned) symlink candidates corresponding to a versioned
 * Node install path, ordered from most preferred to fallback.
 */
export function stableNodeSymlinkCandidates(filePath: string): string[] {
  const trimmed = filePath.trim();
  if (!trimmed) return [];

  // Homebrew Cellar: `<prefix>/Cellar/node/<ver>/bin/node` -> `<prefix>/bin/node`, `<prefix>/opt/node/bin/node`
  // or `<prefix>/Cellar/node@22/<ver>/bin/node` -> `<prefix>/opt/node@22/bin/node`, `<prefix>/bin/node`
  const brew = /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (brew?.[1] && brew[2]) {
    const prefix = brew[1];
    const formula = brew[2];
    if (formula.includes("@")) {
      return [`${prefix}/opt/${formula}/bin/node`, `${prefix}/bin/node`];
    }
    return [`${prefix}/bin/node`, `${prefix}/opt/${formula}/bin/node`];
  }

  // pnpm managed Node: `<root>/pnpm/nodejs/<ver>/bin/node` -> `<root>/pnpm/node` (Windows: `<root>\pnpm\node.exe`)
  const pnpmPosix = /^(.+\/pnpm)\/nodejs\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (pnpmPosix?.[1]) {
    return [`${pnpmPosix[1]}/node`];
  }
  const pnpmWin = /^(.+[/\\]pnpm)[/\\]nodejs[/\\][^/\\]+[/\\]node\.exe$/i.exec(trimmed);
  if (pnpmWin?.[1]) {
    const sep = trimmed.includes("\\") ? "\\" : "/";
    return [`${pnpmWin[1]}${sep}node.exe`];
  }

  // Volta: `<root>/tools/image/node/<ver>/bin/node` -> `<root>/bin/node` (Windows: `<root>\bin\node.exe`)
  const voltaPosix = /^(.+)\/tools\/image\/node\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (voltaPosix?.[1]) {
    return [`${voltaPosix[1]}/bin/node`];
  }
  const voltaWin = /^(.+)[/\\]tools[/\\]image[/\\]node[/\\][^/\\]+[/\\]node\.exe$/i.exec(trimmed);
  if (voltaWin?.[1]) {
    const sep = trimmed.includes("\\") ? "\\" : "/";
    return [`${voltaWin[1]}${sep}bin${sep}node.exe`];
  }

  // mise / rtx: `<root>/installs/node/<ver>/bin/node` -> `<root>/shims/node`
  const misePosix = /^(.+)\/installs\/node\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (misePosix?.[1]) {
    return [`${misePosix[1]}/shims/node`];
  }
  const miseWin = /^(.+)[/\\]installs[/\\]node[/\\][^/\\]+[/\\]node\.exe$/i.exec(trimmed);
  if (miseWin?.[1]) {
    const sep = trimmed.includes("\\") ? "\\" : "/";
    return [`${miseWin[1]}${sep}shims${sep}node.exe`];
  }

  // asdf: `<root>/installs/nodejs/<ver>/bin/node` -> `<root>/shims/node`
  const asdf = /^(.+)\/installs\/nodejs\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (asdf?.[1]) {
    return [`${asdf[1]}/shims/node`];
  }

  // nodenv: `<root>/versions/<ver>/bin/node` -> `<root>/shims/node`
  const nodenv = /^(.+\/\.nodenv)\/versions\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (nodenv?.[1]) {
    return [`${nodenv[1]}/shims/node`];
  }

  // nvm: `<root>/versions/node/<ver>/bin/node` -> `<root>/current/bin/node` (when present)
  const nvm = /^(.+\/\.nvm)\/versions\/node\/[^/]+\/bin\/node$/i.exec(trimmed);
  if (nvm?.[1]) {
    return [`${nvm[1]}/current/bin/node`];
  }

  // fnm: `<root>/node-versions/<ver>/installation/bin/node` -> `<root>/aliases/default/bin/node`
  const fnm = /^(.+)\/node-versions\/[^/]+\/installation\/bin\/node$/i.exec(trimmed);
  if (fnm?.[1]) {
    return [`${fnm[1]}/aliases/default/bin/node`];
  }

  // Scoop Windows: `<root>\scoop\apps\nodejs\<ver>\node.exe` -> `<root>\scoop\apps\nodejs\current\node.exe`
  const scoop = /^(.+[/\\]scoop[/\\]apps[/\\]nodejs(?:-[^/\\]+)?)[/\\](?!current[/\\])[^/\\]+[/\\]node\.exe$/i.exec(
    trimmed,
  );
  if (scoop?.[1]) {
    const sep = trimmed.includes("\\") ? "\\" : "/";
    return [`${scoop[1]}${sep}current${sep}node.exe`];
  }

  return [];
}

/**
 * Rewrites a version-pinned Node binary path to its stable unversioned symlink when that
 * symlink exists and is executable; otherwise returns `rawPath` unchanged.
 */
export function canonicalizeNodeExecutable(
  rawPath: string,
  options?: {
    platform?: NodeJS.Platform;
    isExecutable?: (candidate: string) => boolean;
  },
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !isVersionedNodePath(trimmed)) return trimmed;
  const platform = options?.platform ?? process.platform;
  const check = options?.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform));
  for (const candidate of stableNodeSymlinkCandidates(trimmed)) {
    if (check(candidate)) return candidate;
  }
  return trimmed;
}
