import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mobilePluginBuild, mobilePluginPolicy } from "../scripts/plugin-distribution.ts";

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

describe("mobile plugin channels", () => {
  it.each([false, true])("pairs the web and Android policies for direct delivery %s", (direct) => {
    const mode = direct ? "direct" : "store";
    const id = direct ? "apk" : "play";
    const native = JSON.parse(read(`android/app/src/${mode}/assets/plugin-channel.json`));
    const web = mobilePluginPolicy(direct);
    expect(web.updates).toBe(mode);
    expect(web.profiles.find((channel) => channel.distributionId === id)).toMatchObject(native);
    expect(web.profiles.map((profile) => profile.distributionId)).toEqual(
      direct ? ["apk"] : ["play", "app-store", "testflight"],
    );
    expect(mobilePluginBuild(direct)).toEqual({
      __RAMULUS_DIRECT_APK__: String(direct),
      __RAMULUS_STORE_BUILD__: String(!direct),
    });
    for (const channel of web.profiles) {
      expect(channel.compiledFeatures).toEqual(["builtin"]);
      expect(channel.capabilities).toEqual(["workspace.changes.read"]);
    }
  });
  it("uses one Apple store policy for both distribution stages", () => {
    const apple = read("ios/App/App/Info.plist");
    expect(apple).toMatch(/<key>RamulusPluginDistribution<\/key>\s*<string>app-store<\/string>/);
    const [, store, test] = mobilePluginPolicy(false).profiles;
    expect({ ...store, distributionId: "testflight" }).toEqual(test);
  });
});
