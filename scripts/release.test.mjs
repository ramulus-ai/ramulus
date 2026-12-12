import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyReleaseSignatures } from "../apps/desktop/scripts/verify-release-signatures.mjs";
import { distributionNotices } from "./distribution-notices.mjs";
import { verifyBundle, webDigest } from "./release.mjs";
import { releaseVersion } from "./release-version.mjs";

test("only stable and numbered beta releases share the Desktop version grammar", () => {
  assert.equal(releaseVersion("v1.20.0"), "1.20.0");
  assert.equal(releaseVersion("v0.0.1-beta.0"), "0.0.1-beta.0");
  for (const tag of ["v01.0.0", "v1.0.0-beta.01", "v1.0", "mobile-v1.0.0", "../v1.0.0"]) {
    assert.throws(() => releaseVersion(tag));
  }
});

function desktopArtifacts(t, platform, arch, extensions) {
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = "1.2.3-beta.4";
  for (const ext of extensions) writeFileSync(join(dir, `Ramulus-${version}-${platform}-${arch}.${ext}`), "fixture");
  return { dir, version, platform, arch };
}

test("both macOS archives must contain a valid Developer ID app from the configured team and a stapled ticket", (t) => {
  const target = { ...desktopArtifacts(t, "mac", "arm64", ["zip", "dmg"]), teamId: "ABCDE12345" };
  const checks = [];
  let failAt;
  let mount;
  const verify = () =>
    verifyReleaseSignatures(target, (command, args) => {
      if (command === "/usr/bin/ditto") {
        mkdirSync(join(args.at(-1), "Ramulus.app"), { recursive: true });
      } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
        assert.ok(args.includes("-readonly"));
        mount = args.at(-2);
        mkdirSync(join(mount, "Ramulus.app"));
      } else {
        checks.push([command, ...args]);
        if (checks.length === failAt) throw new Error("Invalid ticket or signature");
      }
    });
  verify();
  for (const [index, dir] of [
    [0, "zip"],
    [3, "image"],
  ]) {
    const app = join(mount, "..", dir, "Ramulus.app");
    assert.deepEqual(checks[index], ["/usr/bin/codesign", "--verify", "--deep", "--strict", app]);
    assert.match(checks[index + 1][2], /-R=identifier "dev\.ramulus\.desktop".*100\.6\.1\.13.*"ABCDE12345"/);
    assert.deepEqual(checks[index + 2], ["/usr/bin/xcrun", "stapler", "validate", app]);
  }
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  assert.equal(existsSync(mount), false);
  for (failAt of [1, 2, 3, 4, 5, 6]) {
    checks.length = 0;
    assert.throws(verify, /Invalid ticket or signature/);
    if (failAt > 3) assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  }
  target.teamId = "";
  assert.throws(verify, /APPLE_TEAM_ID/);
});

test("Windows requires valid Authenticode signatures from the approved certificate on the installer and app", (t) => {
  const target = { ...desktopArtifacts(t, "win", "x64", ["exe"]), winSignerSha256: "ab".repeat(32) };
  const valid = { status: "Valid", type: "Authenticode", sha256: "AB".repeat(32) };
  const other = { ...valid, sha256: "CD".repeat(32) };
  const verify = (installer, app) =>
    verifyReleaseSignatures(target, (command, args, env) => {
      assert.equal(command, "pwsh");
      assert.match(args.at(-1), /Get-AuthenticodeSignature -LiteralPath/);
      assert.match(args.at(-1), /GetCertHashString\(.*::SHA256\)/);
      return JSON.stringify(env.RAMULUS_SIGNATURE_PATH.endsWith(join("win-unpacked", "Ramulus.exe")) ? app : installer);
    });
  verify(valid, valid);
  assert.throws(() => verify({ ...valid, status: "HashMismatch" }, valid), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, status: "NotSigned" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, type: "Catalog" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, sha256: null }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, other), /different signing certificates/);
  assert.throws(() => verify(other, other), /Unexpected Windows signing certificate/);
  for (const winSignerSha256 of [undefined, "", "ab".repeat(20), "xy".repeat(32)]) {
    assert.throws(() => verifyReleaseSignatures({ ...target, winSignerSha256 }), /WIN_SIGNER_SHA256/);
  }
  writeFileSync(join(target.dir, "unverified.exe"), "fixture");
  assert.throws(() => verify(valid, valid), /Expected one/);
});

test("Web delivery binds the archive, directory, shell and annotated source tag", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, "apps/web/dist");
  mkdirSync(join(source, "assets"), { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-m", "fixture");
  const revision = git("rev-parse", "HEAD");
  const tag = "v1.2.3-beta.4";
  git("tag", "-a", tag, "-m", "Fixture");
  const version = releaseVersion(tag);
  const build = { id: "one", assets: ["/assets/app.js"], release: { version } };
  writeFileSync(join(source, "sw.js"), `const build = ${JSON.stringify(build)};`);
  writeFileSync(join(source, "assets/app.js"), "fixture");
  const dir = join(cwd, "handoff");
  const bundle = () =>
    execFileSync(process.execPath, [fileURLToPath(new URL("./release.mjs", import.meta.url)), "bundle", dir], {
      cwd,
      stdio: "pipe",
      env: { ...process.env, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: tag, RAMULUS_RELEASE_VERSION: version },
    });
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="old">');
  assert.throws(bundle, /must match/);
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="one">');
  assert.throws(bundle, /ENOENT.*legal/);
  distributionNotices("web", source);
  bundle();
  assert.throws(() => verifyBundle(dir, tag, "wrong"), /source revision/);
  assert.throws(() => verifyBundle(dir, "v1.2.3", revision), /source revision/);
  assert.equal(verifyBundle(dir, tag, revision), webDigest(source));
  const receipt = join(dir, "ramulus-release.json");
  const record = JSON.parse(readFileSync(receipt, "utf8"));
  rmSync(join(dir, "web"), { recursive: true });
  writeFileSync(receipt, JSON.stringify({ ...record, digest: "wrong" }));
  assert.throws(() => verifyBundle(dir, tag, revision), /Extracted/);
  writeFileSync(join(dir, "Ramulus-web.tar.gz"), "wrong");
  assert.throws(() => verifyBundle(dir, tag, revision), /checksum/);
});
