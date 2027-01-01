import { authorRealm } from "@ramulus/core/plugin-author";
import { DefaultIntrinsics, type QuickJSWASMModule } from "quickjs-emscripten-core";

// Executed inside QuickJS. Closures, the callback table and page state live
// exactly as long as the inspector. Never give a guest a browser function.
const sdk = `
let serial=0;
const handlers=[];
const leaf=kind=>({key=String(++serial),...props})=>({kind,key,...props});
const group=kind=>({children,...props})=>leaf(kind)({...props,children:[children].flat(5)
  .filter(item=>item!==false&&item!=null).map(item=>item.kind==="svg"&&item.key===undefined?{...item,key:String(++serial)}:item)});
export const Panel=group("panel"), Stack=group("stack"), List=group("list"),
  Text=leaf("text"), Badge=leaf("badge"), Meter=leaf("meter"), Notice=leaf("notice"), Progress=leaf("progress");
const control=(kind,props,callback)=>{
  if(typeof callback!=="function"||handlers.length>=512)throw Error();
  const event=String(handlers.length);
  handlers.push({callback,checked:props.checked});
  return leaf(kind)({...props,event});
};
export const Button=({onClick,...props})=>control("button",props,onClick);
export const Toggle=({onChange,...props})=>control("toggle",props,onChange);
export const definePage=create=>create;
export function start(create){
  const draw=create(JSON.parse(globalThis.__sample));
  return index=>{
    if(index!==undefined){
      const {callback,checked}=handlers[index];
      const result=checked===undefined?callback():callback(!checked);
      if(result?.then)throw Error();
    }
    handlers.length=serial=0;
    return JSON.stringify(draw());
  };
}
`;

export type PageInput = {
  locale: string;
  columns: readonly string[];
  rows: readonly (readonly (string | number)[])[];
};

/** One module instance per Worker. The parent owns an independent deadline
 * and verifies the entire returned tree before forwarding it to the window. */
export function createPageRealm(engine: QuickJSWASMModule, code: string, data: PageInput) {
  const rt = engine.newRuntime();
  rt.setMemoryLimit(12 * 1024 * 1024);
  rt.setMaxStackSize(256 * 1024);
  let deadline = 0;
  rt.setInterruptHandler(() => performance.now() >= deadline);
  rt.setModuleLoader((name) =>
    name === "ramulus" ? sdk : name === "page.tsx" ? code : { error: new Error("missing_module") },
  );
  const vm = rt.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false, Proxy: false } });
  const dispose = () => {
    vm.dispose();
    rt.dispose();
  };
  function evaluate(text: string, name: string, type: "module" | "global") {
    const result = vm.evalCode(text, name, { type });
    if (result.error) {
      result.error.dispose();
      throw new Error("page_failed");
    }
    return result.value;
  }
  try {
    deadline = performance.now() + 500;
    evaluate(authorRealm, "@setup", "global").dispose();
    const sample = vm.newString(JSON.stringify(data));
    vm.setProp(vm.global, "__sample", sample);
    sample.dispose();
    evaluate(
      'import {start} from "ramulus"; import create from "page.tsx"; globalThis.__draw=start(create);',
      "@page",
      "module",
    ).dispose();
    return {
      dispose,
      draw(event?: number) {
        if (event !== undefined && (!Number.isSafeInteger(event) || event < 0 || event >= 512))
          throw new Error("invalid_event");
        deadline = performance.now() + 200;
        // Only the validated ordinal crosses in. The page owns the next
        // toggle value. No input, HTML or messages can reach the evaluator.
        const raw = evaluate(`globalThis.__draw(${event ?? ""})`, "@draw", "global");
        try {
          if (vm.typeof(raw) !== "string" || rt.hasPendingJob()) throw new Error("invalid_frame");
          const result = vm.getString(raw);
          if (result.length > 256 * 1024) throw new Error("oversize_frame");
          return result;
        } finally {
          raw.dispose();
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
