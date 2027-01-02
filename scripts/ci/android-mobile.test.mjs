import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { discoverAndroidWebViewSocket, mobileInvitationLink } from "../accept-mobile.ts";

const nightly = "dev.ramulus.mobile.nightly";
const debug = `${nightly}.debug`;

test("Android acceptance uses the dedicated invite scheme only for Nightly packages", () => {
  for (const appId of [nightly, debug]) {
    assert.equal(mobileInvitationLink("android", appId, "ramulus-invite:example"), "ramulus-nightly://invite#example");
  }
  for (const appId of ["dev.ramulus.mobile", "dev.ramulus.mobile.debug", `${nightly}.custom`, undefined]) {
    assert.equal(mobileInvitationLink("android", appId, "example"), "ramulus://invite#example");
  }
  assert.equal(mobileInvitationLink("ios", nightly, "ramulus-invite:example"), "ramulus://invite#example");
});

test("an explicit Android target never falls back to another package's WebView", (t) => {
  const pids = t.mock.method(childProcess, "spawnSync", (_, args) => {
    assert.deepEqual(args, ["-s", "device", "shell", "pidof", debug]);
    return { status: 0, stdout: "123\n" };
  });
  let sockets = "@webview_devtools_remote_456\n";
  const inventory = t.mock.method(childProcess, "execFileSync", () => sockets);
  syncBuiltinESMExports();
  t.after(() => {
    pids.mock.restore();
    inventory.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => discoverAndroidWebViewSocket("adb", "device", debug), /No Android Debug WebView CDP socket/);
  sockets += "@webview_devtools_remote_123\n";
  assert.equal(discoverAndroidWebViewSocket("adb", "device", debug).pid, "123");
});
