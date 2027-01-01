/** Evaluated only inside a fresh QuickJS realm, before any author module. */
export const authorRealm = `
for(const fn of [Function, Object.getPrototypeOf(async()=>{}).constructor,
  Object.getPrototypeOf(function*(){}).constructor,Object.getPrototypeOf(async function*(){}).constructor]){
  Object.defineProperty(fn.prototype,"constructor",{value:undefined,configurable:false,writable:false});
}
for(const key of ["eval","Function","Date","WebAssembly","SharedArrayBuffer","Atomics"]){
  Object.defineProperty(globalThis,key,{value:undefined,configurable:false,writable:false});
}
// Keep intrinsic tags closed even for spreads and JSX attributes that TypeScript skips.
Object.defineProperty(globalThis,"__view",{value:Object.assign((component,props,...children)=>{
  const attrs={...props,...(children.length?{children:children.flat(4)}:{})};
  if(typeof component==="function")return component(attrs);
  let allowed;
  switch(component){
    case "svg":allowed=["width","height","aria-label","children"];break;
    case "line":allowed=["x1","y1","x2","y2","stroke","strokeWidth"];break;
    case "rect":allowed=["x","y","width","height","rx","fill"];break;
    case "circle":allowed=["cx","cy","r","fill"];break;
    default:throw Error();
  }
  const {key,...values}=attrs;
  if((key!==undefined&&typeof key!=="string")||Object.keys(values).some(name=>!allowed.includes(name)))throw Error();
  if(component!=="svg")return {kind:component,...values};
  const {children:items,...size}=values;
  return {kind:"svg",key,...size,shapes:[items].flat(5).filter(item=>item!==false&&item!=null)};
},{Fragment:({children})=>children??[]}),configurable:false,writable:false});
`;
