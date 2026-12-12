import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { releaseVersion } from "../../../scripts/release-version.mjs";

function run(command, args, env = {}) {
  return execFileSync(command, args, { encoding: "utf8", env: { ...process.env, ...env } });
}

function verifyMac(zip, dmg, teamId, execute) {
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "")) throw new Error("Invalid APPLE_TEAM_ID");
  // Apple TN3127, Developer ID Application. Apply the identifier only to the outer app.
  const requirement = [
    'identifier "dev.ramulus.desktop"',
    "anchor apple generic",
    "certificate 1[field.1.2.840.113635.100.6.2.6]",
    "certificate leaf[field.1.2.840.113635.100.6.1.13]",
    `certificate leaf[subject.OU] = "${teamId}"`,
  ].join(" and ");
  function verifyApp(directory) {
    const app = join(directory, "Ramulus.app");
    if (!lstatSync(app).isDirectory()) throw new Error(`Expected application bundle at ${app}`);
    execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    execute("/usr/bin/codesign", ["--verify", `-R=${requirement}`, app]);
    execute("/usr/bin/xcrun", ["stapler", "validate", app]);
  }

  const root = mkdtempSync(join(tmpdir(), "ramulus-signatures-"));
  const extracted = join(root, "zip");
  const image = join(root, "image");
  let mounted = false;
  try {
    mkdirSync(image);
    execute("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    verifyApp(extracted);
    execute("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", image, dmg]);
    mounted = true;
    verifyApp(image);
  } finally {
    if (mounted) execute("/usr/bin/hdiutil", ["detach", image]);
    rmSync(root, { recursive: true, force: true });
  }
}

function windowsSigner(path, execute) {
  const probe = `
    $ErrorActionPreference = 'Stop'
    $signature = Get-AuthenticodeSignature -LiteralPath $env:RAMULUS_SIGNATURE_PATH
    $certificate = $signature.SignerCertificate
    [pscustomobject]@{
      status = [string]$signature.Status
      type = [string]$signature.SignatureType
      sha256 = if ($certificate) { $certificate.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256) }
    } | ConvertTo-Json -Compress
  `;
  const result = execute("pwsh", ["-NoProfile", "-NonInteractive", "-Command", probe], {
    RAMULUS_SIGNATURE_PATH: path,
  });
  const { status, type, sha256 } = JSON.parse(result);
  if (status !== "Valid" || type !== "Authenticode" || !/^[0-9A-F]{64}$/i.test(sha256 ?? "")) {
    throw new Error(`Invalid Authenticode signature on ${path} (${status})`);
  }
  return sha256.toUpperCase();
}

export function verifyReleaseSignatures({ dir, version, platform, arch, teamId, winSignerSha256 }, execute = run) {
  releaseVersion(`v${version}`);
  function artifact(extension) {
    const matches = readdirSync(dir).filter((name) => name.endsWith(extension));
    const [name] = matches;
    if (matches.length !== 1 || !name.startsWith(`Ramulus-${version}-`) || !name.endsWith(`-${arch}${extension}`)) {
      throw new Error(`Expected one Ramulus ${version} ${arch} ${extension} in ${dir}`);
    }
    const path = join(dir, name);
    const file = lstatSync(path);
    if (!file.isFile() || !file.size) throw new Error(`Invalid release artifact ${path}`);
    return path;
  }
  if (platform === "mac" && (arch === "arm64" || arch === "x64")) {
    verifyMac(artifact(".zip"), artifact(".dmg"), teamId, execute);
  } else if (platform === "win" && arch === "x64") {
    if (!/^[0-9A-F]{64}$/i.test(winSignerSha256 ?? "")) throw new Error("Invalid WIN_SIGNER_SHA256");
    const installer = windowsSigner(artifact(".exe"), execute);
    const app = windowsSigner(join(dir, "win-unpacked", "Ramulus.exe"), execute);
    if (installer !== app) throw new Error("Windows installer and application use different signing certificates");
    if (installer !== winSignerSha256.toUpperCase()) throw new Error("Unexpected Windows signing certificate");
  } else {
    throw new Error(`Unexpected signing target ${platform}-${arch}`);
  }
}

if (import.meta.main) {
  const [platform, arch] = process.argv.slice(2);
  verifyReleaseSignatures({
    dir: resolve(import.meta.dirname, "../dist"),
    version: process.env.RAMULUS_RELEASE_VERSION,
    platform,
    arch,
    teamId: process.env.APPLE_TEAM_ID,
    winSignerSha256: process.env.WIN_SIGNER_SHA256,
  });
  console.log(`Verified ${platform}-${arch} release signatures.`);
}
