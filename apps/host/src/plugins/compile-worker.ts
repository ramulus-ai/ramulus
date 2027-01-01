// Runs in a resource-limited child. Its only file input is the pinned compiler's
// standard library. Never import a plugin module to discover its metadata.
export const compilerProgram = String.raw`
const fs=require("node:fs"), path=require("node:path");
const digest=require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex");
if(digest!=="569177652966bd528c319171c7dd22860dbf72bde116cbc4f644f1d02bb12e39")process.exit(9);
const ts=require(process.argv[1]);
const libraries=new Map();
// Check the process high-water mark as well as V8's heap ceiling. Check
// before returning any result, including diagnostics or a cached worker's
// next job. This is an admission check, not an OS hard allocation limit.
const ceiling=Number(process.argv[2]);
if(!Number.isInteger(ceiling)||ceiling<1||ceiling>512)process.exit(10);
function checkMemory(){
  const peak=process.resourceUsage().maxRSS;
  if(!Number.isFinite(peak)||peak<=0||peak>ceiling*1024)process.exit(10);
}
const lines=require("node:readline").createInterface({input:process.stdin,crlfDelay:Infinity})[Symbol.asyncIterator]();
let hostTypes;
async function compile(request){
const root="/draft/", sdk="/sdk/ramulus.d.ts", entry=root+request.entry;
const external=new Map(request.dependencies.map(([name,file])=>[name,root+file]));
const owners=new Map();
for(const [name] of external){
 const prefix=root+"vendor/"+name+"/";
 for(const [file] of request.files)if((root+file).startsWith(prefix))owners.set(root+file,name);
}
const sources=new Map(request.files.map(([k,v])=>[root+k,v]));
sources.set(sdk,request.sdk);
const parsed=new Map(), resolved=new Map(), modules=[];
function problem(file,node,code="incompatible_contract",hint){
  const sf=parsed.get(file);
  const pos=typeof node==="number"?node:node.getStart(sf);
  const {line,character}=sf?sf.getLineAndCharacterOfPosition(pos):{line:0,character:0};
  throw {code,hint,file:file.startsWith(root)?file.slice(root.length):request.entry,line:line+1,column:character+1,retry:"edit"};
}
function read(file){
  if(sources.has(file))return sources.get(file);
  if(/^\/lib\.([a-z0-9.]+)\.d\.ts$/.test(file)){
    const bytes=libraries.get(file)??fs.readFileSync(path.join(path.dirname(process.argv[1]),file.slice(1)),"utf8");
    libraries.set(file,bytes);
    sources.set(file,bytes);
    return bytes;
  }
}
function parse(file){
  if(parsed.has(file))return parsed.get(file);
  const source=read(file);
  if(source===undefined)return;
  const sf=ts.createSourceFile(file,source,ts.ScriptTarget.ES2022,true);
  checkMemory();
  parsed.set(file,sf);
  return sf;
}
// Keep the qualified Bun graph explicit. No package resolution from the
// installed project, a plugin directory or ambient type roots.
function systemModule(name){
  return name==="bun"||name==="bun:sqlite"||(/^node:(assert(\/strict)?|buffer|child_process|console|crypto|dgram|dns(\/promises)?|events|fs(\/promises)?|http|http2|https|net|os|path(\/(posix|win32))?|perf_hooks|process|querystring|readline(\/promises)?|stream(\/(consumers|promises|web))?|string_decoder|timers(\/promises)?|tls|tty|url|util(\/types)?|zlib)$/.test(name));
}
function resolve(file,node){
  if(!ts.isStringLiteral(node))problem(file,node,"dependency_unsupported");
  const spec=node.text;
  if(spec==="ramulus")return sdk;
  if(systemModule(spec))return spec;
  if(external.has(spec))return external.get(spec);
  if(!/^\.{1,2}\//.test(spec)||/[\\?#:]/.test(spec))problem(file,node,"dependency_unsupported");
  const base=path.posix.join(path.posix.dirname(file),spec);
  if(!base.startsWith(root))problem(file,node,"dependency_unsupported");
  // Keep an explicit .js file authoritative. A typed ESM project can
  // also spell the emitted name when exactly one matching TS input exists.
  const choices=(base.endsWith(".js")&&!sources.has(base)
    ? [".ts",".tsx"].map(ext=>base.slice(0,-3)+ext)
    : /\.(?:tsx?|js|json)$/.test(base)?[base]:[".ts",".tsx",".js",".json"].map(ext=>base+ext)).filter(p=>sources.has(p));
  if(choices.length!==1||owners.get(file)!==owners.get(choices[0]))problem(file,node,"dependency_unsupported");
  return choices[0];
}
const flagKeys=new Set();
function inspect(file,sf){
  if(sf.parseDiagnostics.length)problem(file,sf.parseDiagnostics[0].start??0,"type_error");
  if(sf.referencedFiles.length||sf.typeReferenceDirectives.length||sf.libReferenceDirectives.length||sf.hasNoDefaultLib)problem(file,0,"dependency_unsupported");
  const imports=new Map();
  function visit(node){
    let spec;
    if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))spec=node.moduleSpecifier;
    if(ts.isImportTypeNode(node)){
      if(!ts.isLiteralTypeNode(node.argument))problem(file,node,"dependency_unsupported");
      spec=node.argument.literal;
    }
    if(ts.isImportEqualsDeclaration(node)||ts.isMetaProperty(node))problem(file,node,"dependency_unsupported");
    if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword){
      if(node.arguments.length!==1)problem(file,node,"dependency_unsupported");
      spec=node.arguments[0];
    }
    if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&node.expression.name.text==="flag"){
      const key=node.arguments[0];
      if(key&&ts.isStringLiteral(key)&&/^[a-z][A-Za-z0-9-]{0,47}$/.test(key.text)&&key.text!=="constructor"&&key.text!=="prototype"){
        flagKeys.add(key.text);
        if(flagKeys.size>64)problem(file,key,"quota_exceeded");
      }
    }
    if(ts.isIdentifier(node)&&["eval","require","Function","WebAssembly","__view"].includes(node.text))problem(file,node,"dependency_unsupported");
    if(spec)imports.set(spec.text,resolve(file,spec));
    ts.forEachChild(node,visit);
  }
  visit(sf);
  resolved.set(file,imports);
}
const bindings=new Map(), constants=new Map(), views=[], actions=[], operations=[];
let summaryView;
const fieldsText=values=>values.filter(value=>typeof value==="string").join(" · ");
let remaining=8192;
// Look through syntax that cannot change the value, and through
// earlier same-file constants only. Charge every expansion to the
// same budget, even when a schema is shared by several actions.
function initializer(node){
  if(!node)problem(entry,0);
  for(let depth=0;depth<=16;depth++){
    if(--remaining<0)problem(entry,node,"quota_exceeded");
    if(ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||ts.isSatisfiesExpression(node))
      node=node.expression;
    else if(ts.isIdentifier(node)&&constants.has(node.text))node=constants.get(node.text);
    else return node;
  }
  problem(entry,node,"quota_exceeded");
}
function fields(node){
  node=initializer(node);
  if(!ts.isObjectLiteralExpression(node))problem(entry,node);
  const result=new Map();
  for(const p of node.properties){
    const short=ts.isShorthandPropertyAssignment(p)&&!p.objectAssignmentInitializer&&constants.has(p.name.text);
    if(!(short||ts.isPropertyAssignment(p)||ts.isMethodDeclaration(p))||!(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name)))problem(entry,p);
    const key=p.name.text;
    if(result.has(key)||["constructor","__proto__","prototype"].includes(key))problem(entry,p);
    result.set(key,short?p.name:ts.isMethodDeclaration(p)?p:p.initializer);
  }
  return result;
}
function literal(node,depth=0){
  node=initializer(node);
  if(depth>16)problem(entry,node,"quota_exceeded");
  const next=child=>literal(child,depth+1);
  if(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node))return node.text;
  if(ts.isNumericLiteral(node))return Number(node.text);
  if(ts.isPrefixUnaryExpression(node)&&node.operator===ts.SyntaxKind.MinusToken&&ts.isNumericLiteral(node.operand))return -Number(node.operand.text);
  if(node.kind===ts.SyntaxKind.TrueKeyword)return true;
  if(node.kind===ts.SyntaxKind.FalseKeyword)return false;
  if(node.kind===ts.SyntaxKind.NullKeyword)return null;
  if(ts.isArrayLiteralExpression(node))return node.elements.map(next);
  if(ts.isObjectLiteralExpression(node))return Object.fromEntries([...fields(node)].map(([k,v])=>[k,next(v)]));
  problem(entry,node);
}
function shape(node,depth=0){
  node=initializer(node);
  if(depth>8||!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression)||
    !ts.isIdentifier(node.expression.expression)||bindings.get(node.expression.expression.text)!=="schema")problem(entry,node??0);
  const kind=node.expression.name.text;
  const [first,second]=node.arguments;
  const inner=x=>shape(x,depth+1);
  if(kind==="object" && first && node.arguments.length===1)return {kind,properties:Object.fromEntries([...fields(first)].map(([k,p])=>[k,inner(p)]))};
  if(kind==="array" && first && node.arguments.length<=2)return {...(second?literal(second):{}),kind,items:inner(first)};
  if(["nullable","optional"].includes(kind) && node.arguments.length===1)return {kind,inner:inner(first)};
  if(kind==="enum" && node.arguments.length===1)return {kind,values:literal(first)};
  if(["integer","number","boolean","string"].includes(kind)&&node.arguments.length<=1)return {...(first?literal(first):{}),kind};
  problem(entry,node);
}
function actionDocs(props){
  const docs={};
  for(const key of ["description","examples"])if(props.has(key))docs[key]=literal(props.get(key));
  return docs;
}
let hostRange;
function metadata(sf){
  const exported=n=>n.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword);
  let meta,host,hostFactory,script=false,extra;
  for(const statement of sf.statements){
    if(ts.isImportDeclaration(statement)){
      const clause=statement.importClause;
      if(statement.moduleSpecifier.text==="ramulus"&&clause?.namedBindings&&ts.isNamedImports(clause.namedBindings)){
        for(const binding of clause.namedBindings.elements){
          if(!clause.isTypeOnly&&!binding.isTypeOnly)bindings.set(binding.name.text,(binding.propertyName??binding.name).text);
        }
      }
      continue;
    }
    if(ts.isTypeAliasDeclaration(statement)||ts.isInterfaceDeclaration(statement))continue;
    if(ts.isExportAssignment(statement)&&!statement.isExportEquals){
      const fn=initializer(statement.expression);
      if(!ts.isArrowFunction(fn)&&!ts.isFunctionExpression(fn))problem(entry,statement);
      views.push("open");script=true;
      continue;
    }
    if(ts.isFunctionDeclaration(statement)){
      if(exported(statement)&&statement.modifiers?.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)){
        views.push("open");script=true;
      }
      continue;
    }
    if(!ts.isVariableStatement(statement)||!(statement.declarationList.flags&ts.NodeFlags.Const)){
      extra=statement;continue;
    }
    for(const d of statement.declarationList.declarations){
      const {name}=d;
      if(!ts.isIdentifier(name)||!d.initializer||constants.has(name.text)||bindings.has(name.text))problem(entry,d);
      if(exported(statement)){
        const init=initializer(d.initializer);
        const call=ts.isCallExpression(init)&&ts.isIdentifier(init.expression)?bindings.get(init.expression.text):undefined;
        if(name.text==="meta")meta=literal(init);
        else if(name.text==="host"&&call==="defineHost"&&init.arguments.length===2){
          if(host||statement.declarationList.declarations.length!==1)problem(entry,init);
          const description=fields(init.arguments[0]);
          if(description.size!==1||!description.has("tools"))problem(entry,init);
          const tools=[];
          for(const [id,decl] of fields(description.get("tools"))){
            const props=fields(decl);
            const docs=actionDocs(props);
            const stream=props.has("stream")?literal(props.get("stream")):undefined;
            const service=props.has("service")?literal(props.get("service")):undefined;
            const hooks={};
            for(const stage of ["onRequest","onEvent","onResponse","onUsage"]){
              if(!props.has(stage))continue;
              if(literal(props.get(stage))!==true)problem(entry,decl);
              hooks[stage]=true;
            }
            if((service!==undefined&&service!==true)||props.size!==3+Number(stream!==undefined)+Number(service!==undefined)+Object.keys(hooks).length+Object.keys(docs).length||!props.has("sample")||!props.has("input")||!props.has("output")||!["text","items",undefined].includes(stream))problem(entry,decl);
            tools.push({id,stream,service,...hooks,...docs,input:shape(props.get("input")),output:shape(props.get("output")),sample:literal(props.get("sample"))});
          }
          const factory=init.arguments[1];
          if(!ts.isArrowFunction(factory)&&!ts.isFunctionExpression(factory))problem(entry,factory);
          let module;
          if(ts.isCallExpression(factory.body)&&factory.body.expression.kind===ts.SyntaxKind.ImportKeyword){
            if(factory.parameters.length||factory.body.arguments.length!==1)problem(entry,factory);
            module=resolve(entry,factory.body.arguments[0]);
            if(!module.startsWith(root)||module===entry||!module.endsWith(".ts"))problem(entry,factory);
            // A second path into the host module cannot be hidden behind the lazy boundary.
            const walk=node=>{
              if(node===factory.body)return;
              if(ts.isStringLiteral(node)&&resolved.get(entry).get(node.text)===module)problem(entry,node,"dependency_unsupported");
              ts.forEachChild(node,walk);
            };
            walk(sf);
          }
          hostFactory=factory;
          host={tools,module};
          hostRange=[statement.getStart(sf),statement.end];
        }
        else if(call==="defineOperation"&&init.arguments.length===1){
          operations.push(literal(init.arguments[0]));
          script=true;
        }
        else if(call==="defineAction"&&init.arguments.length===1){
          const props=fields(init.arguments[0]);
          const docs=actionDocs(props);
          const optional = props.has("optionalUses");
          if(!props.has("run")||props.size!==(optional?6:5)+Object.keys(docs).length)problem(entry,d);
          actions.push({...docs,export:name.text,id:literal(props.get("id")),input:shape(props.get("input")),output:shape(props.get("output")),uses:literal(props.get("uses")),...(optional?{optionalUses:literal(props.get("optionalUses"))}:{})});
          script=true;
        }else problem(entry,d);
      }
      constants.set(name.text,d.initializer);
    }
  }
  if(extra||!meta)problem(entry,extra??0);
  // A standalone theme or provider has no executable author entry point.
  // Give it the same sampled, reviewed and versioned lifecycle as a view.
  if(!script&&!host){
    if(!(meta.theme||meta.provider)||meta.tab||meta.uses?.length||meta.viewUses)problem(entry,0);
    views.push("open");
    const lines=[];
    if(meta.theme)for(const v of [meta.theme.light,meta.theme.dark])lines.push(fieldsText([v?.base,v?.accent]));
    if(meta.provider)lines.push(fieldsText([meta.provider.protocol,meta.provider.baseUrl]));
    const children=lines.map((text,i)=>({kind:"text",key:"line"+i,text}));
    summaryView={kind:"panel",key:"root",title:meta.title,children};
  }
  if(host&&script&&!host.module)problem(entry,hostFactory,"incompatible_contract","split_host");
  return {meta,host,views,actions,...(summaryView?{summaryOnly:true}:{}),...(operations.length?{operations}:{}),flagKeys:[...flagKeys].sort()};
}
// Resolve the actual SDK overload. Imported aliases and helper components
// work, while an unrelated prop named program cannot publish a source file.
function pageReference(program,guest){
  const checker=program.getTypeChecker();
  let used=false;
  function webView(node){
    const decl=checker.getResolvedSignature(node)?.declaration;
    return decl?.name?.text==="WebView"&&decl.getSourceFile().fileName===sdk;
  }
  function maySetProgram(expr){
    const type=checker.getTypeAtLocation(expr);
    return (type.isUnion()?type.types:[type]).some(t=>
      t.flags&(ts.TypeFlags.Any|ts.TypeFlags.Unknown|ts.TypeFlags.TypeParameter)||
      t.getProperty("program")||t.getStringIndexType());
  }
  function visit(node){
    if(ts.isJsxAttribute(node)&&node.name.text==="program"&&webView(node.parent.parent)){
      if(!node.initializer||!ts.isStringLiteral(node.initializer)||node.initializer.text!=="page.tsx")
        problem(node.getSourceFile().fileName,node,"dependency_unsupported");
      used=true;
    }
    if(ts.isJsxSpreadAttribute(node)&&webView(node.parent.parent)&&maySetProgram(node.expression)||
       ts.isCallExpression(node)&&node.arguments.length&&webView(node)&&maySetProgram(node.arguments[0]))
      problem(node.getSourceFile().fileName,node,"dependency_unsupported");
    ts.forEachChild(node,visit);
  }
  for(const name of guest){
    if(!name.endsWith(".json"))visit(program.getSourceFile(name));
  }
  return used;
}
// Only this module is delivered to an offline page. Validate both the
// author's imports and the emitted ESM (including compiler-injected imports).
function compilePage(file,options,host,emit){
  const allowed=new Set(["Panel","Stack","List","Button","Toggle","Text","Badge","Notice","Meter","Progress","definePage"]);
  function validate(sf){
    const factories=new Set();
    function visit(node){
      if(ts.isImportDeclaration(node)){
        const clause=node.importClause;
        if(clause?.isTypeOnly)return;
        const names=clause?.namedBindings;
        if(clause?.name||!names||!ts.isNamedImports(names)||!names.elements.length)
          problem(file,node,"dependency_unsupported");
        for(const item of names.elements){
          if(item.isTypeOnly)continue;
          const name=(item.propertyName??item.name).text;
          if(node.moduleSpecifier.text!=="ramulus"||!allowed.has(name))problem(file,node,"dependency_unsupported");
          if(name==="definePage")factories.add(item.name.text);
        }
      }
      if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword||
         ts.isExportDeclaration(node)&&node.moduleSpecifier&&!node.isTypeOnly)
        problem(file,node,"dependency_unsupported");
      ts.forEachChild(node,visit);
    }
    visit(sf);
    const statement=sf.statements.find(n=>ts.isExportAssignment(n)&&!n.isExportEquals);
    const call=statement?.expression;
    if(!call||!ts.isCallExpression(call)||!ts.isIdentifier(call.expression)||!factories.has(call.expression.text)||call.arguments.length!==1)
      problem(file,0);
  }
  validate(parse(file));
  // Do not inherit a sibling module's ambient declarations, including Bun globals.
  const isolated=ts.createProgram([file,sdk],options,{
    ...host,getSourceFile(name){
      const text=read(name);
      return text===undefined?undefined:ts.createSourceFile(name,text,ts.ScriptTarget.ES2022,true);
    }
  });
  const error=isolated.getSemanticDiagnostics().find(d=>d.category===ts.DiagnosticCategory.Error);
  if(error)problem(error.file?.fileName??file,error.start??0,"type_error");
  // TypeScript preserves the hashbang even when stripping comments.
  const source=read(file).replace(/^#!.*/,"");
  const code=ts.transpileModule(source,{fileName:file,compilerOptions:{...emit,removeComments:true}}).outputText;
  if(Buffer.byteLength(code)>64*1024)problem(file,0,"quota_exceeded");
  validate(ts.createSourceFile(file,code,ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS));
  checkMemory();
  return code;
}
async function main(){
  for(const [file] of sources){
    if(!file.startsWith(root))continue;
    const sf=parse(file);
    if(file.endsWith(".json")){
      modules.push([file.slice(root.length),"export default JSON.parse("+JSON.stringify(sf.text)+");"]);
    }else inspect(file,sf);
  }
  if(!/\bdefineHost\b/.test(read(entry))){
    for(const [file,imports] of resolved){
      if([...imports.values()].some(systemModule))problem(file,0,"dependency_unsupported");
    }
  }
  const meta=metadata(parse(entry));
  const declarations=["/node_modules/@types/node/index.d.ts","/node_modules/bun-types/index.d.ts"];
  const trusted=meta.host;
  const split=trusted?.module;
  const graph=(start,isolated)=>{
    const seen=new Set();
    function add(file){
      if(seen.has(file)||file===sdk)return;
      if(systemModule(file)){
        if(isolated)problem(start,0,"dependency_unsupported");
        return;
      }
      if(isolated&&file===split)problem(file,0,"dependency_unsupported");
      if(!isolated&&split&&file===entry)problem(file,0,"dependency_unsupported");
      seen.add(file);
      for(const [,target] of resolved.get(file)??[]){
        if(isolated&&file===entry&&target===split)continue;
        add(target);
      }
    }
    add(start);
    return seen;
  };
  const guest=trusted&&!split?new Set():graph(entry,true);
  const system=trusted?graph(split??entry,false):new Set();
  for(const [file,imports] of resolved){
    if(!system.has(file)&&[...imports.values()].some(systemModule))problem(file,0,"dependency_unsupported");
  }

  const options={target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
    strict:true,skipLibCheck:true,lib:["lib.es2022.d.ts"],types:[],allowJs:true,checkJs:true,allowImportingTsExtensions:true,resolveJsonModule:true,
    jsx:ts.JsxEmit.React,jsxFactory:"__view",jsxFragmentFactory:"__view.Fragment",noEmit:true};
  const host={
    getSourceFile:parse, getDefaultLibFileName:()=>"/lib.es2022.d.ts",getCurrentDirectory:()=>"/",
    fileExists:file=>read(file)!==undefined,readFile:read,writeFile:()=>{},getDirectories:()=>[],
    getCanonicalFileName:file=>file,useCaseSensitiveFileNames:()=>true,getNewLine:()=>"\n",
    resolveModuleNames(names,file){return names.map(name=>{
      const found=resolved.get(file)?.get(name);
      if(file.startsWith("/node_modules/"))return ts.resolveModuleName(name,file,options,host).resolvedModule;
      if(systemModule(found))return undefined;
      return found?{resolvedFileName:found,extension:found===sdk?".d.ts":path.posix.extname(found),isExternalLibraryImport:found===sdk}:undefined;
    });}
  };
  const roots=[...sources.keys()].filter(f=>f.startsWith(root)&&!f.endsWith(".json"));
  if(trusted){
    // Type-check the detached guest graph first. Bun, process, and Node
    // globals must not accidentally type-check in mixed portable actions.
    if(split){
      const text=read(entry);
      const stripped=text.slice(0,hostRange[0])+text.slice(hostRange[0],hostRange[1]).replace(/[^\n]/g," ")+text.slice(hostRange[1]);
      const isolated=ts.createProgram([...guest].filter(f=>!f.endsWith(".json")).concat(sdk),options,{
        ...host,getSourceFile(file){
          if(file===entry)return ts.createSourceFile(file,stripped,ts.ScriptTarget.ES2022,true);
          if(system.has(file)&&!guest.has(file))return;
          return parse(file);
        }
      });
      const bad=isolated.getSemanticDiagnostics().find(d=>d.category===ts.DiagnosticCategory.Error);
      if(bad)problem(bad.file?.fileName??entry,bad.start??0,"type_error");
      parsed.clear();
      checkMemory();
    }
    if(!hostTypes){
      process.stdout.write("host-types\n");
      const payload=await lines.next();
      if(payload.done)process.exit(9);
      const bytes=require("node:zlib").inflateRawSync(Buffer.from(payload.value,"base64"),{maxOutputLength:6*1024*1024});
      hostTypes=JSON.parse(bytes.toString("utf8"));
    }
    for(const [name,text] of hostTypes)sources.set(name,text);
  }
  const program=ts.createProgram([...roots,sdk,...(trusted?declarations:[])],options,host);
  checkMemory();
  const errors=[...program.getSyntacticDiagnostics(),...program.getSemanticDiagnostics()];
  checkMemory();
  const error=errors.find(d=>d.category===ts.DiagnosticCategory.Error);
  if(error)problem(error.file?.fileName??entry,error.start??0,"type_error");
  const emit={...options,noEmit:false,allowImportingTsExtensions:false};
  if(meta.views.length&&pageReference(program,guest)){
    const file=root+"page.tsx";
    if(!sources.has(file)||guest.has(file)||system.has(file))problem(file,0,"dependency_unsupported");
    meta.page=compilePage(file,options,host,emit);
  }
  const hostFiles=[...system];
  if(trusted){
    // The loader only ever writes numeric module names. Resolve every import
    // here with the same graph used by the type checker.
    const rewrite=file=>context=>{
      function visit(node){
        if(ts.isStringLiteral(node)){
          const p=node.parent;
          if((ts.isImportDeclaration(p)||ts.isExportDeclaration(p))&&node===p.moduleSpecifier||
             ts.isCallExpression(p)&&p.expression.kind===ts.SyntaxKind.ImportKeyword){
            const target=resolved.get(file)?.get(node.text);
            if(target===sdk)return ts.factory.createStringLiteral("./api.mjs");
            if(systemModule(target))return node;
            const index=hostFiles.indexOf(target);
            if(index<0)problem(file,node,"dependency_unsupported");
            return ts.factory.createStringLiteral("./m"+index+".mjs");
          }
        }
        return ts.visitEachChild(node,visit,context);
      }
      return sf=>ts.visitNode(sf,visit);
    };
    trusted.modules=hostFiles.map(file=>{
      if(file.endsWith(".json"))return "export default JSON.parse("+JSON.stringify(read(file))+");";
      const result=ts.transpileModule(read(file),{fileName:file,compilerOptions:emit,transformers:{before:[rewrite(file)]}});
      checkMemory();
      return result.outputText;
    });
    trusted.split=!!split;
    delete trusted.module;
  }
  for(const file of roots){
    if(!guest.has(file))continue;
    if(file===entry&&summaryView){
      modules.push([file.slice(root.length),"export default () => ("+JSON.stringify(summaryView)+");"]);
      continue;
    }
    const text=file===entry&&split?read(file).slice(0,hostRange[0])+read(file).slice(hostRange[1]):read(file);
    const output=ts.transpileModule(text,{fileName:file,compilerOptions:emit});
    modules.push([file.slice(root.length),output.outputText]);
    checkMemory();
  }
  const imports=[...resolved].filter(([file])=>guest.has(file)).map(([file,map])=>[file.slice(root.length),
    [...map].filter(([,p])=>p===sdk||guest.has(p)).map(([s,p])=>[s,p===sdk?"ramulus":p.slice(root.length)])]);
  return {...meta,compiler:ts.version,modules:modules.filter(([file])=>guest.has(root+file)),imports};

}
try{return await main();}
catch(error){return {diagnostic:error?.retry?error:{code:"type_error",file:request.entry,retry:"edit"}};}
}
(async()=>{
  for await(const line of lines){
    checkMemory();
    const reply=JSON.stringify(await compile(JSON.parse(line)));
    checkMemory();
    process.stdout.write(reply+"\n");
  }
})().catch(()=>process.exit(9));
`;
