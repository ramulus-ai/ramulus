// Compare the notices inside native packages against the verified Web build. iOS may re-encode
// property lists, so compare their contents and check the extension independently.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const mobile = resolve(import.meta.dirname, "..");
const targets = process.argv.slice(2);
assert(targets.length, "Expected one or more .app, .apk or .aab paths");

function plist(file) {
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
}

for (const path of targets) {
  const app = resolve(path);
  const apple = app.endsWith(".app");
  assert(apple || app.endsWith(".apk") || app.endsWith(".aab"), `Unexpected package ${path}`);
  if (apple) {
    const lock = join(mobile, "ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved");
    const notices = readFileSync(join(app, "public/legal/THIRD_PARTY_NOTICES.md"), "utf8").toLowerCase();
    for (const { identity, state } of JSON.parse(readFileSync(lock, "utf8")).pins) {
      const pin = `${identity} ${state.version ?? state.revision}`;
      assert(notices.includes(pin.toLowerCase()), `Missing Swift package notice for ${pin}`);
    }
    for (const [target, bundle] of [
      ["App", app],
      ["ShareExtension", join(app, "PlugIns/ShareExtension.appex")],
    ]) {
      const privacy = plist(join(bundle, "PrivacyInfo.xcprivacy"));
      assert.deepEqual(privacy, plist(join(mobile, "ios/App", target, "PrivacyInfo.xcprivacy")));
      const info = plist(join(bundle, "Info.plist"));
      assert(!("ITSAppUsesNonExemptEncryption" in info), "Leave export classification to App Store Connect");
    }
  }
  if (app.endsWith(".aab")) {
    // R8 keeps the plugin name for Capacitor. Check the packaged DEX, including secondary files.
    const dex = execFileSync("unzip", ["-p", app, "base/dex/*.dex"], { maxBuffer: 128 * 1024 * 1024 });
    assert(!dex.includes("Ldev/ramulus/mobile/RamulusApkUpdatePlugin;"), "Play bundle contains the direct APK updater");
  }
  const prefix = app.endsWith(".aab") ? "base/assets" : "assets";
  for (const file of [
    "LICENSE",
    "computer-LICENSE.md",
    "THIRD_PARTY_NOTICES.md",
    "TRADEMARKS.md",
    "dependencies.txt",
  ]) {
    const name = `public/legal/${file}`;
    const data = apple
      ? readFileSync(join(app, name))
      : execFileSync("unzip", ["-p", app, `${prefix}/${name}`], { maxBuffer: 16 * 1024 * 1024 });
    assert(data.length && data.equals(readFileSync(join(mobile, "dist/legal", file))), `Invalid ${name} in ${path}`);
  }
  console.log(`Verified bundled notices${apple ? " and privacy manifests" : ""} in ${path}`);
}
