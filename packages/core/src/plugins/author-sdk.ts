import type { PluginCapability } from "./manifest.ts";

export { authorRealm } from "./author-realm.ts";

/** Both the virtual module and the local editor consume this version of the SDK.
 * Keep insertion order stable. The Host hashes the emitted declarations into the lock. */
export const authorMethods = {
  "ctx.workspace": {
    changes: "():Promise<{files:readonly Change[]}>",
    /** Returns a bounded, relative-path snapshot of the current workspace. */
    tree: "():Promise<Readonly<WorkspaceTree>>",
    /** Returns the files explicitly selected and rechecked by the Host. */
    files: "():Promise<readonly WorkspaceFile[]>",
    file: "(path?:string):Promise<Readonly<WorkspaceFile & {text:string}>>",
    diff: "(path?:string):Promise<Readonly<WorkspaceFile & {diff:string}>>",
    propose: "(after:string):void",
    /** Records a Host-reviewed batch plan. It never writes during isolated execution. */
    plan: "(operations:readonly WorkspaceOperation[]):void",
  },
  "ctx.state": {
    read: "(key:string): boolean | number",
    write: "(key:string,value:boolean|number):void",
  },
  ctx: {
    flag: "(key:string,initial:boolean):{readonly value:boolean;set(value:boolean):void}",
    progress: '(value:{phase:"running";completed?:number;total?:number}):void',
  },
  schema: {
    object: "<S extends Record<string,Schema<unknown>>>(props:S):Schema<{[K in keyof S]:Value<S[K]>}>",
    integer: "(options?:{min?:number;max?:number}):Schema<number>",
    number: "(options?:{min?:number;max?:number}):Schema<number>",
    boolean: "():Schema<boolean>",
    string: "(options?:{maxBytes?:number}):Schema<string>",
    enum: "<const S extends readonly string[]>(values:S):Schema<S[number]>",
    array: "<T>(items:Schema<T>,options?:{maxItems?:number}):Schema<T[]>",
    nullable: "<T>(inner:Schema<T>):Schema<T|null>",
    optional: "<T>(inner:Schema<T>):Schema<T|undefined>",
  },
} as const;
export const authorCapabilities = [
  "workspace.changes.read",
  "workspace.directory.read",
  "workspace.files.read",
  "workspace.files.write",
  "workspace.files.watch",
  "workspace.diff.read",
  "workspace.patch.propose",
  "workspace.patch.apply",
  "model.request",
  "agent.delegate",
  "task.run",
  "git.pr.draft",
  "git.push",
  "git.stage",
  "state.read",
  "state.write",
] as const satisfies readonly PluginCapability[];

/** These actions offer a separate operator decision after a local result.
 * They never give a guest another input or a callable external API. */
export const optionalSteps = [
  "task.run",
  "git.pr.draft",
  "git.push",
  "git.stage",
  "model.request",
  "agent.delegate",
] as const satisfies readonly PluginCapability[];

function methods(name: keyof typeof authorMethods, indent: number) {
  return Object.entries(authorMethods[name])
    .map(([id, signature]) => `${" ".repeat(indent)}${id}${signature};`)
    .join("\n");
}

/** The build Host owns this virtual module. Nothing is resolved from the author's project. */
export const sdkDeclarations = `
export type Area = "staged" | "unstaged";
export type Change = Readonly<{path:string; area:Area; additions:number|null; deletions:number|null; status:string}>;
export type WorkspaceTree = Readonly<{files:readonly string[];truncated:boolean;digest:string}>;
export type WorkspaceFile = Readonly<{path:string;version:string;text?:string;diff?:string}>;
export type WorkspaceOperation = Readonly<
  | {type:"create";path:string;kind:"file";text:string}
  | {type:"create";path:string;kind:"dir"}
  | {type:"replace";path:string;text:string;expectedVersion?:string}
  | {type:"rename";from:string;to:string;expectedVersion?:string}
  | {type:"delete";path:string;expectedVersion?:string}
>;
export interface Context {
  readonly workspace: {
${methods("ctx.workspace", 4)}
  };
  readonly state: {
${methods("ctx.state", 4)}
  };
  readonly signal:{readonly aborted:boolean; throwIfAborted():void};
${methods("ctx", 2)}
}
export type Capability = ${authorCapabilities.map((name) => JSON.stringify(name)).join(" | ")};
export type ViewCapability = Exclude<Capability,${optionalSteps.map((name) => JSON.stringify(name)).join(" | ")}>;
export type ThemeVariant = {base:string;accent:string;contrast?:number};
export type PluginTheme = {light:ThemeVariant;dark:ThemeVariant};
export type PluginProvider = {protocol:"openai"|"anthropic"|"gemini";baseUrl:string;models?:readonly string[]};
export type Meta = {
  title:string;
  /** Single-line summary shown during tool discovery. */
  description?:string;
  uses:readonly (Capability|"host.full"|"tool.invoke"|"connector.call"|"network.request"|"browser.session"|"computer.window")[];
  viewUses?:readonly ViewCapability[];
  state?:Readonly<Record<string,boolean|number>>;
  stateKeys?:Readonly<Record<string,string>>;
  /** Offer the default view as an independent Workbench tab. */
  tab?:true;
  /** Supply six-digit hex colors for both appearances. */
  theme?:PluginTheme;
  /** Suggest a gateway for operator setup. Never include credentials. */
  provider?:PluginProvider;
};
export interface Schema<T> { readonly __output?:T }
type Value<T> = T extends Schema<infer S>?S:never;
export const schema:{
${methods("schema", 2)}
};
/** Static usage notes. Examples must match the input schema and are never executed. */
export type ActionDocs<I> = {description?:string;examples?:readonly {input:NoInfer<I>;description?:string}[]};
export type Action<I,O> = ActionDocs<I> & {id:string;input:Schema<I>;output:Schema<O>;uses:readonly Exclude<Capability,"git.stage"|"git.push">[];optionalUses?:readonly [${optionalSteps.map((x) => JSON.stringify(x)).join("|")}];run(ctx:Context,input:I):O|Promise<O>};
export function defineAction<I,O>(action:Action<I,O>):Action<I,O>;
/** The operator binds the implementation. A preview only ever reads the example. */
export function defineOperation(description:{id:string;opRef:"width"|"height";capability:"browser.session"|"computer.window";sample:number}):unknown;
export function defineOperation(description:{id:string;opRef:string}&({capability:"tool.invoke";sample:boolean}|{capability:"connector.call"|"network.request";sample:boolean|number|string})):unknown;
/** Host tools are statically described. A preview can use only sample data. */
export interface HostToolSpec<I,O> extends ActionDocs<I> { input: Schema<I>; output: Schema<O>; sample: O; stream?:"text"|"items"; service?:true; onRequest?:true; onEvent?:true; onResponse?:true; onUsage?:true }
export type HostSignal=AbortSignal;
export interface HostContext { readonly directory:string; readonly dataDirectory:string;readonly signal:HostSignal }
export type HostTools=Record<string,HostToolSpec<unknown,unknown>>;
type HostResult<S extends HostTools[string]> = S extends {stream:"text"}? AsyncIterable<string> : S extends {stream:"items"} ? AsyncIterable<Value<S["output"]> extends readonly (infer E)[] ? E:never> : Value<S["output"]>;
export type HostFactory<T extends HostTools>=(input:HostContext,options:Readonly<Record<string,unknown>>)=>Promise<{
 tools:{[K in keyof T]:(input:Value<T[K]["input"]>,ctx:{signal:HostSignal;progress(completed:number,total:number):void})=>HostResult<T[K]>|Promise<HostResult<T[K]>>};
 dispose?:()=>void|Promise<void>;
}>;
export function defineHost<T extends HostTools>(description:{tools:T}, factory:HostFactory<NoInfer<T>>):unknown;
export function defineHost<T extends HostTools>(description:{tools:T}, factory:()=>Promise<{default:HostFactory<NoInfer<T>>}>):unknown;
declare global {
  namespace JSX {
    interface Element {readonly kind:string}
    type ElementType = keyof IntrinsicElements | ((props:never)=>Element|false|null|undefined);
    interface ElementChildrenAttribute { children:unknown }
    /** Inert geometry only. The application draws the shapes using its own palette. */
    interface IntrinsicElements {
      svg: {key?:string;width:number;height:number;"aria-label":string;children:Child};
      line: {key?:string;x1:number;y1:number;x2:number;y2:number;stroke?:Tone;strokeWidth?:number};
      rect: {key?:string;x:number;y:number;width:number;height:number;rx?:number;fill?:Tone};
      circle: {key?:string;cx:number;cy:number;r:number;fill?:Tone};
    }
  }
  function __view(component:unknown, props:unknown, ...children:unknown[]):JSX.Element;
}
type View<T>=(props:T & {key?:string})=>JSX.Element;
export type Child=JSX.Element|false|null|undefined|readonly Child[];
type Group={children?:Child};
export const Panel:View<Group & {title:string}>;
export const Stack:View<Group>, List:View<Group>;
export const Meter:View<{label:string;value:number;max?:number;area?:Area}>;
export const Toggle:View<{label:string;checked:boolean;onChange:(value:boolean)=>void}>;
export const Select:View<{label:string;value:string;options:{key:string;label:string}[];onChange:(value:string)=>void}>;
export const Input:View<{label:string;value:string;onChange:(value:string)=>void}>;
export const Button:View<{label:string;onClick:()=>void}>;
/** Opens another action for review. The operator supplies its inputs and runs it separately. */
export const ActionLink:View<{label:string;actionId:string}>;
/** A local note beside an excerpt. An optional target must be a zero-capability text action. */
export const Annotation:View<{label:string;excerpt:string;line?:number;actionId?:string}>;
export const Text:View<{text:string}>;
type Tone="neutral"|"info"|"success"|"warning"|"danger";
export const Badge:View<{label:string;tone:Tone}>;
export const Notice:View<{text:string;tone:Tone}>;
export const Diff:View<{before:string;after:string}>;
export const Table:View<{columns:string[];rows:string[][]}>;
export type PageContext = Readonly<{
  columns: readonly string[];
  rows: readonly (readonly (string | number)[])[];
  locale: string;
}>;
/** Default export of page.tsx. Create local state once per page and render again after each event. */
export function definePage(create:(ctx:PageContext)=>()=>JSX.Element):(ctx:PageContext)=>()=>JSX.Element;
/** An offline document with one to sixteen Panel sections. Each Panel contains
 * up to 32 Text, Badge, Notice, Meter or svg elements. Real reads stay inline. */
export function WebView(props:{key?:string;title:string;actionId?:string;layout?:"tabs"|"grid";children:Child}):JSX.Element;
/** Offline, searchable table. chartColumn indexes a nonnegative numeric column from zero.
 * renderDetail runs once per row in the guest. Return up to eight Text, Badge, Notice, Meter or svg
 * elements, or null. Use program="page.tsx" to open a custom view of the sample data.
 * Other clients show the table inline. Opening an action never forwards row values. */
export function WebView<const Row extends readonly (string|number)[]>(props:{
  key?:string;title:string;columns:readonly string[];rows:readonly Row[];chartColumn?:number;actionId?:string;
  program?:"page.tsx";
  renderDetail?:(row:Row,index:number)=>Child;
}):JSX.Element;
export const Progress:View<{label:string;value?:number}>;
`;
