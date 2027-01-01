import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isolateHermesDiscovery } from "./acp-discovery.ts";
import { RpcError, RpcTimeoutError } from "./jsonrpc.ts";
import { type ProbeSpec, probeCli, probeLoginTimeoutMs } from "./probe.ts";
import { nativeStartupTimeoutMs, withDiscoveryPriority } from "./process.ts";

const native: ProbeSpec = {
  executor: "pi",
  name: "Pi",
  command: "pi",
  loginCommand: null,
  env: { PATH: process.env.PATH },
  explicitBinary: process.execPath,
};
const spec = { ...native, staticVersion: "1.0.0" };

describe("bounded native discovery", () => {
  it("extends only the Windows recovery handshake across async calls, leaving siblings and profiles alone", async () => {
    try {
      for (const platform of ["win32", "linux"] as const) {
        vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
        const read = async () => {
          await Promise.resolve();
          return [nativeStartupTimeoutMs(8_000), nativeStartupTimeoutMs(12_000)];
        };
        const normal = platform === "win32" ? [22_000, 22_000] : [8_000, 12_000];
        const recovery = platform === "win32" ? [36_000, 36_000] : normal;
        await withDiscoveryPriority(async () => {
          const both = await Promise.all([withDiscoveryPriority(read, "timeout-retry"), read()]);
          expect(both).toEqual([recovery, normal]);
          expect(await read()).toEqual(normal);
        });
        expect(await read()).toEqual(normal);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the handshake version without starting a second CLI, falling back when omitted", async () => {
    const probe = { ...native, preferHandshakeVersion: true };
    expect(await probeCli({ ...probe, login: async () => ({ state: "ready", version: "1.2.3" }) })).toMatchObject({
      status: "ready",
      version: "1.2.3",
    });
    expect(await probeCli({ ...probe, login: async () => "needs-login" })).toMatchObject({
      status: "needs-login",
      version: process.versions.node,
    });
  });

  it.skipIf(process.platform === "win32")("only tolerates a version timeout with runtime evidence", async () => {
    const root = mkdtempSync(join(tmpdir(), "slow-version-"));
    try {
      const binary = join(root, "agent");
      writeFileSync(binary, "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
      const probe = { ...native, explicitBinary: binary, versionTimeoutMs: 50 };
      expect(await probeCli({ ...probe, login: async () => "ready" })).toMatchObject({
        status: "error",
        probeFailure: "version-timeout",
      });
      expect(await probeCli({ ...probe, login: async () => ({ state: "ready", version: "2.8.1" }) })).toMatchObject({
        status: "ready",
        version: "2.8.1",
      });
      const deferred = { ...probe, preferHandshakeVersion: true };
      expect(await probeCli({ ...deferred, login: async () => "needs-login" })).toMatchObject({
        status: "needs-login",
        version: null,
      });
      expect(await probeCli({ ...deferred, login: async () => "ready" })).toMatchObject({
        status: "error",
        probeFailure: "version-timeout",
      });
      expect(
        await probeCli({
          ...deferred,
          login: async () => ({
            state: "ready",
            auth: {
              state: "authenticated",
              topology: "single-account",
              activeAccountId: null,
              accounts: [],
              methods: [],
              manualCommand: null,
              canLogout: false,
              canSwitchAccount: false,
              supportsIsolatedProfiles: false,
              lastCheckedAt: 1,
            },
          }),
        }),
      ).toMatchObject({ status: "ready", version: null, auth: { state: "authenticated" } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps a broken Hermes launcher actionable without leaking its paths",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "broken-hermes-"));
      try {
        const binary = join(root, "hermes");
        writeFileSync(
          binary,
          '#!/bin/sh\necho "/private/ramulus-acp-discovery-test/tools/python3: No such file or directory" >&2\nexit 127\n',
          { mode: 0o700 },
        );
        const result = await probeCli({
          ...native,
          executor: "hermes",
          explicitBinary: binary,
          preferHandshakeVersion: true,
          login: async () => "ready",
        });
        expect(result.status).toBe("error");
        expect(result.message).toContain("Repair");
        expect(result.message).not.toContain("/private");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("distinguishes a timed out handshake from a valid empty catalog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Wait for real filesystem discovery before advancing the handshake clock.
      let started!: (signal: AbortSignal | undefined) => void;
      const loginStarted = new Promise<AbortSignal | undefined>((resolve) => {
        started = resolve;
      });
      const pending = probeCli({
        ...spec,
        loginTimeoutMs: 10,
        login: (_binary, _env, signal) => {
          started(signal);
          return new Promise<never>(() => {});
        },
      });
      const signal = await loginStarted;
      const budget = process.platform === "win32" ? 22_000 : 10;
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await pending).toMatchObject({ status: "error", probeFailure: "timeout", models: [] });
    } finally {
      vi.useRealTimers();
    }
    const rpcTimeout = await probeCli({
      ...spec,
      login: async () => {
        throw new RpcTimeoutError(null, "initialize timed out");
      },
    });
    expect(rpcTimeout).toMatchObject({ status: "error", probeFailure: "timeout", models: [] });
    const broken = await probeCli({
      ...spec,
      login: async () => {
        throw new RpcError(-32603, "initialize timed out");
      },
    });
    expect(broken).toMatchObject({ status: "error", probeFailure: "handshake", models: [] });
    const empty = await probeCli({ ...spec, login: async () => ({ state: "ready", models: [] }) });
    expect(empty.status).toBe("ready");
    expect(empty.probeFailure).toBeUndefined();
  });

  it("lets a Windows timeout retry use its extended outer login budget", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(probeLoginTimeoutMs(12_000)).toBe(22_000);
      await withDiscoveryPriority(async () => {
        expect(probeLoginTimeoutMs(12_000)).toBe(36_000);
      }, "timeout-retry");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("distinguishes catalog failure after a successful login", async () => {
    const partial = await probeCli({
      ...spec,
      login: async () => "ready",
      models: async () => {
        throw new Error("connection closed");
      },
    });
    expect(partial).toMatchObject({ status: "partial", probeFailure: "catalog", models: [] });
  });

  it("never exposes a disposable interpreter path to a shared Hermes launcher", async () => {
    const root = mkdtempSync(join(tmpdir(), "hermes-runtime-"));
    try {
      const home = join(root, "native");
      const scratch = join(root, "probe");
      mkdirSync(join(home, "tools"), { recursive: true });
      mkdirSync(join(home, "cache"));
      mkdirSync(join(home, "plugins"));
      writeFileSync(join(home, "cache", "model_catalog.json"), "{}");
      writeFileSync(
        join(home, "config.yaml"),
        "plugins:\n  enabled: [test]\nmodel:\n  default: test\nmcp_servers:\n  tool: {}",
      );
      mkdirSync(scratch);
      const launch = await isolateHermesDiscovery(
        scratch,
        root,
        { env: { HERMES_HOME: home, HERMES_TUI_GATEWAY_URL: "wss://example.invalid/" }, extraArgs: [] },
        "catalog",
      );
      expect(launch.env.HERMES_HOME).toBe(scratch);
      expect(launch.env.HERMES_TUI_GATEWAY_URL).toBe("");
      expect(launch.env.HERMES_RUNTIME_DIR).toBe(await realpath(join(home, "tools")));
      expect(existsSync(join(scratch, "tools"))).toBe(false);
      expect(existsSync(join(scratch, "plugins"))).toBe(false);
      expect(readFileSync(join(scratch, "config.yaml"), "utf8")).toBe("model:\n  default: test");
      const cached = join(scratch, "cache", "model_catalog.json");
      expect(readFileSync(cached, "utf8")).toBe("{}");
      writeFileSync(cached, "updated");
      expect(readFileSync(join(home, "cache", "model_catalog.json"), "utf8")).toBe("{}");
      await launch.cleanup?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reaps only the gateway that published ownership of the isolated Hermes home, even after a late start", async () => {
    const root = mkdtempSync(join(tmpdir(), "hermes-gateway-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const scratch = join(root, "scratch");
      mkdirSync(scratch);
      const scratchReal = await realpath(scratch);
      const launch = await isolateHermesDiscovery(
        scratch,
        root,
        { env: { HERMES_HOME: root }, extraArgs: [] },
        "commands",
      );
      const pidFile = join(scratch, "gateway.pid");
      const record = {
        kind: "hermes-gateway",
        pid: child.pid,
        argv: ["gateway", "run", "--idle-exit"],
        start_time: 42,
      };
      writeFileSync(pidFile, JSON.stringify({ ...record, hermes_home: root }));
      await launch.cleanup?.();
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).toBeNull();
      writeFileSync(pidFile, JSON.stringify({ ...record, hermes_home: scratchReal, start_time: null }));
      await launch.cleanup?.();
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).toBeNull();
      rmSync(pidFile);
      mkdirSync(join(scratch, "logs"));
      writeFileSync(join(scratch, "logs", "gateway-stdio.log"), "");
      const publish = setTimeout(() => {
        writeFileSync(pidFile, JSON.stringify({ ...record, hermes_home: scratchReal }));
      }, 100);
      try {
        await launch.cleanup?.();
        // An external process.kill on Windows uses TerminateProcess.
        await vi.waitFor(() => {
          if (process.platform === "win32") expect(child.exitCode).toBe(1);
          else expect(child.signalCode).toBe("SIGTERM");
        });
      } finally {
        clearTimeout(publish);
      }
    } finally {
      child.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves relative Hermes runtime overrides outside the disposable catalog home", async () => {
    const root = mkdtempSync(join(tmpdir(), "hermes-override-"));
    try {
      const scratch = join(root, "scratch");
      const tools = join(root, "persistent");
      mkdirSync(scratch);
      mkdirSync(tools);
      const link = join(root, "tools");
      symlinkSync(tools, link, "junction");
      const env = { HERMES_HOME: root, HERMES_RUNTIME_DIR: relative(process.cwd(), link) };
      const launch = await isolateHermesDiscovery(scratch, scratch, { env, extraArgs: [] }, "catalog");
      await launch.cleanup?.();
      rmSync(scratch, { recursive: true });
      expect(launch.env.HERMES_RUNTIME_DIR).toBe(await realpath(tools));
      expect(existsSync(launch.env.HERMES_RUNTIME_DIR!)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
