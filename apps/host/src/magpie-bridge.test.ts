import { type SpawnOptions, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MagpieBridgeService, parseMagpieLogin, parseMagpieService, parseMagpieSync } from "./magpie-bridge.ts";

describe("the single native Sync display", () => {
  it("distinguishes an explicit manual schedule from an idle gateway", () => {
    const saved = "S3 sync s3://private\n  ✓ synced today\n";
    expect(parseMagpieSync(`${saved}  Syncs only when asked: magpie s3 now syncs once`).automatic).toBe(false);
    expect(
      parseMagpieSync(`${saved}  No gateway runs here: nothing syncs by itself until one does (the app)`).automatic,
    ).toBe(true);
    expect(parseMagpieSync(`${saved}  Syncs by itself every 3 minutes`).automatic).toBe(true);
    expect(parseMagpieSync(`${saved}  unknown schedule`).automatic).toBeUndefined();
  });

  it("separates enabled, manual and stopped services and never accepts a gateway alone", () => {
    expect(
      parseMagpieService("the magpie service isn't installed · magpie daemon install\n  another magpie answers"),
    ).toBe("absent");
    expect(parseMagpieService("● the magpie service is running · pid 27\n  start    at boot or login\nprivate")).toBe(
      "enabled",
    );
    expect(parseMagpieService("● the magpie service is running\n  start    only when started")).toBe("manual");
    expect(parseMagpieService("○ the magpie service is not running\n  gateway answers")).toBe("stopped");
    expect(parseMagpieService("● the magpie service is running")).toBe("unknown");
    expect(parseMagpieLogin("✓ magpie opens at login, in the tray")).toBe("on");
    expect(parseMagpieLogin("magpie doesn't open at login")).toBe("off");
    expect(
      parseMagpieLogin("magpie is set to open at login, but it is switched off in System Settings › General"),
    ).toBe("approval");
    expect(parseMagpieLogin("unsupported")).toBe("unknown");
  });

  it.each([
    ["WebDAV sync is off\nmagpie webdav on <address>", "off", null],
    ["S3 sync s3://private\n  not synced yet\n  follow off", "configured", "S3"],
    ["GitHub sync github://private\n  ✓ synced today\n  not signed in", "synced", "GitHub"],
    ["Azure Blob sync private\n  couldn't sync: private", "failed", "Azure Blob"],
    [
      "Google Drive sync private\n  ✓ synced today\n  Replaced here by newer ones from another computer: private",
      "conflict",
      "Google Drive",
    ],
    ["WebDAV sync https://private/synced?follow=off", "unknown", null],
    ["WebDAV sync private\n  ✓ synced today\n  couldn't sync plugins: private", "failed", "WebDAV"],
    ["Unexpected sync off", "unknown", null],
    ["", "unknown", null],
  ])("recognizes %s without sending any account or storage data", (text, state, provider) => {
    expect(parseMagpieSync(text!)).toEqual({ state, provider });
  });

  it("rechecks the executable and does not launch if missing", async () => {
    const resolve = vi.fn(() => undefined);
    const bridge = new MagpieBridgeService({ resolve });
    expect((await bridge.status()).state).toBe("missing");
    expect(await bridge.handoff({ surface: "sync" })).toEqual({ state: "unavailable", guide: "sync" });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(process.platform === "win32")("bounded Magpie processes", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function fixture(
    status = '{"running":true,"url":"http://127.0.0.1:3425/v1?key=private","file":"private"}',
    health = "exit 0",
    schedule = "",
  ) {
    dir = mkdtempSync(join(tmpdir(), "ramulus-magpie-"));
    const file = join(dir, "magpie");
    const calls = join(dir, "calls");
    writeFileSync(
      file,
      `#!/bin/sh
echo "$*" >> "${calls}"
if [ -n "$RAMULUS_AGENT_TOKEN$OPENAI_API_KEY$MAGPIE_UPDATE_HOOK_TOKEN" ]; then exit 2; fi
if [ "$MAGPIE_ADDR" != "127.0.0.1:3425" ] || [ "$MAGPIE_NO_KEYCHAIN" != 1 ]; then exit 2; fi
case "$1" in
  --version) echo "magpie 0.1.123" ;;
  status) echo '${status}' ;;
  healthcheck) ${health} ;;
  webdav) printf 'WebDAV sync https://private\\n  ✓ synced today\\n${schedule}\\n' ;;
  autostart) echo "magpie doesn't open at login" ;;
  daemon) printf "● the magpie service is running · pid 12\\n  start    at boot or login\\n  private management link" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    return {
      file,
      calls,
      options: {
        resolve: () => file,
        env: () => ({
          DISPLAY: ":1",
          RAMULUS_AGENT_TOKEN: "private",
          OPENAI_API_KEY: "private",
          MAGPIE_ADDR: "127.0.0.1:3425",
          MAGPIE_NO_KEYCHAIN: "1",
          MAGPIE_UPDATE_HOOK_TOKEN: "private",
        }),
      },
    };
  }

  it("only queries startup for known automatic sync and projects no process or service details", async () => {
    const { options, calls } = fixture(
      '{"running":true,"role":"web","url":"http://127.0.0.1:3425","pid":789}',
      undefined,
      "  Syncs by itself every 3 minutes",
    );
    const data = await new MagpieBridgeService(options).status();
    expect(data.background).toEqual({ role: "web", login: "off", service: "enabled" });
    expect(JSON.stringify(data)).not.toMatch(/private|pid|789/);
    expect(readFileSync(calls, "utf8").trim().split("\n").sort()).toEqual([
      "--version",
      "autostart",
      "daemon status",
      "healthcheck",
      "status --json",
      "webdav",
    ]);
  });

  it("deduplicates simultaneous reads, accepts silent healthcheck success, and redacts every response", async () => {
    const { options, calls } = fixture();
    const service = new MagpieBridgeService(options);
    const [first, second] = await Promise.all([service.status(), service.status()]);
    expect(first).toBe(second);
    expect(first).toEqual({
      state: "healthy",
      version: "0.1.123",
      endpoint: "http://127.0.0.1:3425",
      canOpen: true,
      sync: { state: "synced", provider: "WebDAV" },
    });
    expect(readFileSync(calls, "utf8").trim().split("\n").sort()).toEqual([
      "--version",
      "healthcheck",
      "status --json",
      "webdav",
    ]);
  });

  it.each([
    ['{"running":false}', "stopped"],
    ["malformed", "unknown"],
    ['{"running":"true"}', "unknown"],
    ['{"running":true,"url":"https://other"}', "unknown"],
  ])("does not infer success from %s", async (raw, expected) => {
    const { options, calls } = fixture(raw);
    const result = await new MagpieBridgeService(options).status();
    expect(result.state).toBe(expected);
    expect(readFileSync(calls, "utf8")).not.toContain("healthcheck");
  });

  it.each([
    ["echo 'private 401 plugin' >&2; exit 1", "unreachable"],
    ["echo 'host answers 403 Forbidden, not as a magpie gateway' >&2; exit 1", "unauthorized"],
    ["exec /bin/sleep 10", "unreachable"],
  ])("handles health failures without forwarding %s", async (command, state) => {
    const { options } = fixture(undefined, command);
    // Only shorten the real subprocess timeout for the deliberately hanging health check.
    const service = new MagpieBridgeService(command?.startsWith("exec ") ? { ...options, timeoutMs: 2_000 } : options);
    const observed = await service.status();
    expect(observed.state).toBe(state);
    expect(JSON.stringify(observed)).not.toContain("private");
  });

  it("only acknowledges spawn, never generates a web link, and handles asynchronous launch errors", async () => {
    const { options, file } = fixture();
    const launch = vi.fn((path: string, args: string[], opts: SpawnOptions) => spawn(path, args, opts));
    const service = new MagpieBridgeService({ ...options, launch });
    expect(await Promise.all([service.handoff({ surface: "magpie" }), service.handoff({ surface: "sync" })])).toEqual([
      { state: "requested", guide: null },
      { state: "requested", guide: "sync" },
    ]);
    expect(launch).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledWith(file, [], expect.objectContaining({ stdio: "ignore", detached: true }));
    const failed = new MagpieBridgeService({ ...options, launch: () => spawn(`${file}-removed`) });
    expect(await failed.handoff({ surface: "magpie" })).toEqual({ state: "unavailable", guide: null });
  });
});
