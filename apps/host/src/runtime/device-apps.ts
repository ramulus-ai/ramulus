import { constants } from "node:fs";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeAppId, NativeApps, type NativeDeviceAction, type NativeResult } from "@ramulus/core";
import { androidSdkRoot } from "./android-sdk.ts";
import { nativeRun } from "./native-tools.ts";

type Env = NodeJS.ProcessEnv;
type AppAction = Pick<Extract<NativeDeviceAction, { kind: "app" }>, "appId" | "operation">;
type State = NativeResult["state"];
type Command = (args: string[]) => Promise<Buffer>;

type Info = NonNullable<NativeApps["details"]>[number];

function list(rows: Info[]) {
  const valid = new Map(rows.filter(({ id }) => NativeAppId.safeParse(id).success).map((row) => [row.id, row]));
  const details = [...valid.values()].filter((row) => row.label || row.version);
  return NativeApps.parse({ apps: [...valid.keys()].sort(), ...(details.length ? { details } : {}) });
}

function display(value: unknown, max: number) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) return;
  const text = value.trim();
  if (text && text !== "null" && text.length <= max) return text;
}

// Read all launcher labels in one optional call. Never pass component paths,
// UIDs or unrelated packages back to the client. Resource-only labels may be absent.
function launcherLabels(data: Buffer) {
  const labels = new Map<string, string>();
  for (const activity of data
    .toString()
    .split(/^\s*Activity #\d+:\s*$/m)
    .slice(1)) {
    const app = activity.split(/^[ \t]*ApplicationInfo:\s*$/m)[1];
    const id = app?.match(/^\s*packageName=(\S+)\s*$/m)?.[1];
    const label = display(app?.match(/^\s*labelRes=\S+ nonLocalizedLabel=(.+?) icon=\S+/m)?.[1], 120);
    if (id && label) labels.set(id, label);
  }
  return labels;
}

export async function androidApps(run: Command, details = false): Promise<NativeApps> {
  const args = ["shell", "pm", "list", "packages", "-3", "--user", "current"];
  let data: Buffer;
  if (details) {
    const response = await run([...args, "--show-versioncode"]).catch(() => null);
    if (!response || /^Error:/m.test(response.toString())) return androidApps(run);
    data = response;
  } else data = await run(args);
  const lines = data.toString().split(/\r?\n/).filter(Boolean);
  if (lines.some((line) => !line.startsWith("package:"))) throw new Error("unavailable");
  const labels =
    details && lines.length
      ? await run([
          "shell",
          "cmd",
          "package",
          "query-activities",
          "--user",
          "current",
          "-a",
          "android.intent.action.MAIN",
          "-c",
          "android.intent.category.LAUNCHER",
        ]).then(launcherLabels, () => undefined)
      : undefined;
  return list(
    lines.map((line) => {
      const [, id = "", version] = /^package:(\S+)(?: versionCode:(\d{1,20}))?$/.exec(line) ?? [];
      const label = labels?.get(id);
      return { id, ...(version ? { version } : {}), ...(label ? { label } : {}) };
    }),
  );
}

export async function simulatorApps(env: Env, run: Command, udid: string, signal?: AbortSignal) {
  const plist = await run(["listapps", udid]);
  const data = await nativeRun(env, "/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
    stdin: plist,
    signal,
    limit: 4 * 1024 * 1024,
  });
  const apps: Record<string, Record<string, unknown>> = JSON.parse(data.toString());
  return list(
    Object.entries(apps).flatMap(([id, app]) => {
      if (app?.ApplicationType !== "User") return [];
      const label = display(app.CFBundleDisplayName, 120) ?? display(app.CFBundleName, 120);
      const version = display(app.CFBundleShortVersionString, 48) ?? display(app.CFBundleVersion, 48);
      return [{ id, ...(version ? { version } : {}), ...(label ? { label } : {}) }];
    }),
  );
}

export async function manageApp(env: Env, run: Command, action: AppAction, udid?: string): Promise<State> {
  const { appId, operation } = action;
  // Recheck third-party membership at dispatch. Never accept an arbitrary component or package flag.
  if (udid) {
    if (operation === "clear" || !(await simulatorApps(env, run, udid)).apps.includes(appId)) return "unavailable";
    await run([operation, udid, appId]);
    return "ok";
  }
  if (!(await androidApps(run)).apps.includes(appId)) return "unavailable";
  const user = ["--user", "current"];
  if (operation === "launch") {
    // Launcher activities need not declare CATEGORY_DEFAULT. Resolve first and
    // validate the component returned by the device before passing it to adb shell.
    const intent = [...user, "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER"];
    const resolved = await run(["shell", "cmd", "package", "resolve-activity", "--brief", ...intent, "-p", appId]);
    const component = resolved.toString().trim().split(/\r?\n/).at(-1) ?? "";
    if (
      !component.startsWith(`${appId}/`) ||
      !/^\.?[a-zA-Z_$][a-zA-Z0-9_.$]*$/.test(component.slice(appId.length + 1))
    ) {
      return "unavailable";
    }
    const out = await run(["shell", "am", "start", ...intent, "-n", component.replaceAll("$", "\\$")]);
    return /Error:|Exception/i.test(out.toString()) ? "failed" : "ok";
  }
  if (operation === "terminate") {
    await run(["shell", "am", "force-stop", ...user, appId]);
    return "ok";
  }
  const output = await run(["shell", "pm", operation, ...user, appId]);
  return output.toString().trim() === "Success" ? "ok" : "failed";
}

export async function apkInspector(env: Env) {
  const root = join(androidSdkRoot(env), "build-tools");
  const versions = await readdir(root).catch(() => []);
  for (const version of versions
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
    const file = join(root, version, process.platform === "win32" ? "aapt2.exe" : "aapt2");
    if (
      await access(file, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return file;
  }
}

export async function installPackage(
  env: Env,
  bytes: Buffer,
  launch: NativeResult | undefined,
  run: Command,
): Promise<State> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-apk-"));
  try {
    const path = join(dir, "app.apk");
    await writeFile(path, bytes, { mode: 0o600 });
    const out = await run(["install", "-r", "--user", "current", path]);
    if (!/^Success\s*$/m.test(out.toString())) return "failed";
    if (launch) {
      // Inspect only the file accepted by Android. Never guess from a filename
      // or inventory delta. A failed launch cannot undo or repeat the install.
      launch.opened = false;
      try {
        const tool = await apkInspector(env);
        if (!tool) return "ok";
        const pkg = await nativeRun(env, tool, ["dump", "packagename", path], { limit: 1024 });
        const appId = NativeAppId.parse(pkg.toString().trim());
        launch.opened = (await manageApp(env, run, { appId, operation: "launch" })) === "ok";
      } catch {
        // The operator can still open the installed app manually.
      }
    }
    return "ok";
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
