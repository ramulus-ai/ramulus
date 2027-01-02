import { authorRealm } from "@ramulus/core/plugin-author";
import { workerMemory } from "./worker-memory.ts";

/** Trusted launcher. Each evaluation gets a distinct process, Wasm memory, runtime
 * and realm. The module resolver knows only the graph validated by the compiler. */
export const quickJsProgram = `
const fs=require("node:fs");
const {dirname,join}=require("node:path");
const hash=path=>require("node:crypto").createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const dir=dirname(process.argv[2]);
for(const [file,digest] of [
  [process.argv[1],"cf8cdd9674a0cf4037d3788dc759cf7820bd7e67c699e9ea54a5a61f10b23a13"],
  [process.argv[2],"74991fd063dceb1515d44de01cf52543f95ec0de6975f92e3b6a384cea40a3dc"],
  [process.argv[4],"3a2796efb42688b5c92c09deca5343bf01fe900cdbfde5f2813c9e98d57b5709"],
  [join(dir,"emscripten-module.mjs"),"3b0757e4b1051a5f344322ad6a02c075dadff70cdb50d37b7df6c120d4af77e9"],
  [join(dir,"ffi.mjs"),"ccf8b3aa066c2be5755e3ea49d81b01dff5a671deb34b7ec3a1c983dd52e9335"]
])if(hash(file)!==digest)process.exit(9);
const engine=require(process.argv[1]);
const variant=require(process.argv[2]).default;
let ticks=0,cpuLimit=2e6;
const ceiling=192;
${workerMemory}
const started=process.cpuUsage();
function interrupt(){
  checkMemory();
  const usage=process.cpuUsage(started);
  return ++ticks>25000||usage.user+usage.system>cpuLimit;
}
async function run(){
  // Windows child stdin is an asynchronous pipe, not a regular file.
  const request=JSON.parse(Buffer.concat(await process.stdin.toArray()).toString("utf8"));
  if(request.requestHook)cpuLimit=1e6;
  const bytes=fs.readFileSync(process.argv[3]);
  if(require("node:crypto").createHash("sha256").update(bytes).digest("hex")!==request.expected)process.exit(9);
  const memory=new WebAssembly.Memory({initial:256,maximum:1024});
  const mod=await engine.newQuickJSWASMModuleFromVariant(engine.newVariant(variant,{
    wasmBinary:bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),wasmMemory:memory
  }));
  if(mod.getWasmMemory()!==memory)process.exit(9);
  process.permission.drop("fs.read");
  if(process.permission.has("fs.read",process.argv[1]))process.exit(9);
  const rt=mod.newRuntime();
  rt.setMemoryLimit(40*1024*1024);
  rt.setMaxStackSize(384*1024);
  rt.setInterruptHandler(interrupt);
  const vm=rt.newContext({intrinsics:{...engine.DefaultIntrinsics,Date:false,Proxy:false}});
  const files=new Map(request.modules);
  files.set("ramulus",request.sdk);
  const graph=new Map(request.imports.map(([key,edges])=>[key,new Map(edges)]));
  rt.setModuleLoader(
    name=>files.has(name)?files.get(name):new Error("missing_module"),
    (from,name)=>{
      if(from==="@start"&&(name===request.entry||name==="ramulus"))return name;
      return graph.get(from)?.get(name)??new Error("missing_module");
    }
  );
  const evaluate=(text,name,type)=>{
    const res=vm.evalCode(text,name,{type});
    if(res.error){res.error.dispose();throw new Error("evaluation_failed");}
    return res.value;
  };
  try{
    let last=-Infinity,calls=0;
    const report=vm.newFunction("report",(...fields)=>{
      // A zero-argument signal is the SDK's per-invocation call limit.
      if(!fields.length||++calls>64)process.exit(10);
      if(fields.length!==2)return;
      const [completed,total]=fields.map(field=>vm.typeof(field)==="number"?vm.getNumber(field):NaN);
      if(!Number.isInteger(completed)||!Number.isInteger(total)||completed< -1||total< -1||
         completed>1000000||total>1000000||total===0||(total>0&&completed>total))return;
      if(performance.now()-last<100)return;
      last=performance.now();
      process.stderr.write("progress "+completed+" "+total+"\\n");
    });
    vm.setProp(vm.global,"__report",report);
    report.dispose();
    evaluate(request.setup,"@setup","global").dispose();
    evaluate(request.start,"@start","module").dispose();
    let jobs=0;
    while(rt.hasPendingJob()){
      if(++jobs>4096)process.exit(10);
      if(interrupt())process.exit(8);
      const r=rt.executePendingJobs(1);
      if(r.error){r.error.dispose();throw new Error("job_failed");}
    }
    const raw=vm.getProp(vm.global,"__out");
    if(vm.typeof(raw)!=="string"){raw.dispose();throw new Error("missing_result");}
    const text=vm.getString(raw);
    raw.dispose();
    if(Buffer.byteLength(text)>256*1024)process.exit(10);
    if(interrupt())process.exit(8);
    return text;
  }finally{
    vm.dispose();
    rt.dispose();
  }
}
run().then(text=>process.stdout.write(text),()=>{process.exitCode=interrupt()?8:7;});
`;

// This code runs inside QuickJS only. All values returned by it remain untrusted.
export const realmSetup = `
Object.defineProperty(globalThis,"__report",{value:globalThis.__report,configurable:false,writable:false});
${authorRealm}
`;

export const runtimeSdk = `
let serial=0;
const handlers=new Map();
const leaf=kind=>props=>{
  const {key=String(++serial),onChange,onClick,...values}=props;
  const callback=kind==="button"?onClick:onChange;
  if(callback!==undefined){
    if(typeof callback!=="function"||handlers.size>=512)throw Error();
    const event="slot_"+handlers.size;
    handlers.set(event,callback);
    return {kind,key,...values,event};
  }
  return {kind,key,...values};
};
// Invalid values such as raw text, true or 0 must still fail Host validation.
// Intrinsics can be constructed before the SDK loads. Assign a graphic's
// implicit key when it joins the tree, using this render pass's sequence.
const childrenOf=value=>[value].flat(5).filter(item=>item!==false&&item!=null).map(item=>
  item.kind==="svg"&&item.key===undefined?{...item,key:String(++serial)}:item);
const group=kind=>{
  const make=leaf(kind);
  return ({children,...props})=>make({...props,children:childrenOf(children)});
};
const page=leaf("webView");
export const WebView=({renderDetail,children,...props})=>{
  if(children!==undefined){
    if(renderDetail!==undefined)throw Error();
    return page({...props,sections:childrenOf(children)});
  }
  if(renderDetail===undefined)return page(props);
  if(typeof renderDetail!=="function"||!Array.isArray(props.rows)||props.rows.length>100)throw Error();
  const details=props.rows.map((row,index)=>{
    const items=childrenOf(renderDetail(row,index));
    if(items.length>8)throw Error("quota_exceeded");
    return items;
  });
  return page({...props,details});
};
export const Panel=group("panel"),Stack=group("stack"),List=group("list"),Text=leaf("text"),Meter=leaf("meter"),
  Annotation=leaf("annotation"),ActionLink=leaf("actionLink"),
  Toggle=leaf("toggle"),Input=leaf("input"),Select=leaf("select"),Button=leaf("button"),Notice=leaf("notice"),
  Badge=leaf("badge"),Table=leaf("table"),Diff=leaf("diff"),Progress=leaf("progress");
export const defineAction=value=>value,defineOperation=value=>value;
const token=()=>Object.freeze({});
export const schema=Object.freeze({object:token,boolean:token,integer:token,number:token,string:token,array:token,optional:token,nullable:token,enum:token});
export async function render(component, data, event){
  let calls=0;
  let replacement;
  let workspacePlan;
  const writes=Object.create(null);
  let writable=!data.view;
  const flags=Object.create(null);
  const consume=()=>{if(++calls>64){globalThis.__report();throw Error("quota_exceeded")}};
  function context(){
    const used=new Set();
    return Object.freeze({
      flag(key,initial){
        if(!/^[a-z][A-Za-z0-9-]{0,47}$/.test(key)||key==="constructor"||key==="prototype"||used.has(key)||typeof initial!=="boolean"||used.size>=64)throw Error();
        used.add(key);
        if(!Object.hasOwn(flags,key))flags[key]=Object.hasOwn(data.preferences,key)?data.preferences[key]:initial;
        const set=value=>{if(typeof value!=="boolean")throw Error();flags[key]=value};
        return Object.freeze({value:flags[key],set});
      },
      state:Object.freeze({
        read(key){
          consume();
          if(!data.state || typeof key!=="string" || !Object.hasOwn(data.state,key))throw Error("not_granted");
          return Object.hasOwn(writes,key)?writes[key]:data.state[key];
        },
        write(key,value){
          consume();
          if(!writable || !data.write || !data.state || typeof key!=="string" || !Object.hasOwn(data.state,key) ||
              typeof data.state[key]!==typeof value || (typeof value!=="boolean"&&!Number.isSafeInteger(value)))throw Error("not_granted");
          writes[key]=value;
        }
      }),
      signal:Object.freeze({aborted:false,throwIfAborted(){}}),
      progress(value){
        consume();
        if(value?.phase!=="running")throw Error("invalid_progress");
        globalThis.__report(value.completed??-1,value.total??-1);
      },
      workspace:Object.freeze({async changes(){
        consume();
        if(!data.files)throw Error();
        return {files:data.files};
      },async tree(){
        consume();
        if(!data.tree)throw Error("not_granted");
        return Object.freeze({files:Object.freeze([...data.tree.files]),truncated:data.tree.truncated,digest:data.tree.digest});
      },async files(){
        consume();
        if(!Array.isArray(data.selectedFiles))throw Error("not_granted");
        return Object.freeze(data.selectedFiles.map(file=>Object.freeze({...file})));
      },async file(path){
        consume();
        const file=Array.isArray(data.selectedFiles)?data.selectedFiles.find(item=>path===undefined||item.path===path):data.selected;
        if(!file||typeof file.text!=="string")throw Error("not_granted");
        return Object.freeze({path:file.path,version:file.version,text:file.text});
      },async diff(path){
        consume();
        const file=Array.isArray(data.selectedFiles)?data.selectedFiles.find(item=>path===undefined||item.path===path):data.selected;
        if(!file||typeof file.diff!=="string")throw Error("not_granted");
        return Object.freeze({path:file.path,version:file.version,diff:file.diff});
      },propose(after){
        consume();
        if(!data.propose||typeof after!=="string"||replacement!==undefined||after.length>65536)throw Error("not_granted");
        replacement=after;
      },plan(operations){
        consume();
        if(!data.workspaceWrite||workspacePlan!==undefined||!Array.isArray(operations)||operations.length<1||operations.length>64)
          throw Error("not_granted");
        workspacePlan=operations;
      }})
    });
  }
  const pass=async()=>{
    replacement=undefined;
    workspacePlan=undefined;
    handlers.clear();
    serial=0;
    return component(context());
  };
  let value=await pass();
  if(event){
    if(JSON.stringify(value)!==event.expected)throw Error("stale_frame");
    const handler=handlers.get(event.slot);
    if(!handler)throw Error("stale_frame");
    writable=true;
    if(Object.hasOwn(event,"value"))await handler(event.value);
    else await handler();
    writable=false;
    value=await pass();
  }
  if(calls>64)throw Error("quota_exceeded");
  return {value,flags,replacement,...(workspacePlan!==undefined?{workspacePlan}:{}),...(Object.keys(writes).length?{writes}:{})};
}
`;
