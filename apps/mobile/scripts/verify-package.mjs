// Compare the notices inside native packages against the verified Web build. iOS may re-encode
// property lists, so compare their contents and check the extension independently.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { mobilePluginPolicy, pluginPolicyFile } from "./plugin-distribution.ts";

const mobile = resolve(import.meta.dirname, "..");
const { values, positionals: targets } = parseArgs({
  allowPositionals: true,
  options: { "store-apk": { type: "boolean" }, "web-dir": { type: "string" } },
});
const storeApk = values["store-apk"];
const dist = resolve(values["web-dir"] ?? join(mobile, "dist"));
assert(targets.length, "Expected one or more .app, .apk or .aab paths");

function plist(file) {
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
}

const blockedStoreMarkers = [
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "RamulusApkUpdate",
  "RamulusFrontend",
  "ramulus.mobile.nightlyPrefetch",
  "-android.apk",
  "/api/plugins/model-review",
  "plugin.model.send",
  "/api/plugins/automations",
  "plugin.automation.approve",
  "plugin.automation.revoke",
  "schedule-success-v1",
  "/api/plugins/turn-hooks",
  "plugin.hook.approve",
  "plugin.hook.revoke",
  "turn-end-v1",
  "/api/plugins/pull-target",
  "/api/plugins/pull-review",
  "/api/plugins/task-review",
  "/api/plugins/selection-review",
  "/api/plugins/sources/",
  "/api/plugins/drafts",
  "/api/plugins/proposals",
  "/api/plugins/activity",
  "/editing",
  "runTrace",
  "/api/library/plugins/change",
  "/api/library/plugins/market",
  "/api/library/plugins/install",
  "/api/library/plugins/probe",
  "plugin.pull.create",
  "plugin.task.start",
  "plugin.patch.apply",
  "plugin.data.delete",
  "plugin.safeMode",
  "plugin.rollback",
  "plugin.pin",
  "plugin.enable",
  "plugin.disable",
  "plugin.uninstall",
  "plugin.permission.revoke",
  "plugin.operation.run",
  "plugin.tool.access",
  "plugin.sync",
  "plugin.service.start",
  "plugin.service.stop",
  "plugin.draft.import",
  "plugin.draft.delete",
  "plugin.draft.cancel",
  "plugin.draft.retry",
  "plugin.draft.fork",
  "plugin.draft.checkpoint",
  "plugin.preview.start",
  "plugin.preview.stop",
  "plugin.draft.create",
  "plugin.propose",
  "plugin.prepare",
  "plugin.activate",
  "plugin.keep",
  "plugin.host.trust",
  "/api/plugins/text-trial",
  "quickjs-wasm-v1",
  "defineRecipe(",
  "defineAction(",
  "quickjs-emscripten-core",
  "@jitl/quickjs-wasmfile-release-sync",
];
function checkStoreFile(bytes, file) {
  for (const marker of blockedStoreMarkers)
    assert(
      !bytes.includes(marker) && !bytes.includes(Buffer.from(marker, "utf16le")),
      `Disallowed store marker ${marker} in ${file}`,
    );
}
// Check the packaged executable Web payload, including lazy modules and
// WebAssembly, against the build the release job actually reviewed. Native
// identifiers are independent of public/ and cannot be set by the Web app.
const webCode = /\.(?:html?|[cm]?js|wasm)$/i;
for (const path of targets) {
  const app = resolve(path);
  const apple = app.endsWith(".app");
  const bundle = app.endsWith(".aab");
  assert(apple || app.endsWith(".apk") || bundle, `Unexpected package ${path}`);
  const direct = !apple && !bundle && !storeApk;
  const nativeId = apple ? "app-store" : direct ? "apk" : "play";
  const prefix = bundle ? "base/assets/" : "assets/";
  const readZip = (name) => {
    assert(!/[?*[\]]/.test(name), "Unexpected wildcard in package path");
    return execFileSync("unzip", ["-p", app, name], { maxBuffer: 64 * 1024 * 1024 });
  };
  const readPublic = (name) => (apple ? readFileSync(join(app, "public", name)) : readZip(`${prefix}public/${name}`));
  const entries = apple
    ? []
    : execFileSync("unzip", ["-Z1", app], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
        .split("\n")
        .filter(Boolean);
  assert.equal(new Set(entries).size, entries.length, "Duplicate package members");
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
    const required = new Set(["RamulusApkUpdate", "RamulusFrontend"]);
    for (const file of native) {
      const bytes = readZip(file);
      if (!direct) checkStoreFile(bytes, file);
      else if (file.endsWith(".dex"))
        for (const marker of required) if (bytes.includes(marker)) required.delete(marker);
    }
    if (direct) assert.equal(required.size, 0, `Missing direct APK bridge: ${[...required].join(", ")}`);
    const channel = JSON.parse(readZip(`${prefix}plugin-channel.json`).toString("utf8"));
    assert.deepEqual(channel, { distributionId: nativeId, policyVersion: 1 }, "Wrong native Android distribution");
  } else {
    const info = plist(join(app, "Info.plist"));
    assert.equal(info.RamulusPluginDistribution, nativeId, "Wrong native Apple distribution");
  }
  const receipt = readPublic(pluginPolicyFile);
  assert.deepEqual(JSON.parse(receipt.toString("utf8")), mobilePluginPolicy(direct), "Wrong Web distribution");
  assert(
    receipt.equals(readFileSync(join(dist, pluginPolicyFile))),
    "Web distribution differs from the supplied build",
  );
  const packaged = apple
    ? readdirSync(join(app, "public"), { recursive: true })
    : entries
        .filter((name) => name.startsWith(`${prefix}public/`))
        .map((name) => name.slice(prefix.length + "public/".length));
  const expected = new Set(readdirSync(dist, { recursive: true }).filter((name) => webCode.test(name)));
  assert(expected.has("index.html") && [...expected].some((n) => n.endsWith(".js")), "Missing web build scripts");
  for (const file of packaged.filter((name) => webCode.test(name))) {
    const bytes = readPublic(file);
    if ((file === "cordova.js" || file === "cordova_plugins.js") && bytes.length === 0) continue;
    assert(expected.delete(file), `Unexpected packaged Web code ${file}`);
    assert(bytes.equals(readFileSync(join(dist, file))), `Packaged Web code differs from the build in ${file}`);
    if (!direct) checkStoreFile(bytes, file);
  }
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
    `Verified ${nativeId} plugin policy, Web code, notices${apple ? " and privacy manifests" : ""} in ${path}`,
  );
}
