// SemVer 2.0 precedence, including numeric prerelease identifiers and ignored build metadata.
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const numeric = /^\d+$/;

function parseVersion(text: string) {
  if (text.length > 128) return null;
  const match = versionPattern.exec(text);
  if (!match || match[0] !== text) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null;
  return { core: match.slice(1, 4), prerelease };
}

export function isAgentVersion(text: string): boolean {
  return parseVersion(text) !== null;
}

function reportedVersion(output: string) {
  for (const token of output.split(/[\s()]+/)) {
    const version = parseVersion(token.replace(/^v/, ""));
    if (version) return version;
  }
  return null;
}

function compareIdentifiers(left: readonly string[], right: readonly string[]): number {
  for (const [index, a] of left.entries()) {
    const b = right[index];
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNumeric = numeric.test(a);
    const bNumeric = numeric.test(b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric && a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

export function compareAgentVersions(a: string, b: string): number | null {
  const left = reportedVersion(a);
  const right = reportedVersion(b);
  if (!left || !right) return null;
  const core = compareIdentifiers(left.core, right.core);
  if (core) return core;
  if (!left.prerelease.length || !right.prerelease.length) {
    return Number(!left.prerelease.length) - Number(!right.prerelease.length);
  }
  return compareIdentifiers(left.prerelease, right.prerelease);
}
