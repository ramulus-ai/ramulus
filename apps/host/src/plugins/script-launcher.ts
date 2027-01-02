import { execFile } from "node:child_process";
import { parse } from "node:path";
import { promisify } from "node:util";
import { checkDarwinSandbox, darwinPluginProcess } from "./darwin-sandbox.ts";
import { pluginNode } from "./plugin-node.ts";

// Node 24 permissions do not restrict sockets. Limit the trusted Node side
// to the modules the pinned compiler and Wasm bootstrap actually load. The
// untrusted code boundary remains QuickJS/Wasm, never Node's module hooks.
// Keep this prelude small to leave room for the compiler on Windows.
const restrictModules = `
import {registerHooks} from "node:module";
import {pathToFileURL} from "node:url";
import {dirname,join} from "node:path";
for(const key of Object.keys(process.env))delete process.env[key];
for(const key of ["fetch","WebSocket","EventSource"])delete globalThis[key];
for(const key of ["getBuiltinModule","binding","_linkedBinding","dlopen"])delete process[key];
const files=[process.argv[1]];
if(process.argv[4]){
  const dir=dirname(process.argv[2]);
  files.push(process.argv[2],process.argv[4],join(dir,"emscripten-module.mjs"),join(dir,"ffi.mjs"));
}
const allowed=new Set(files.filter(Boolean).map(file=>pathToFileURL(file).href));
for(const name of ["fs","crypto","path","os","readline","perf_hooks","zlib","module","url"])allowed.add("node:"+name);
registerHooks({resolve(name,context,next){
  const result=next(name,context);
  if(!allowed.has(result.url))throw Error("restricted_module");
  return result;
}});
`;
const preload = `--import=data:text/javascript;base64,${Buffer.from(restrictModules).toString("base64")}`;

function portableProcess(args: string[]) {
  const executable = pluginNode();
  return {
    executable,
    args: [
      process.platform === "win32" ? "--openssl-config=NUL" : "--openssl-config=/dev/null",
      "--no-global-search-paths",
      preload,
      ...args,
    ],
    cwd: parse(executable).root,
    // child_process otherwise forwards coverage paths even with an empty env.
    env: { NODE_V8_COVERAGE: undefined } as NodeJS.ProcessEnv,
  };
}

/** Only fixed launcher programs and installed toolchain paths go in argv.
 * The Host sends the virtual project or guest request exclusively over stdin. */
export function scriptProcess(args: string[], files: readonly string[]) {
  if (files.some((file) => file.includes("*"))) throw Error("isolation_unavailable");
  const restricted = ["--permission", "--disable-proto=throw", "--disallow-code-generation-from-strings", ...args];
  if (process.platform === "darwin") return darwinPluginProcess(restricted, files);
  if (process.platform === "linux" || process.platform === "win32") return portableProcess(restricted);
  throw Error("isolation_unavailable");
}

export async function checkScriptSandbox(signal: AbortSignal) {
  if (process.platform === "darwin") return checkDarwinSandbox(signal);
  const probe = `
    const fs=require("node:fs");
    if(Object.keys(process.env).length || globalThis.fetch || globalThis.WebSocket ||
      process.getBuiltinModule || process.binding || process.dlopen)process.exit(1);
    try { fs.statSync(process.execPath); process.exit(2); }
    catch(error) { if(error.code!=="ERR_ACCESS_DENIED")process.exit(3); }
    for(const scope of ["child","worker","addons","wasi","fs.write"])
      if(process.permission.has(scope))process.exit(4);
    for(const name of ["node:net","http","node:child_process","node:worker_threads"]){
      try { require(name); process.exit(5); }
      catch(error) { if(error.message!=="restricted_module")process.exit(6); }
    }
    import("node:dns").then(()=>process.exit(7),error=>{
      if(error.message!=="restricted_module")process.exit(8);
      process.stdout.write("confined");
    });
  `;
  const { executable, args, cwd, env } = scriptProcess(["--input-type=commonjs", "-e", probe], []);
  const { stdout } = await promisify(execFile)(executable, args, {
    cwd,
    env,
    signal,
    timeout: 6000,
    killSignal: "SIGKILL",
    maxBuffer: 2048,
    windowsHide: true,
  });
  if (stdout !== "confined") throw Error("isolation_unavailable");
}
