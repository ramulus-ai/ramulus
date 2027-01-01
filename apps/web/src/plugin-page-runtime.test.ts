import loadModule from "@jitl/quickjs-wasmfile-release-sync/emscripten-module";
import { QuickJSFFI } from "@jitl/quickjs-wasmfile-release-sync/ffi";
import { decodePluginJson, PluginPageTree } from "@ramulus/core";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { expect, it } from "vitest";
import { createPageRealm } from "./plugin-page-runtime.ts";

const variant = {
  type: "sync",
  importFFI: async () => QuickJSFFI,
  importModuleLoader: async () => loadModule,
} as const;
const input = { locale: "en", columns: ["Name"], rows: [["Atlas"], ["Cedar"]] };
const source = `
import {definePage, Panel, Text, Button, Toggle} from "ramulus";
export default definePage(({rows,columns,locale})=>{
  let index=0, show=false;
  return ()=>__view(Panel,{title:rows[index][0]},
    __view(Button,{label:"Next",onClick:()=>{index=(index+1)%rows.length}}),
    __view(Toggle,{label:columns[0],checked:show,onChange:value=>{show=value}}),
    show&&__view(Text,{text:locale}));
});`;

it("redraws an isolated sample after a gesture and drops all local state on reopen", async () => {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const page = createPageRealm(engine, source, input);
  const render = (event?: number) => decodePluginJson(page.draw(event), PluginPageTree);
  try {
    expect(render()).toMatchObject({ title: "Atlas", children: [{ event: "0" }, { event: "1", checked: false }] });
    expect(render(0)).toMatchObject({ title: "Cedar" });
    expect(render(1)).toMatchObject({
      title: "Cedar",
      children: [{ kind: "button" }, { checked: true }, { text: "en" }],
    });
    expect(() => page.draw(-1)).toThrow("invalid_event");
    expect(() => page.draw(511)).toThrow("page_failed");
  } finally {
    page.dispose();
  }
  const next = createPageRealm(engine, source, input);
  try {
    expect(JSON.parse(next.draw()).title).toBe("Atlas");
  } finally {
    next.dispose();
  }
});

it("keeps the guest separate from browser, system and Host APIs and blocks other imports", async () => {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const page = createPageRealm(
    engine,
    `export default ()=>()=> [
    "fetch","postMessage","document","localStorage","XMLHttpRequest","WebSocket","process",
    "Bun","require","Function","eval","WebAssembly","Date","Proxy","setTimeout"
  ].filter(key=>typeof globalThis[key]!=="undefined")`,
    input,
  );
  try {
    expect(page.draw()).toBe("[]");
  } finally {
    page.dispose();
  }
  expect(() => createPageRealm(engine, 'import "fs"; export default ()=>()=>0', input)).toThrow("page_failed");
});

it("interrupts runaway redraws and refuses asynchronous state changes", async () => {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  for (const code of ["export default ()=>()=>{while(true){}}", source.replace("onClick:()=>", "onClick:async()=>")]) {
    const page = createPageRealm(engine, code, input);
    try {
      if (code.includes("onClick")) page.draw();
      expect(() => page.draw(code.includes("onClick") ? 0 : undefined)).toThrow("page_failed");
    } finally {
      page.dispose();
    }
  }
});
