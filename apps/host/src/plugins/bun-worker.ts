import { pluginSourceLimits } from "@ramulus/core";

// This program runs only inside a pinned Bun process, never in the Node Host.
// A group shares the OS account. Its pipes provide routing, not a sandbox.
export const trustedSdk = `
export const defineHost=(description,factory)=>({description,factory});
export const schema=Object.freeze(Object.fromEntries(
  ["object","integer","number","string","boolean","array","enum","optional","nullable"].map(name=>[name,()=>null])
));
`;
export const bunWorker = String.raw`
import {spawnSync} from "node:child_process";
import {lstatSync,rmdirSync,unlinkSync} from "node:fs";
import {basename,dirname,join} from "node:path";
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";
// Dynamic imports need the files until the process stops. On pipe loss the
// Host cannot clean up, so remember only the files it staged before import.
// Never enumerate a workspace, sweep sibling workers or follow a replacement.
const scratch=process.cwd(),owner=process.argv[2],stages=[];
const identity=(path,dir)=>{
  try{
    const st=lstatSync(path,{bigint:true});
    if(dir?st.isDirectory():st.isFile())return st.dev+":"+st.ino;
  }catch{}
};
function remember(dir,tag,names){
  if(!owner||!tag||identity(scratch,true)!==owner||identity(dir,true)!==tag)throw Error();
  const files=names.map(name=>{
    const path=join(dir,name),id=identity(path,false);
    if(!id)throw Error();
    return {path,id};
  });
  stages.push({dir,tag,files});
}
if(owner)remember(scratch,owner,["worker.mjs","bunfig.toml"]);
function releaseStages(){
  if(!owner||identity(scratch,true)!==owner)return;
  for(const {dir,tag,files} of stages.reverse()){
    if(identity(dir,true)!==tag)continue;
    for(const {path,id} of files){
      if(identity(path,false)===id)try{unlinkSync(path)}catch{}
    }
    try{rmdirSync(dir)}catch{}
  }
}
const output=process.stdout.write.bind(process.stdout);
const limits={protocol:1,frame:65536,window:262144,features:["chunks","progress","abort"]};
const size=limits.frame;
const tools=new Map(), active=new Map();
let runtime;
const encode=(id,data)=>{
  const line=JSON.stringify({id,runtime,...data})+"\n";
  if(Buffer.byteLength(line)>size)throw Error();
  return line;
};
const send=(id,data)=>output(encode(id,data));
async function runTool(id,tool,params,flow){
  const {signal}=flow.controller;
  let seq=0, bytes=0, last=-Infinity;
  const progress=(completed,total)=>{
    if(!Number.isSafeInteger(completed)||!Number.isSafeInteger(total)||total<1||completed<0||completed>total||total>1000000)throw Error();
    if(!active.has(id)||signal.aborted||performance.now()-last<(params.service?15000:100))return;
    last=performance.now();
    send(id,{progress:{phase:"running",completed,total}});
  };
  const emit=async(value)=>{
    signal.throwIfAborted();
    if(seq>=2048||value===undefined)throw Error();
    const line=encode(id,{chunk:value,seq:seq++});
    const cost=Buffer.byteLength(line);
    bytes+=Buffer.byteLength(typeof value==="string"?value:JSON.stringify(value));
    if(bytes>limits.window+4096)throw Error();
    while(flow.credit<cost){
        await new Promise(resolve=>{flow.wake=resolve});
        signal.throwIfAborted();
    }
    flow.credit-=cost;
    if(!output(line))await new Promise(resolve=>process.stdout.once("drain",resolve));
  };
  const result=await tool(params.input,{signal,progress});
  if(params.service&&signal.aborted){send(id,{stopped:true});return;}
  signal.throwIfAborted();
  if(result===undefined)throw Error();
  if(params.stream){
    if(typeof result?.[Symbol.asyncIterator]!=="function")throw Error();
    send(id,{head:params.stream});
    for await(const value of result){
      if(params.stream==="text"&&typeof value!=="string")throw Error();
      await emit(value);
    }
  }else{
    const raw=JSON.stringify(result);
    if(!raw||Buffer.byteLength(raw)>limits.window)throw Error();
    if(Buffer.byteLength(raw)<size-512){
      output('{"id":'+JSON.stringify(id)+',"runtime":'+JSON.stringify(runtime)+',"result":'+raw+'}\n');
      return;
    }
    send(id,{head:"json"});
    for(let i=0;i<raw.length;i+=8192)await emit(raw.slice(i,i+8192));
  }
  signal.throwIfAborted();
  send(id,{result:null,chunks:seq});
}
const keyOf=({installation,generation})=>JSON.stringify([installation,generation]);
const receive=async({id,method,params,installation,generation,runtime:expected})=>{
  if(method==="init"&&!runtime&&params.protocol===1&&Bun.version===params.version){
    runtime=expected;
    send(id,{result:limits});
    return;
  }
  if(!runtime||runtime!==expected)process.exit(2);
  if(method==="ping"){send(id,{result:true});return;}
  if(method==="abort"||method==="credit"){
    const flow=active.get(id);
    if(!flow)return;
    if(method==="abort")flow.controller.abort();
    else {
      if(!Number.isSafeInteger(params)||params<=0||flow.credit+params>limits.window)process.exit(2);
      flow.credit+=params;
    }
    flow.wake?.();
    flow.wake=undefined;
    return;
  }
  const controller=new AbortController();
  const signal=controller.signal;
  const flow={controller,credit:limits.window};
  active.set(id,flow);
  try{
    const key=keyOf({installation,generation});
    if(method==="load"){
      if(tools.has(key))throw Error();
      if(owner){
        const name=basename(dirname(params.path)),n=params.moduleCount;
        if(!/^module-[a-zA-Z0-9]{6}$/.test(name)||!Number.isInteger(n)||n<1||n>${pluginSourceLimits.files})throw Error();
        remember(join(scratch,name),params.stage,["api.mjs",...Array.from({length:n},(_,i)=>"m"+i+".mjs")]);
      }
      const module=await import(pathToFileURL(params.path).href);
      signal.throwIfAborted();
      const factory=params.split?module.default:module.host?.factory;
      if(typeof factory!=="function")throw Error();
      const hooks=await factory({directory:params.directory,dataDirectory:params.dataDirectory,signal},{});
      if(signal.aborted){
        try{await hooks?.dispose?.()}catch{process.exit(2)}
        signal.throwIfAborted();
      }
      const names=Object.keys(hooks.tools).sort();
      if(JSON.stringify(names)!==JSON.stringify(params.tools)||names.some(name=>typeof hooks.tools[name]!=="function")||
         Object.keys(hooks).some(k=>!["tools","dispose"].includes(k))||
         (hooks.dispose!==undefined&&typeof hooks.dispose!=="function"))throw Error();
      signal.throwIfAborted();
      tools.set(key,{hooks,controller,digest:params.digest});
      send(id,{result:names});
    }else if(method==="invoke"){
      const entry=tools.get(key);
      if(!entry||entry.digest!==params.digest||!Object.hasOwn(entry.hooks.tools,params.action))throw Error();
      await runTool(id,entry.hooks.tools[params.action].bind(entry.hooks.tools),params,flow);
    }else if(method==="dispose"){
      await Promise.allSettled([...tools.values()].map(async({controller,hooks})=>{controller.abort();await hooks.dispose?.()}));
      tools.clear();
      send(id,{result:true});
    }else throw Error();
  }catch{send(id,{error:signal.aborted?"cancelled":"failed"})}
  finally{active.delete(id)}
};
// Ordinary logging is never protocol traffic. The parent discards stderr.
globalThis.console=new (await import("node:console")).Console(process.stderr);
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on("line",line=>{
  if(Buffer.byteLength(line)>size)process.exit(2);
  void receive(JSON.parse(line)).catch(()=>process.exit(2));
});
// Reap ordinary descendants on pipe loss. Use only our live PID and the
// system tool selected before any module ran. Never signal the Host's group.
const taskkill=process.platform==="win32" ? join(process.env.SystemRoot,"System32","taskkill.exe") : null;
const group = -process.pid;
const signalGroup = process.kill.bind(process);
const lostParent = () => {
  if(taskkill)try{process.chdir(dirname(scratch))}catch{}
  try { releaseStages(); } catch { /* Cleanup must not prevent group teardown. */ }
  try {
    if(taskkill)spawnSync(taskkill,["/PID",String(-group),"/T","/F"],{stdio:"ignore",windowsHide:true,timeout:2000});
    else if(group < -1)signalGroup(group,"SIGKILL");
  }
  catch { /* no group on an unsupported launcher */ }
  process.exit(0);
};
lines.once("close",lostParent);
lines.once("error",lostParent);
`;
