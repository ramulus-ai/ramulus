// Compare the notices inside native packages against the verified Web build. iOS may re-encode
// property lists, so compare their contents and check the extension independently.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseNightlyVersionCode } from "../src/build-metadata.ts";
import {
  checkAppleCode,
  checkMobilePluginAssets,
  createMobileCodeCheck,
  mobilePluginPolicy,
  mobileWebCode,
  pluginPolicyFile,
} from "./plugin-distribution.ts";

const mobile = resolve(import.meta.dirname, "..");
const { values, positionals: targets } = parseArgs({
  allowPositionals: true,
  options: { "store-apk": { type: "boolean" }, "web-dir": { type: "string" }, "nightly-version": { type: "string" } },
});
const storeApk = values["store-apk"];
const nightlyVersion = values["nightly-version"];
if (nightlyVersion !== undefined) parseNightlyVersionCode(nightlyVersion);
const dist = resolve(values["web-dir"] ?? join(mobile, "dist"));
assert(targets.length, "Expected one or more .app, .apk or .aab paths");

function plist(file) {
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
}

// Check the packaged executable Web payload, including lazy modules and
// WebAssembly, against the build the release job actually reviewed. Native
// identifiers are independent of public/ and cannot be set by the Web app.
for (const path of targets) {
  const app = resolve(path);
  const apple = app.endsWith(".app");
  const bundle = app.endsWith(".aab");
  assert(apple || app.endsWith(".apk") || bundle, `Unexpected package ${path}`);
  const direct = !apple && !bundle && !storeApk;
  assert(!nightlyVersion || direct, "Nightly remote views require a direct Android APK");
  const nativeId = apple ? "app-store" : direct ? "apk" : "play";
  const prefix = apple ? "" : bundle ? "base/assets/" : "assets/";
  const readZip = (name) => {
    assert(!/[?*[\]]/.test(name), "Unexpected wildcard in package path");
    return execFileSync("unzip", ["-p", app, name], { maxBuffer: 64 * 1024 * 1024 });
  };
  const readPublic = (name) => (apple ? readFileSync(join(app, "public", name)) : readZip(`${prefix}public/${name}`));
  const entries = apple
    ? readdirSync(app, { recursive: true })
    : execFileSync("unzip", ["-Z1", app], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
        .split("\n")
        .filter(Boolean);
  assert.equal(new Set(entries).size, entries.length, "Duplicate package members");
  checkMobilePluginAssets(entries);
  if (!apple) {
    const native = entries.filter((name) =>
      bundle
        ? /^[^/]+\/(?:manifest\/AndroidManifest\.xml|dex\/[^/]+\.dex)$/.test(name)
        : /^(?:AndroidManifest\.xml|[^/]+\.dex)$/.test(name),
    );
    assert(
      native.some((s) => s.endsWith(".dex")) && native.some((s) => s.endsWith("AndroidManifest.xml")),
      "Missing Android package inputs",
    );
    const nativeCode = createMobileCodeCheck(direct, "native");
    for (const file of native) nativeCode.scan(readZip(file), file);
    nativeCode.finish();
    const channel = JSON.parse(readZip(`${prefix}plugin-channel.json`).toString("utf8"));
    assert.deepEqual(
      channel,
      { distributionId: nativeId, policyVersion: 1, ...(nightlyVersion ? { channel: "nightly" } : {}) },
      "Wrong native Android distribution",
    );
  } else {
    const info = plist(join(app, "Info.plist"));
    assert.equal(info.RamulusPluginDistribution, nativeId, "Wrong native Apple distribution");
  }
  const receipt = readPublic(pluginPolicyFile);
  assert.deepEqual(
    JSON.parse(receipt.toString("utf8")),
    mobilePluginPolicy(direct, nightlyVersion),
    "Wrong Web distribution",
  );
  assert(
    receipt.equals(readFileSync(join(dist, pluginPolicyFile))),
    "Web distribution differs from the supplied build",
  );
  const packaged = entries
    .filter((name) => name.startsWith(`${prefix}public/`))
    .map((name) => name.slice(prefix.length + "public/".length));
  const expected = new Set(readdirSync(dist, { recursive: true }).filter((name) => mobileWebCode.test(name)));
  assert(expected.has("index.html") && [...expected].some((n) => n.endsWith(".js")), "Missing web build scripts");
  const webCode = createMobileCodeCheck(direct, "web", nightlyVersion);
  for (const file of packaged.filter((name) => mobileWebCode.test(name))) {
    const bytes = readPublic(file);
    if ((file === "cordova.js" || file === "cordova_plugins.js") && bytes.length === 0) continue;
    assert(expected.delete(file), `Unexpected packaged Web code ${file}`);
    assert(bytes.equals(readFileSync(join(dist, file))), `Packaged Web code differs from the build in ${file}`);
    webCode.scan(bytes, file);
  }
  webCode.finish();
  assert.equal(expected.size, 0, `Missing packaged Web code: ${[...expected].slice(0, 5).join(", ")}`);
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
      checkAppleCode(bundle, info.CFBundleExecutable);
      assert(!("ITSAppUsesNonExemptEncryption" in info), "Leave export classification to App Store Connect");
    }
  }
  for (const file of [
    "LICENSE",
    "computer-LICENSE.md",
    "THIRD_PARTY_NOTICES.md",
    "TRADEMARKS.md",
    "dependencies.txt",
  ]) {
    const name = `legal/${file}`;
    const data = readPublic(name);
    assert(data.length && data.equals(readFileSync(join(dist, name))), `Invalid ${name} in ${path}`);
  }
  console.log(
    `Verified ${nativeId} plugin policy, native and Web code, notices${apple ? " and privacy manifests" : ""} in ${path}`,
  );
}
