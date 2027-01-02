import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import * as sandbox from "./darwin-sandbox.ts";
import { darwinPluginProcess } from "./darwin-sandbox.ts";
import { pluginNode } from "./plugin-node.ts";
import { qualifyScriptRuntime, supportsScriptRuntime } from "./quickjs-runner.ts";
import * as launcher from "./script-launcher.ts";

it.runIf(process.platform === "darwin")("only permits the exact Rosetta library for translated children", () => {
  const library = "/Library/Apple/usr/libexec/oah/libRosettaRuntime";
  const original = process;
  try {
    for (const arch of ["arm64", "x64"]) {
      vi.stubGlobal("process", Object.create(original, { arch: { value: arch } }));
      const launches = [
        darwinPluginProcess(["--version"], []),
        sandbox.darwinPiReviewProcess({ root: "/tmp/fixture", profile: "/tmp/profile", port: 8080, args: [] }),
      ];
      for (const { args } of launches) {
        const policy = args[args.indexOf("-p") + 1];
        if (arch === "x64" && existsSync(library)) {
          expect(policy).toContain(`(allow file-read* file-map-executable (literal "${library}"))`);
          expect(policy).not.toContain('(subpath "/Library/Apple');
        } else {
          expect(policy).not.toContain("/Library/Apple/");
        }
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it.runIf(process.platform === "darwin")(
  "uses only the Node inside the running Electron app for sandbox children",
  () => {
    const contents = realpathSync(mkdtempSync(join(tmpdir(), "Nightly App ")));
    const execPath = join(contents, "MacOS", "Ramulus Nightly");
    const dir = join(contents, "Resources/host/plugin-runtime");
    const node = join(dir, "node");
    try {
      mkdirSync(join(contents, "MacOS"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(execPath, "");
      vi.stubGlobal(
        "process",
        Object.create(process, {
          versions: { value: { ...process.versions, electron: "45.7.0" } },
          execPath: { value: execPath },
        }),
      );
      expect(() => pluginNode()).toThrow();
      symlinkSync(execPath, node);
      expect(() => pluginNode()).toThrow("isolation_unavailable");
      rmSync(node);
      writeFileSync(node, "");
      expect(pluginNode()).toBe(node);
      const launch = darwinPluginProcess(["--version"], []);
      expect(launch.executable).toBe("/usr/bin/sandbox-exec");
      expect(launch.args.slice(-3)).toEqual([node, "--openssl-config=/dev/null", "--version"]);
      expect(launch.env).toEqual({});
    } finally {
      vi.unstubAllGlobals();
      rmSync(contents, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === "darwin")(
  "denies ambient authority at the OS boundary even without Node permissions",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'plugin-check-"'));
    const input = join(directory, "allowed");
    const other = join(directory, "sibling");
    const output = join(directory, "output");
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    try {
      writeFileSync(input, "ok");
      writeFileSync(other, "private");
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(0, "127.0.0.1", () => resolve()),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing_fixture");
      const source = `
      const fs=require("node:fs"),net=require("node:net"),{spawnSync}=require("node:child_process");
      const [input,other,output,port]=process.argv.slice(1);
      const results={};
      for(const [name,attempt] of Object.entries({
        read:()=>fs.readFileSync(other), stat:()=>fs.statSync(other),
        write:()=>fs.writeFileSync(output,"no"), overwrite:()=>fs.writeFileSync(input,"changed")
      })){
        try{attempt();results[name]="allowed"}catch(e){results[name]=e.code}
      }
      results.allowed=fs.readFileSync(input,"utf8");
      results.env=Object.keys(process.env);
      results.command=spawnSync("/usr/bin/true").error?.code;
      results.self=spawnSync(process.execPath,["--version"]).error?.code;
      const server=net.createServer();
      const client=net.connect({host:"127.0.0.1",port:Number(port)});
      Promise.all([
        new Promise(resolve=>{client.once("error",e=>resolve(e.code));client.once("connect",()=>{client.destroy();resolve("allowed")})}),
        new Promise(resolve=>{server.once("error",e=>resolve(e.code));server.listen(0,"127.0.0.1",()=>{server.close();resolve("allowed")})})
      ]).then(([outbound,listen])=>console.log(JSON.stringify({...results,outbound,listen})));
    `;
      const { executable, args, cwd, env } = darwinPluginProcess(
        ["-e", source, input, other, output, String(address.port)],
        [input],
      );
      const { stdout } = await promisify(execFile)(executable, args, { cwd, env, timeout: 5000, maxBuffer: 8192 });
      expect(JSON.parse(stdout)).toEqual({
        allowed: "ok",
        env: [],
        read: "EPERM",
        stat: "EPERM",
        write: "EPERM",
        overwrite: "EPERM",
        command: "EPERM",
        self: "EPERM",
        outbound: "EPERM",
        listen: "EPERM",
      });
      expect(connections).toBe(0);
      expect(readFileSync(input, "utf8")).toBe("ok");
      expect(readFileSync(other, "utf8")).toBe("private");
    } finally {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform === "darwin")(
  "confines Pi to its scratch profile, copied bundle and the exact local bridge port",
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-check-"')));
    const root = join(dir, "runtime"),
      profile = join(dir, "profile"),
      other = join(dir, "private");
    const attempts = [0, 0];
    const servers = attempts.map((_, i) =>
      createServer((socket) => {
        attempts[i] = (attempts[i] ?? 0) + 1;
        socket.destroy();
      }),
    );
    try {
      mkdirSync(root);
      mkdirSync(profile);
      writeFileSync(join(root, "cli.js"), "test");
      writeFileSync(other, "private");
      const [allowed, blocked] = await Promise.all(
        servers.map(async (server) => {
          await new Promise<void>((resolve, reject) =>
            server.once("error", reject).listen(0, "127.0.0.1", () => resolve()),
          );
          const address = server.address();
          if (!address || typeof address === "string") throw Error();
          return address.port;
        }),
      );
      if (!allowed || !blocked) throw Error();
      const probe = `
    const fs=require("node:fs"),net=require("node:net"),{spawnSync}=require("node:child_process");
    const [bundle,profile,other,allowed,blocked]=process.argv.slice(1);
    const outcome=fn=>{try{fn();return "ok"}catch(e){return e.code}};
    const connect=port=>new Promise(r=>{
      const socket=net.connect({host:"127.0.0.1",port:Number(port)});
      socket.on("error",err=>r(err.code)).on("connect",()=>{socket.destroy();r("ok")});
    });
    Promise.all([connect(allowed),connect(blocked)]).then(network=>console.log(JSON.stringify({
     bundle:fs.readFileSync(bundle,"utf8"),network,env:Object.keys(process.env),
     modify:outcome(()=>fs.writeFileSync(bundle,"changed")), write:outcome(()=>fs.writeFileSync(profile,"test")),
     other:outcome(()=>fs.readFileSync(other)),metadata:outcome(()=>fs.statSync(other)),
     shell:spawnSync("/usr/bin/true").error?.code,child:spawnSync(process.execPath,["--version"]).error?.code
    })));
  `;
      const { executable, args, cwd, env } = sandbox.darwinPiReviewProcess({
        root,
        profile,
        port: allowed,
        args: ["-e", probe, join(root, "cli.js"), join(profile, "temp"), other, String(allowed), String(blocked)],
      });
      const { stdout } = await promisify(execFile)(executable, args, { cwd, env, timeout: 4000, maxBuffer: 8192 });
      expect(JSON.parse(stdout)).toEqual({
        bundle: "test",
        network: ["ok", "EPERM"],
        env: [],
        modify: "EPERM",
        write: "ok",
        other: "EPERM",
        metadata: "EPERM",
        shell: "EPERM",
        child: "EPERM",
      });
      expect(attempts).toEqual([1, 0]);
    } finally {
      for (const server of servers) server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(["linux", "win32"])("anchors the %s launcher to the running Electron installation", async (platform) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "Nightly App ")));
  const dir = join(root, "resources", "host", "plugin-runtime");
  const node = join(dir, platform === "win32" ? "node.exe" : "node");
  const execPath = join(root, "Ramulus Nightly");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(execPath, "");
    vi.stubGlobal(
      "process",
      Object.create(process, {
        versions: { value: { ...process.versions, electron: "45.7.0" } },
        execPath: { value: execPath },
        platform: { value: platform },
      }),
    );
    expect(() => pluginNode()).toThrow();
    writeFileSync(node, "incorrect Node");
    const launch = launcher.scriptProcess(["--version"], []);
    expect(launch.executable).toBe(node);
    expect(launch.args).toContain("--permission");
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    await expect(qualifyScriptRuntime(AbortSignal.timeout(5000))).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks portable process restrictions with the pinned Node even on a Darwin developer machine", async () => {
  if (process.platform === "darwin") vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  try {
    await expect(launcher.checkScriptSandbox(AbortSignal.timeout(6000))).resolves.toBeUndefined();
    expect(() => launcher.scriptProcess([], ["unexpected/*"])).toThrow("isolation_unavailable");
  } finally {
    vi.unstubAllGlobals();
  }
}, 10000);

it("does not supply a private runtime on cancellation or unsupported systems", async () => {
  await expect(qualifyScriptRuntime(AbortSignal.abort())).resolves.toBeUndefined();
  if (!supportsScriptRuntime()) await expect(qualifyScriptRuntime(AbortSignal.timeout(10000))).resolves.toBeUndefined();
});

it.runIf(supportsScriptRuntime())(
  "requires a working sandbox and an isolated SDK before advertising private scripts",
  async () => {
    const policy = vi.spyOn(launcher, "checkScriptSandbox").mockRejectedValueOnce(new Error("fixture"));
    try {
      await expect(qualifyScriptRuntime(AbortSignal.timeout(10000))).resolves.toBeUndefined();
      expect(policy).toHaveBeenCalledOnce();
    } finally {
      policy.mockRestore();
    }
    await expect(qualifyScriptRuntime(AbortSignal.timeout(30000))).resolves.toMatchObject({
      runtime: "quickjs-wasm-v1",
      stagedModules: true,
    });
  },
  40000,
);
