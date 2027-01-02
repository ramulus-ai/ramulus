import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { restartDelay, ServiceStopped, TrustedRuntimeCooldown } from "../application/plugins/trusted-runtime.ts";
import * as installer from "./bun-install.ts";
import { BunReply } from "./bun-reply.ts";
import { prepareBun } from "./bun-runtime.ts";
import { pluginNode } from "./darwin-sandbox.ts";
import { createPortableBuilder, readScriptArtifact } from "./portable-builder.ts";

const installed =
  !!installer.release.digest &&
  statSync(installer.localBun(), { throwIfNoEntry: false })?.size === installer.release.bytes;

vi.mock(import("./darwin-sandbox.ts"), async (original) => ({
  ...(await original()),
  pluginNode: vi.fn(() => process.execPath),
}));

it("verifies only the bundled Bun next to each Desktop's Node and never falls back on failure", async () => {
  const directory = join(tmpdir(), "Nightly Runtime");
  vi.mocked(pluginNode).mockReturnValue(join(directory, process.platform === "win32" ? "node.exe" : "node"));
  const verify = vi.spyOn(installer, "verify").mockResolvedValue(installer.release.bytes);
  const resolve = vi.spyOn(installer, "resolveBun").mockResolvedValue("cache");
  const local = vi.spyOn(installer, "localBun").mockReturnValue("local");
  try {
    await prepareBun("nightly");
    expect(verify).toHaveBeenCalledExactlyOnceWith(join(directory, installer.release.binary));
    verify.mockRejectedValueOnce(Error("digest_mismatch"));
    await expect(prepareBun("nightly")).rejects.toThrow("digest_mismatch");
    expect(verify).toHaveBeenNthCalledWith(2, join(directory, installer.release.binary));
    await prepareBun("desktop");
    expect(verify).toHaveBeenNthCalledWith(3, join(dirname(process.execPath), installer.release.binary));
    expect(resolve).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  } finally {
    vi.mocked(pluginNode).mockReset();
    vi.restoreAllMocks();
  }
});

const hostSource = `import {defineHost,schema} from "ramulus";
import {basename} from "node:path";
export const meta={title:"Revision",uses:["host.full"]} as const;
export const host=defineHost({
 tools:{revision:{input:schema.string(),output:schema.string(),sample:"example"}}
},async ({directory},_options)=>{
 const shared=globalThis as unknown as {n?:number};
 shared.n=(shared.n??0)+1;
 const n=shared.n;
 return {tools:{async revision(input,ctx){
   if(input==="crash")(globalThis as unknown as {process:{exit:(code:number)=>void}}).process.exit(3);
   if(input==="throw")throw Error("single call");
   if(input==="wait")await new Promise(resolve=>ctx.signal.addEventListener("abort",()=>resolve(null)));
   return basename(directory)+"-"+n+"-"+input;
 }}};
});`;
it("extracts the host tool without evaluating its factory and seals the system graph away from a guest", async () => {
  const builder = createPortableBuilder("quickjs-wasm-v1");
  const run = (text: string, files: [string, string][] = []) =>
    builder(new Map([["plugin.ts", text], ...files]), AbortSignal.timeout(12000), {
      workspace: "w",
      owner: "owner",
      draft: "intro",
    });
  try {
    const result = await run(hostSource);
    if (!result.ok || !result.script) throw Error(JSON.stringify(result));
    expect(result.script.actions[0]).toMatchObject({
      id: "revision",
      effects: ["native"],
      uses: ["host.full"],
      entries: [{ kind: "host" }],
      examples: [{ output: "example" }],
    });
    expect(readScriptArtifact(result.program).modules).toEqual([]);
    for (const invalid of [
      hostSource.replace('sample:"example"', "sample:5"),
      hostSource.replace('sample:"example"', 'sample:"example",onRequest:true,stream:"text"'),
      hostSource.replace("input:schema.string()", "input:schema.integer(),onRequest:true"),
      hostSource.replace('sample:"example"', 'sample:"example",onRequest:false'),
      hostSource.replace('sample:"example"', 'sample:"example",onResponse:true,onRequest:true'),
      hostSource.replace('sample:"example"', 'sample:"example",onResponse:true,stream:"text"'),
      hostSource.replace('sample:"example"', 'sample:"example",onUsage:true'),
      hostSource.replace('sample:"example"', 'sample:"example",onEvent:true'),
      hostSource.replace('sample:"example"', 'sample:"example",onEvent:true,onResponse:true'),
      hostSource.replace('sample:"example"', 'sample:"example",onResponse:false'),
      hostSource.replace('["host.full"]', "[]"),
      hostSource.replace('sample:"example"', "sample:basename(directory)"),
      hostSource.replace('"node:path"', '"unknown"'),
    ])
      expect((await run(invalid)).ok).toBe(false);
    const split = `import {defineAction,defineHost,schema} from "ramulus";
export const meta={title:"Split",uses:["host.full"]};
export const host=defineHost({tools:{revision:{input:schema.string(),output:schema.string(),sample:"example"}}},()=>import("./host"));
export const echo=defineAction({id:"echo",uses:[],input:schema.string(),output:schema.string(),run(_ctx,text){return text}});
`;
    const inline = split.replace('()=>import("./host")', "\n  async () => ({ tools: { revision: async (s) => s } })");
    for (const source of [inline, inline.replace(/export const echo=.*/, "export default function view() {}")]) {
      expect(await run(source)).toEqual({
        ok: false,
        diagnostic: {
          code: "incompatible_contract",
          hint: "split_host",
          file: "plugin.ts",
          line: 4,
          column: 3,
          retry: "edit",
        },
      });
    }
    const factory =
      'import {basename} from "node:path";export default async function make(){return {tools:{async revision(input:string){return basename(input)}}}}';
    const network =
      'import {createServer} from "node:net";export default async function make(){return {tools:{async revision(input:string){const srv=createServer();srv.close();return input+Bun.version+process.pid}}}}';
    expect(await run(split, [["host.ts", network]])).toMatchObject({ ok: true });
    for (const expr of ["Bun.version", "process.cwd()", "Buffer.from(text).toString()"]) {
      expect(await run(split.replace("return text", `return ${expr}`), [["host.ts", network]])).toMatchObject({
        ok: false,
        diagnostic: { code: "type_error", file: "plugin.ts" },
      });
    }
    const mixed = await run(split, [["host.ts", factory]]);
    if (!mixed.ok || !mixed.script) throw Error(JSON.stringify(mixed));
    expect(mixed.script.actions.map((a) => a.id)).toEqual(["echo", "revision"]);
    expect(JSON.stringify(readScriptArtifact(mixed.program).modules)).not.toMatch(
      /node:path|basename|import\("\.\/host"\)/,
    );
    expect(
      (
        await run(`${split}\nimport "./extra";`, [
          ["host.ts", factory],
          ["extra.ts", 'import "./host"'],
        ])
      ).ok,
    ).toBe(false);
  } finally {
    builder.close?.();
  }
}, 30000);

it.runIf(installed)(
  "reuses Bun within a trust group, isolates workspaces and cancels only the affected call",
  async () => {
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const root = mkdtempSync(join(tmpdir(), "bun-runtime-"));
    const make = await prepareBun();
    const runtime = make({ root, workspace: (id) => join(root, id), idleMs: 500 });
    const check = vi.fn();
    try {
      const result = await builder(new Map([["plugin.ts", hostSource]]), AbortSignal.timeout(12000));
      if (!result.ok || !result.script) throw Error(JSON.stringify(result));
      const [action] = result.script.actions;
      if (!action) throw Error("missing tool");
      const call = (
        installation: string,
        input = "ok",
        workspace = "one",
        signal: AbortSignal = AbortSignal.timeout(8000),
      ) =>
        runtime.execute({
          hostId: "here",
          dataEpoch: "data",
          operator: "person",
          workspace,
          installation,
          generation: 1,
          action,
          input,
          signal,
          check,
          program: result.program,
          digest: result.digest,
        });
      expect(await Promise.all([call("a"), call("a")])).toEqual(["one-1-ok", "one-1-ok"]);
      expect(await call("b")).toBe("one-2-ok");
      expect(await call("b", "ok", "two")).toBe("two-1-ok");
      await expect(call("a", "throw")).rejects.toThrow("interrupted");
      expect(await call("b")).toBe("one-2-ok");
      const controller = new AbortController();
      const wait = call("a", "wait", "one", controller.signal);
      expect(await call("b", "other")).toBe("one-2-other");
      controller.abort();
      await expect(wait).rejects.toThrow();
      expect(await call("b")).toBe("one-2-ok");
      runtime.retire("one", "a");
      await new Promise((resolve) => setImmediate(resolve));
      expect(await call("b")).toBe("one-1-ok");
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(await call("a")).toBe("one-1-ok");
      await expect(call("a", "crash")).rejects.toThrow("outcome_unknown");
      expect(await call("b", "ok", "two")).toBe("two-1-ok");
      expect(await call("b")).toBe("one-1-ok");
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it("bounds the durable five-minute group restart budget even across clock rollback", () => {
  const now = 500000;
  expect(restartDelay([], now)).toBe(0);
  expect(restartDelay([now - 300000, now - 600], now)).toBe(400);
  expect(restartDelay([now - 600, now - 3000], now)).toBe(4400);
  expect(restartDelay([now - 3000, now - 400], now)).toBe(4600);
  const crashes = [now - 3000, now - 4000, now];
  const retryAt = now - 4000 + 300000;
  expect(() => restartDelay(crashes, now)).toThrow(TrustedRuntimeCooldown);
  expect(() => restartDelay(crashes, retryAt - 1)).toThrow(
    expect.objectContaining({ message: "host_cooldown", retryAt }),
  );
  expect(restartDelay(crashes, retryAt)).toBe(0);
  expect(restartDelay([now - 300000, now - 4000, now], now)).toBe(5000);
  expect(() => restartDelay([now - 4000, now - 3000, now + 1], now)).toThrow("isolation_unavailable");
  expect(() => restartDelay([now + 1000], now)).toThrow("isolation_unavailable");
  expect(() => restartDelay([Number.NaN], now)).toThrow("isolation_unavailable");
  expect(() => restartDelay([], Number.NaN)).toThrow("isolation_unavailable");
});

it.runIf(installed)(
  "lets a caller cancel and a workspace retire during the five-second restart delay",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bun-restart-"));
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const failures = { read: vi.fn(() => [Date.now(), Date.now()]), save: vi.fn() };
    const runtime = (await prepareBun())({ root, workspace: () => root, failures });
    try {
      const result = await builder(new Map([["plugin.ts", hostSource]]), AbortSignal.timeout(12000));
      if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
      const dispatch = vi.fn();
      const action = result.script.actions[0];
      const call = (installation: string, signal: AbortSignal) =>
        runtime.execute({
          installation,
          signal,
          dispatch,
          action,
          hostId: "here",
          dataEpoch: "data",
          operator: "person",
          workspace: "w",
          generation: 1,
          digest: result.digest,
          program: result.program,
          input: "ok",
          check() {},
        });
      const stop = new AbortController();
      const settled = vi.fn();
      void call("a", stop.signal).catch(settled);
      void call("b", AbortSignal.timeout(10000)).catch(settled);
      expect(failures.read).toHaveBeenCalled();
      stop.abort(Error("cancelled"));
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(new Error("cancelled")), { timeout: 1500 });
      expect(settled).toHaveBeenCalledTimes(1);
      runtime.retire("w");
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(new Error("scope_changed")), { timeout: 1500 });
      expect(dispatch).not.toHaveBeenCalled();
      expect(failures.save).not.toHaveBeenCalled();
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed)(
  "enters safe mode when the durable trusted-runtime budget cannot be read",
  async () => {
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const root = mkdtempSync(join(tmpdir(), "bun-budget-corrupt-"));
    const runtime = (await prepareBun())({
      root,
      workspace: () => root,
      failures: {
        read() {
          throw Error("corrupt");
        },
        save: vi.fn(),
      },
    });
    try {
      const result = await builder(new Map([["plugin.ts", hostSource]]), AbortSignal.timeout(12000));
      if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
      const action = result.script.actions[0];
      const call = () =>
        runtime.execute({
          hostId: "h",
          dataEpoch: "d",
          operator: "op",
          workspace: "w",
          installation: "a",
          generation: 1,
          digest: result.digest,
          action,
          program: result.program,
          input: "ok",
          signal: AbortSignal.timeout(3000),
          check() {},
        });
      await expect(call()).rejects.toThrow("isolation_unavailable");
      await expect(call()).rejects.toThrow("isolation_unavailable");
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed)(
  "keeps ten installations on one worker when a new module loses permission before dispatch",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bun-admission-"));
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const failures = { read: () => [], save: vi.fn() };
    const runtime = (await prepareBun())({ root, workspace: () => root, failures });
    try {
      const result = await builder(new Map([["plugin.ts", hostSource]]), AbortSignal.timeout(12000));
      if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
      const action = result.script.actions[0];
      const processes = new Set<number>();
      const invoke = (installation: string, denied = false) =>
        runtime.execute({
          hostId: "here",
          dataEpoch: "data",
          operator: "person",
          workspace: "one",
          installation,
          generation: 1,
          digest: result.digest,
          program: result.program,
          action,
          input: "same",
          signal: AbortSignal.timeout(8000),
          check() {},
          dispatch(stage, pid) {
            if (denied) throw Error("permission_denied");
            if (stage === "invoking" && pid) processes.add(pid);
          },
        });
      const ids = Array.from({ length: 10 }, (_, i) => `member-${i}`);
      const initial = await Promise.all(ids.map((id) => invoke(id)));
      expect(new Set(initial)).toEqual(new Set(ids.map((_, i) => `${basename(root)}-${i + 1}-same`)));
      expect(processes.size).toBe(1);
      // Losing the first caller's grant must not deny an independently
      // authorized call that joined its not-yet-dispatched load.
      const [denied, permitted] = await Promise.allSettled([invoke("new", true), invoke("new")]);
      expect(denied).toMatchObject({ status: "rejected", reason: new Error("permission_denied") });
      expect(permitted).toEqual({ status: "fulfilled", value: `${basename(root)}-11-same` });
      expect(failures.save).not.toHaveBeenCalled();
      expect(await Promise.all(ids.map((id) => invoke(id)))).toEqual(initial);
      expect(await invoke("new")).toBe(`${basename(root)}-11-same`);
      expect(processes.size).toBe(1);
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed)(
  "keeps a live group on a failed or discarded upgrade and drains a peer across commit",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bun-group-"));
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const failures = { read: () => [], save: vi.fn() };
    const runtime = (await prepareBun())({ root, workspace: () => root, failures });
    try {
      const build = async (version: string, setup = "") => {
        const source = hostSource
          .replace("const shared=", `${setup}const shared=`)
          .replace("return basename(directory)", `if(input==="slow") await Bun.sleep(600); return "${version}"`);
        const result = await builder(new Map([["plugin.ts", source]]), AbortSignal.timeout(15000));
        if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
        return { program: result.program, digest: result.digest, action: result.script.actions[0] };
      };
      const one = await build("one"),
        two = await build("two"),
        broken = await build("broken", 'if(directory)throw Error("bad factory");'),
        doomed = await build(
          "doomed",
          `setInterval(async()=>{
          if(await Bun.file(directory+"/stop-candidate").exists())
            (globalThis as unknown as {process:{exit:(code:number)=>void}}).process.exit(3);
        },20);`,
        );
      const group = { workspace: "w", hostId: "h", dataEpoch: "e", operator: "person", check: () => {} };
      const invoke = (installation: string, input = "now", override = one, dispatch = vi.fn()) =>
        runtime.execute({
          ...group,
          installation,
          input,
          ...override,
          generation: override === one ? 1 : 2,
          signal: AbortSignal.timeout(10000),
          dispatch,
        });
      expect(await invoke("a")).toBe("one-1-now");
      expect(await invoke("b")).toBe("one-2-now");
      const starting = vi.fn();
      const missing = await runtime.stage({
        ...group,
        installation: "never-loaded",
        digest: two.digest,
        previousDigest: one.digest,
        expectedGeneration: 1,
        starting,
        resolve: () => {
          throw Error("should-not-load-an-absent-member");
        },
      });
      missing.commit();
      expect(await invoke("b")).toBe("one-2-now");
      const stage = (target = two) =>
        runtime.stage({
          ...group,
          installation: "a",
          digest: target.digest,
          previousDigest: one.digest,
          expectedGeneration: 1,
          starting,
          resolve: (member) =>
            member.installation === "a" ? { ...member, ...target, generation: 2 } : { ...member, ...one },
        });
      await expect(stage(broken)).rejects.toThrow();
      expect(await invoke("a")).toBe("one-1-now");
      // A candidate can die after preparation and before the database commit.
      // A new swap must be possible before the old caller returns to discard it.
      const aborted = await stage(doomed);
      writeFileSync(join(root, "stop-candidate"), "");
      await vi.waitFor(() => expect(aborted.check).toThrow(), { timeout: 3000 });
      const stale = await stage();
      aborted.discard();
      stale.check();
      stale.discard();
      expect(await invoke("b")).toBe("one-2-now");
      starting.mockClear();
      const prepared = await stage();
      expect(starting.mock.calls.map(([m]) => [m.installation, m.generation])).toEqual([
        ["a", 2],
        ["b", 1],
      ]);
      expect(await invoke("a")).toBe("one-1-now");
      const dispatched = vi.fn();
      const pending = invoke("b", "slow", one, dispatched);
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledWith("invoking", expect.any(Number)));
      prepared.check();
      prepared.commit();
      await expect(stage()).rejects.toThrow("generation_conflict");
      expect(await invoke("a", "now", two)).toBe("two-1-now");
      expect(await invoke("b")).toBe("one-2-now");
      expect(await pending).toBe("one-2-slow");
      await expect(invoke("a")).rejects.toThrow("generation_conflict");
      runtime.retire("w");
      expect(await invoke("b")).toBe("one-1-now");

      // An active crash also invalidates the prepared worker. The peer can
      // recover without waiting for the swap deadline.
      expect(await invoke("a")).toBe("one-2-now");
      const orphan = await stage();
      expect(failures.save).not.toHaveBeenCalled();
      await expect(invoke("a", "crash")).rejects.toThrow("outcome_unknown");
      expect(orphan.check).toThrow();
      expect(await invoke("b")).toBe("one-1-now");
      expect(failures.save).toHaveBeenCalledTimes(1);
      orphan.discard();

      // The replacement can crash while a third plugin keeps the old
      // process alive. Revoking idle B must still stop that process.
      await invoke("a");
      await invoke("c");
      const next = await stage();
      const waiting = vi.fn();
      const stopped = vi.fn();
      const slow = invoke("c", "wait", one, waiting).catch(stopped);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith("invoking", expect.any(Number)));
      next.check();
      next.commit();
      await expect(invoke("a", "crash", two)).rejects.toThrow("outcome_unknown");
      expect(stopped).not.toHaveBeenCalled();
      runtime.retire("w", "b");
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(new Error("outcome_unknown")), { timeout: 2000 });
      await slow;
      expect(failures.save).toHaveBeenCalledTimes(2);
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed)(
  "loads two distinct trusted plugins in one Bun process and recovers the peer after one crashes",
  async () => {
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const root = mkdtempSync(join(tmpdir(), "bun-two-plugins-"));
    const dataDirectory = vi.fn((installation: string, group: string) => join(root, "managed", group, installation));
    const runtime = (await prepareBun())({ root, workspace: () => join(root, "workspace"), dataDirectory });
    const source = (id: string, action: string, version: string, crash = false) => `
import {defineHost,schema} from "ramulus";
export const meta={title:"${id}",uses:["host.full"]};
export const host=defineHost({tools:{${action}:{input:schema.string(),output:schema.string(),sample:"sample"}}},async({dataDirectory})=>{
  const state=globalThis as unknown as {loads?:number};
  state.loads=(state.loads??0)+1;
  const load=state.loads;
  return {tools:{async ${action}(input){
    ${crash ? 'if(input==="crash")(globalThis as unknown as {process:{exit:(code:number)=>void}}).process.exit(3);' : ""}
    if(input==="where")return dataDirectory;
    return "${version}-"+load+"-"+input;
  }}};
});`;
    try {
      const build = async (id: string, action: string, version: string, crash = false) => {
        const result = await builder(
          new Map([["plugin.ts", source(id, action, version, crash)]]),
          AbortSignal.timeout(12000),
        );
        if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
        return { program: result.program, digest: result.digest, action: result.script.actions[0] };
      };
      const a1 = await build("Alpha", "alpha", "a1", true);
      const a2 = await build("Alpha", "alpha", "a2", true);
      const b1 = await build("Beta", "beta", "b1");
      const common = { hostId: "host", dataEpoch: "epoch", operator: "operator", workspace: "workspace" };
      const invoke = (
        installation: string,
        generation: number,
        module: typeof a1,
        input = "ok",
        signal: AbortSignal = AbortSignal.timeout(8000),
      ) =>
        runtime.execute({
          ...common,
          installation,
          generation,
          digest: module.digest,
          action: module.action,
          input,
          signal,
          check() {},
          program: module.program,
        });

      // The load counter is global to the Bun process. Distinct modules share
      // that process while their installation and action identities remain
      // separate at the Host boundary.
      expect(await invoke("alpha-installation", 1, a1)).toBe("a1-1-ok");
      expect(await invoke("beta-installation", 1, b1)).toBe("b1-2-ok");
      const group = dataDirectory.mock.calls[0]![1];
      expect(group).toMatch(/^[0-9a-f]{64}$/);
      const alpha = join(root, "managed", group, "alpha-installation");
      expect(await invoke("alpha-installation", 1, a1, "where")).toBe(alpha);

      const started = vi.fn();
      const swap = await runtime.stage({
        ...common,
        installation: "alpha-installation",
        expectedGeneration: 1,
        previousDigest: a1.digest,
        digest: a2.digest,
        starting: started,
        check() {},
        resolve(member) {
          if (member.installation === "alpha-installation") return { ...member, ...a2, generation: 2 };
          return { ...member, ...b1 };
        },
      });
      expect(started.mock.calls.map(([member]) => [member.installation, member.generation])).toEqual([
        ["alpha-installation", 2],
        ["beta-installation", 1],
      ]);
      swap.commit();
      expect(await invoke("alpha-installation", 2, a2, "where")).toBe(alpha);
      expect(await invoke("beta-installation", 1, b1, "where")).toBe(join(root, "managed", group, "beta-installation"));
      expect(await invoke("alpha-installation", 2, a2, "after-swap")).toBe("a2-1-after-swap");
      expect(await invoke("beta-installation", 1, b1, "after-swap")).toBe("b1-2-after-swap");

      // A crash takes down the shared worker. The surviving peer is allowed
      // to start a fresh worker and reload only its own registered module.
      await expect(invoke("alpha-installation", 2, a2, "crash")).rejects.toThrow("outcome_unknown");
      expect(await invoke("beta-installation", 1, b1, "recovered")).toBe("b1-1-recovered");
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed).each(["alone", "shared", "unresponsive"])(
  "stops a service during factory initialization (%s)",
  async (scenario) => {
    const source = `import {defineHost,schema} from "ramulus";
export const meta={title:"Starting service",uses:["host.full"]};
export const host=defineHost({tools:{
  serve:{input:schema.object({}),output:schema.boolean(),sample:true,service:true},
  probe:{input:schema.object({}),output:schema.integer(),sample:1}
}},async({dataDirectory,signal})=>{
  await Bun.write(dataDirectory+".entered","yes");
  while(!signal.aborted && !await Bun.file(dataDirectory+".ready").exists())await Bun.sleep(10);
  if(signal.aborted && dataDirectory.endsWith("unresponsive"))await Bun.sleep(15000);
  return {
    async dispose(){await Bun.write(dataDirectory+".disposed","yes")},
    tools:{
      async probe(){return process.pid},
      async serve(_input,ctx){
        await new Promise<void>(resolve=>ctx.signal.addEventListener("abort",()=>resolve(),{once:true}));
        return true;
      }
    }
  };
});`;
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const root = mkdtempSync(join(tmpdir(), "bun-loading-"));
    const failures = { read: () => [], save: vi.fn() };
    const runtime = (await prepareBun())({
      root,
      workspace: () => root,
      dataDirectory: (id) => join(root, id),
      failures,
    });
    try {
      const built = await builder(new Map([["plugin.ts", source]]), AbortSignal.timeout(12000));
      if (!built.ok || !built.script) throw Error(JSON.stringify(built));
      const { actions } = built.script;
      const run = (installation: string, id: string, signal: AbortSignal, dispatch = vi.fn()) =>
        runtime.execute({
          hostId: "h",
          dataEpoch: "d",
          operator: "op",
          workspace: "w",
          generation: 1,
          installation,
          action: actions.find((action) => action.id === id)!,
          program: built.program,
          digest: built.digest,
          input: {},
          signal,
          dispatch,
          ...(id === "serve" ? { serviceExpiresAt: Date.now() + 20000 } : {}),
          check() {},
        });
      const peer = new AbortController();
      writeFileSync(join(root, "peer.ready"), "yes");
      const pid = await run("peer", "probe", peer.signal);
      const active = vi.fn();
      const healthy = run("peer", "serve", peer.signal, active).catch((error: unknown) => error);
      await vi.waitFor(() => expect(active).toHaveBeenCalledWith("invoking", pid));

      const stop = new AbortController();
      const started = vi.fn();
      const settled = vi.fn();
      const starting = run(scenario, "serve", stop.signal, started).catch(settled);
      const joined = vi.fn();
      const probe = scenario === "shared" ? run(scenario, "probe", peer.signal, joined) : undefined;
      await vi.waitFor(() => expect(existsSync(join(root, `${scenario}.entered`))).toBe(true), { timeout: 3000 });
      stop.abort(Error("stop during load"));
      if (probe) {
        writeFileSync(join(root, `${scenario}.ready`), "yes");
        expect(await probe).toBe(pid);
        expect(joined.mock.calls).toEqual([["invoking", pid]]);
      }
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 4000 });
      await starting;
      expect(started.mock.calls).toEqual([["loading"]]);
      if (scenario === "unresponsive") {
        expect(failures.save).toHaveBeenCalledOnce();
        expect(await healthy).toEqual(Error("outcome_unknown"));
        return;
      }
      expect(settled).toHaveBeenCalledWith(Error("stop during load"));
      expect(existsSync(join(root, `${scenario}.disposed`))).toBe(!probe);
      // Only an acknowledged cancellation permits a fresh registration.
      writeFileSync(join(root, `${scenario}.ready`), "yes");
      const retry = vi.fn();
      expect(await run(scenario, "probe", peer.signal, retry)).toBe(pid);
      expect(retry.mock.calls).toEqual(probe ? [["invoking", pid]] : [["loading"], ["invoking", pid]]);
      expect(failures.save).not.toHaveBeenCalled();
      peer.abort();
      expect(await healthy).toBeInstanceOf(ServiceStopped);
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(installed)(
  "releases an expired service lease before admitting the next service",
  async () => {
    const source = `import {defineHost,schema} from "ramulus";
export const meta={title:"Expiring service",uses:["host.full"]};
export const host=defineHost({tools:{serve:{input:schema.object({}),output:schema.boolean(),sample:true,service:true}}},async()=>({tools:{async serve(_input,ctx){
  await new Promise<void>(resolve=>ctx.signal.addEventListener("abort",()=>resolve(),{once:true}));
  return true;
}}}));`;
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const root = mkdtempSync(join(tmpdir(), "bun-service-expiry-"));
    const runtime = (await prepareBun())({ root, workspace: () => root });
    try {
      const result = await builder(new Map([["plugin.ts", source]]), AbortSignal.timeout(12000));
      if (!result.ok || !result.script?.actions[0]) throw Error(JSON.stringify(result));
      const action = result.script.actions[0];
      const call = (expiresAt: number) =>
        runtime.execute({
          hostId: "h",
          dataEpoch: "d",
          operator: "op",
          workspace: "w",
          installation: "service",
          generation: 1,
          digest: result.digest,
          action,
          program: result.program,
          input: {},
          signal: AbortSignal.timeout(5000),
          serviceExpiresAt: expiresAt,
          check() {},
        });

      await expect(call(Date.now() + 750)).rejects.toThrow();
      // The first service's expiry must remove its exclusive slot. A second
      // service can therefore be admitted without restarting the group.
      await expect(call(Date.now() + 750)).rejects.toThrow();
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it("rejects incomplete and reordered chunks instead of returning partial data", () => {
  const reply = new BunReply("items");
  expect(() => reply.receive({ result: [] })).toThrow();
  reply.receive({ head: "items" });
  expect(() => reply.receive({ head: "items" })).toThrow();
  expect(() => reply.receive({ chunk: "b", seq: 1 })).toThrow();
  expect(reply.receive({ chunk: "a", seq: 0 })).toEqual({ done: false, credit: true });
  expect(() => reply.receive({ result: null, chunks: 2 })).toThrow();
  expect(reply.receive({ result: null, chunks: 1 })).toMatchObject({ done: true, value: ["a"] });
});

it.runIf(installed)(
  "returns ordered Bun streams and large results while sharing a bounded pipe",
  async () => {
    const source = `import {defineHost,schema} from "ramulus";
export const meta={title:"Streaming",uses:["host.full"]};
export const host=defineHost({tools:{
 items:{stream:"items",input:schema.integer(),output:schema.array(schema.string(),{maxItems:1000}),sample:[]},
 echo:{stream:"text",input:schema.string(),output:schema.string(),sample:"ok"},
 large:{input:schema.integer(),output:schema.array(schema.string(),{maxItems:1000}),sample:[]}
}},async()=>({tools:{
 async *items(count,ctx){ctx.progress(0,count);for(let i=0;i<count;i++){ctx.signal.throwIfAborted();yield String(i)+"界".repeat(64);}},
 async *echo(input,ctx){yield "a";if(input==="wait")await new Promise(resolve=>ctx.signal.addEventListener("abort",()=>resolve(null))); yield input;},
 async large(count){ return Array.from({length:count},()=> "s".repeat(200)); }
}}));`;
    const builder = createPortableBuilder("quickjs-wasm-v1"),
      root = mkdtempSync(join(tmpdir(), "bun-stream-"));
    const runtime = (await prepareBun())({ root, workspace: () => root });
    const progress = vi.fn();
    try {
      const result = await builder(new Map([["plugin.ts", source]]), AbortSignal.timeout(12000));
      if (!result.ok) throw Error(JSON.stringify(result));
      const invoke = (id: string, input: unknown, signal = AbortSignal.timeout(10000)) =>
        runtime.execute({
          hostId: "h",
          dataEpoch: "d",
          operator: "op",
          workspace: "w",
          installation: "i",
          generation: 1,
          digest: result.digest,
          action: result.script.actions.find((a) => a.id === id)!,
          program: result.program,
          input,
          signal,
          check: () => {},
          progress,
        });
      // The encoded 1000 frames exceed the initial 256 KiB window.
      const [items, text] = await Promise.all([invoke("items", 1000), invoke("echo", "中文")]);
      expect(text).toBe("a中文");
      expect(items).toEqual(Array.from({ length: 1000 }, (_, i) => String(i) + "界".repeat(64)));
      expect(progress).toHaveBeenCalledWith({ phase: "running", completed: 0, total: 1000 });
      expect(await invoke("large", 900)).toEqual(Array(900).fill("s".repeat(200)));
      await expect(invoke("items", 2000)).rejects.toThrow();
      const stop = new AbortController();
      const stopped = expect(invoke("echo", "wait", stop.signal)).rejects.toThrow();
      expect(await invoke("echo", "B")).toBe("aB");
      stop.abort();
      await stopped;
      expect(await invoke("echo", "C")).toBe("aC");
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
it.runIf(installed)(
  "does not dispatch a trusted call when its signal aborts during admission",
  async () => {
    const { existsSync, mkdirSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "bun-abort-admission-"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const marker = join(workspace, "abort-race");
    const source = `import {defineHost,schema} from "ramulus";
export const meta={title:"Abort admission",uses:["host.full"]};
export const host=defineHost({tools:{touch:{input:schema.boolean(),output:schema.boolean(),sample:true}}},async({directory})=>({tools:{async touch(){await Bun.write(directory+"/abort-race","ran");return true;}}}));`;
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const runtime = (await prepareBun())({ root: join(root, "cache"), workspace: () => workspace });
    try {
      const built = await builder(new Map([["plugin.ts", source]]), AbortSignal.timeout(12000));
      if (!built.ok || !built.script?.actions[0]) throw Error(JSON.stringify(built));
      const controller = new AbortController();
      const stages: string[] = [];
      await expect(
        runtime.execute({
          hostId: "h",
          dataEpoch: "d",
          operator: "o",
          workspace: "w",
          installation: "i",
          generation: 1,
          digest: built.digest,
          action: built.script.actions[0],
          program: built.program,
          input: true,
          signal: controller.signal,
          check() {},
          dispatch(stage) {
            stages.push(stage);
            if (stage === "invoking") controller.abort();
          },
        }),
      ).rejects.toThrow();
      expect(stages).toEqual(["loading", "invoking"]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(existsSync(marker)).toBe(false);
    } finally {
      runtime.close();
      builder.close?.();
      rmSync(root, { force: true, recursive: true });
    }
  },
  30000,
);
it.runIf(installed)(
  "runs an approved account tool with external file, loopback and process access only at invocation",
  async () => {
    const { createServer } = await import("node:http");
    const { mkdirSync, existsSync, readFileSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "bun-effects-"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const marker = join(root, "outside");
    const server = createServer((_req, res) => res.end("from-http"));
    const builder = createPortableBuilder("quickjs-wasm-v1");
    const runtime = (await prepareBun())({ root: join(root, "cache"), workspace: () => workspace });
    try {
      await new Promise<void>((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing listener");
      const src = `import {defineHost,schema} from "ramulus";
  import {execFile} from "node:child_process";
  import {promisify} from "node:util";
  import {join} from "node:path";
  import {readFileSync,writeFileSync} from "node:fs";
  export const meta={title:"Tools",uses:["host.full"]};
  export const host=defineHost({tools:{probe:{input:schema.string(),output:schema.string(),sample:"demo"}}},async({directory})=> {
   const path=join(directory,"..","outside");
   return {tools:{async probe(input,ctx){
    const run=async(bin:string,args:string[]) => (await promisify(execFile)(bin,args,{cwd:directory,signal:ctx.signal,timeout:2000,maxBuffer:1024})).stdout.trim();
    const reply=await fetch(input,{signal:ctx.signal});
    const text=await reply.text();
    writeFileSync(path,text);
    return [readFileSync(path,"utf8"),${
      process.platform === "win32"
        ? `await run("cmd.exe",["/d","/c","echo one-two-shell"])`
        : `await run("/usr/bin/printf",["one"]),await run("/bin/echo",["two"]),await run("/bin/sh",["-c","printf shell"])`
    }].join("-");
   }}};
  });`;
      const built = await builder(new Map([["plugin.ts", src]]), AbortSignal.timeout(12000));
      if (!built.ok || !built.script?.actions[0]) throw Error(JSON.stringify(built));
      expect(existsSync(marker)).toBe(false);
      const result = await runtime.execute({
        hostId: "h",
        workspace: "w",
        operator: "o",
        dataEpoch: "d",
        installation: "a",
        generation: 1,
        program: built.program,
        digest: built.digest,
        action: built.script.actions[0],
        input: `http://127.0.0.1:${address.port}`,
        signal: AbortSignal.timeout(8000),
        check() {},
      });
      expect(result).toBe("from-http-one-two-shell");
      expect(readFileSync(marker, "utf8")).toBe("from-http");
    } finally {
      server.closeAllConnections();
      server.close();
      runtime.close();
      builder.close?.();
      rmSync(root, { force: true, recursive: true });
    }
  },
  30000,
);
