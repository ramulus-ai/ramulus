# TypeScript 插件开发与版本契约

[产品需求](spec.md) · [运行协议](design.md) · [隔离与授权](security.md) · [验收](acceptance.md)

以下名称用于实现和契约测试。`ramulus` 是工程内置虚拟模块，由编辑器、类型服务和打包器映射到同一 SDK 版本，不要求用户安装同名 npm 包。已发布的 ACP SDK、脚手架与 `ramulus library plugin` 命令保持原意。开发中的格式按[首次发布的边界](proposal.md#首次发布的边界)统一替换。

## 单文件起步

先写一个函数。以“去掉重复行”为例，作者只改 `transform`，Agent 或编辑器在第一次创建时填好其余部分。下面是完整的 `dedupe.ts`，可直接交给现有编译器。

```ts
import { defineAction, schema } from "ramulus";

function transform(text: string) {
  return [...new Set(text.split(/\r?\n/))].join("\n");
}

export const meta = { title: "去掉重复行", uses: [] };
export const dedupe = defineAction({
  id: "dedupe", input: schema.string(), output: schema.string(), uses: [],
  run(_ctx, text) { return transform(text); }
});
```

- `transform` 是普通函数，名称可以改。标准 `defineAction` 负责注册，`dedupe` 是稳定的动作 ID。模板只生成一次。编辑器可以折叠样板，随时能查看、修改和导出完整源码。手改后按原文件继续，不在构建时重写。无需推断任意函数的意图，也不改变默认导出表示视图的约定。
- 两个字符串模式让工作台可以给出文本输入和结果。空权限只允许处理传入的值。工作台负责复制和[从选区使用](spec.md#从试用到复用)，插件拿不到编辑器对象。此例按整行匹配，保留首次出现的写法和顺序，输出使用 LF。自动界面和选区入口的进度见[实施记录](implementation.md#本次设计与原型的差距)。
- 想增加参数就用同一 `defineAction` 的对象模式。需要专门布局再写 TSX。需要访问系统再声明[受信入口](#编写受信宿主插件)。一个插件只写一份业务逻辑。无需维护第二种格式或手选执行器。

无需安装依赖、编写额外清单或运行打包命令。先在本机使用，要分享时再选[交付方式](distribution.md#github-上会出现什么)。

单文件用实际文件名，例如 `review.tsx`。工作台的“保存单文件”在 Host 审查和摘要核对后仅写出该文件。多文件工程要完整导出，不能只取入口丢掉模块或锁文件。

### 需要面板时

下面是可用合成样本验证的 `script` 面板。只申请[改动元数据](../../packages/core/src/events.ts#L547-L561)，不读取正文。`flag` 以常量键标识可延续的视图偏好。切换只重算已获准的数据快照，主动刷新才请求新快照。系统不把 TSX 回调交给客户端执行。

```tsx
import { Panel, Toggle, Meter, type Context } from "ramulus";

export const meta = {
  title: "改动排行",
  uses: ["workspace.changes.read"]
};

export default async function Review(ctx: Context) {
  const tests = ctx.flag("includeTests", false);
  const { files } = await ctx.workspace.changes();
  const rows = files
    .filter(f => tests.value || !/\.(test|spec)\.[jt]sx?$/.test(f.path))
    .flatMap(f => f.additions == null || f.deletions == null
      ? []
      : [{ name: f.path, lines: f.additions + f.deletions }])
    .sort((a, b) => b.lines - a.lines);

  return (
    <Panel title={meta.title}>
      <Toggle label="包含测试文件" checked={tests.value} onChange={tests.set} />
      {rows.map(r => <Meter label={r.name} value={r.lines} />)}
    </Panel>
  );
}
```

用于四条合成记录。再加 `.slice(0, 2)` 即可测试保留偏好。投入真实工作区前，模板还要用 `[area,path]` 做稳定行键并展示区域，区分未统计条目、空结果和截断提示，给长列表分页并为标签提供本地化。无键列表仅用于不会保留逐行状态的只读内容。

### 需要参数和授权时

下面的无界面动作读取工作区的变更记录。输入和输出由静态模式推导，同时在运行前后验证。`ctx.signal` 传播取消，`ctx.progress` 只接受结构化的阶段或已知计数。动作也能被视图调用。

```ts
import { defineAction, schema } from "ramulus";

export const meta = { title: "统计变更", uses: ["workspace.changes.read"] };
export const count = defineAction({
  id: "count",
  input: schema.object({ staged: schema.boolean() }),
  output: schema.object({ total: schema.integer({ min: 0 }) }),
  uses: ["workspace.changes.read"],
  async run(ctx, input) {
    const { files } = await ctx.workspace.changes();
    return { total: files.filter(f => !input.staged || f.area === "staged").length };
  }
});
```

`staged=false` 统计所有改动条目，同一路径在两个区域算两条。`true` 只统计已暂存。动作 ID 与导出变量名相互独立。默认视图自动获得 `open` 动作，纯隔离脚本省略 `meta.viewUses` 时使用 `meta.uses`。具名动作通过 `defineAction` 注册，其必需与可选能力必须为顶层声明的子集。普通脚本无默认视图时至少需要一个具名动作。服务端扩展通过下述静态描述提供具名操作。禁止重复 ID 或运行期注册新的权限和入口。

### 在模型审查前处理选中行

同一插件中可以给审查动作配一个普通文本动作。用户同时安装这两个动作后，可在发送前选用文本动作处理选中的差异。动作只能读这次给它的字符串，不能读取指令、账号或凭据。用户看到变换后的完整文本，再决定是否发送。默认情况下，处理失败会阻止发送。需要强制处理时保持此项开启。

```ts
export const mask = defineAction({
  id: "mask",
  uses: [],
  input: schema.string(),
  output: schema.string(),
  run(_, text) {
    return text.replaceAll("internalName", "example");
  },
});
```

此例只替换一个固定名称，不保证去除所有敏感内容。

### 调用已登记的检查

只需执行已知工作区检查时，用逻辑名称引用本机操作。程序、固定参数和地址由操作者登记。插件作者只提供一个布尔样例。这个动作不需要 Bun。可以在同一份源码里继续导出普通动作。

```ts
import { defineOperation } from "ramulus";

export const meta = { title: "项目检查", uses: ["tool.invoke"] };

export const check = defineOperation({
  id: "check",
  opRef: "demo-check",
  capability: "tool.invoke",
  sample: false,
});
```

程序退出码为零时结果为真。端点健康检查使用 `connector.call`，只对登记的地址发出一次 `HEAD`，2xx 为真。两者只接受空输入。预览不检查真实目标。安装后本机操作者逐次确认。目标未连接时该动作不能运行，不允许脚本自选替代程序或权限。详见[配置与撤销](../../docs/zh-CN/architecture/plugins.md#本机登记的检查)。

## 编写受信宿主插件

要调用已安装的程序、在多个工作目录处理文件或连接私有服务，可以直接写一个 `.ts` 文件。下面使用源码 Host 已支持的接口。作者声明一个工具，工厂只在本机操作者信任当前版本后才运行。编辑器和试用卡片只读取静态描述和合成返回值。

```ts
import { defineHost, schema } from "ramulus";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const meta = { title: "本机 Git 版本", uses: ["host.full"] } as const;
export const host = defineHost({
  tools: {
    revision: {
      input: schema.object({}),
      output: schema.object({ commit: schema.string() }),
      sample: { commit: "ac97ef2" }
    }
  }
}, async ({ directory }, _options) => ({
  tools: {
    async revision(_input, ctx) {
      const { stdout } = await promisify(execFile)(
        "git", ["rev-parse", "--short", "HEAD"],
        { cwd: directory, signal: ctx.signal, timeout: 3000, maxBuffer: 4096 }
      );
      return { commit: stdout.trim() };
    }
  }
}));
```

1. **作者只维护一个入口。** `defineHost(description, factory)` 的第一项为可静态解析的声明。`tools` 中每个键生成一个同名具名动作，可在核心界面试用。`sample` 只允许有界数据，须符合输出模式。工具签名、宿主信任提示和所有接收方都在运行前展示。用户另选是否让本机 Agent 调用。`host.full` 是整段代码的系统信任标记。仅在包级 `meta.uses` 和生成的宿主动作描述中出现，不能放在普通动作、可选步骤或页面上。含宿主代码和普通视图时必须显式给出 `meta.viewUses`，不得包含 `host.full`。构建器按入口生成独立的能力清单。
2. **工厂按安装初始化。** 同一工作区内获准共用的插件在一个 Bun 进程运行。每个安装在每个[运行时代次](design.md#执行器与流式协议)按需执行一次 `async (input, options) => hooks`。同组任一插件换版，自己的工厂也可能再运行。`input` 提供工作区路径 `directory`、本安装的数据目录、SDK、能力探测和取消信号。`options` 只含本插件已校验的设置，敏感配置用账号引用。`ctx` 每次调用重新创建，提供进度、取消和获准资源。按安装注册处理函数，拒绝同一安装内重名、漏项、额外入口或替换内置能力。不同插件可以使用相同的本地工具名。
3. **系统 API 直接可用。** 支持经验证的 `Bun.file`、`Bun.write`、`Bun.spawn`、`Bun.$`、`fetch`、流及兼容的 `node:fs`、`node:path` 和 `node:child_process` 等。将参数与命令分开，别把模型生成的文本拼进 Shell。示例没有安装 Git、没有提交或命令超时时，显示该工具不可用及恢复办法，保留上次结果的时间。仅需执行预设操作时可选 `toolRef`，无需给整个插件系统权限。
4. **同包可组合。** 纯宿主插件可直接导入系统模块。同包有普通视图或隔离动作时，把工厂放入单独的 `host.ts`，在唯一的 `plugin.ts` 或 `plugin.tsx` 中用 `defineHost(description, () => import("./host"))` 引用默认导出的工厂。构建器把该字面量引用识别为独立依赖图的根。普通图、预览和页面不得加载它或经过共享模块间接引入系统 API。只共享无系统依赖的类型和纯函数，全部文件仍计入 32 个。不能安全分图时拒绝构建。
5. **无需实现新协议。** 工具可返回符合模式的数据或经声明的流。后续按特性增加 `provider`、`onRequest`、`onResponse`、`onUsage`、`onEvent` 和 `service`。只处理输入数据的钩子用 `defineHooks`，沿用普通脚本隔离。每类扩展独立声明、启用、超时和释放，详见[运行协议](design.md#执行器与流式协议)。不要求安装 OpenCode、pi、MCP 或新的项目工具链，不承诺任意外部 npm 插件直接兼容。

### 让插件可以随共享进程重启

- **注册和运行分开。** 模块顶层和工厂只构造处理函数与可丢弃的缓存。换版时新旧工厂可能短暂共存。文件写入、联网、启动程序放在实际调用中。常驻监听和定时任务等获准的服务启动后再建立。不要在导入时提交任务或抢占端口。
- **显式传递上下文。** 像上例一样为子进程传 `cwd` 和 `signal`，按需传入独立的 `env`。避免调用 `process.chdir()`、修改 `process.env` 或内置原型、注册无人清理的全局监听器。用返回或抛错结束本次调用，`process.exit()` 会中断同组插件。长时间同步计算会拖慢其他工具。
- **状态按安装保存。** 工厂闭包保留实例缓存，调用上下文只在当前请求内使用。需要跨重载保留的值放在 Host 状态或本安装的数据目录。正常退出时可选的 `dispose` 尽力释放已登记的资源，清理需可重复调用。撤权或崩溃可能跳过清理，不能靠它保存唯一副本。

这些约定便于插件协作。受信代码仍可直接使用系统 API，同进程内没有插件间的保密保证。

### 流式输出与受管服务

在工具描述中使用 `stream: "text"` 时，处理函数返回 `AsyncIterable<string>`。使用 `stream: "items"` 时，输出模式应为数组，处理函数逐次生成该数组的元素。通过第二个参数的 `ctx.progress(completed, total)` 报告真实进度。Host 消费分片后归还流量额度，校验完整结果后才对外显示。当前允许的完整结果上限为 256 KiB。超出时改用有界分页。片段只在进程管道上传输。

后台任务在具名工具上声明 `service: true`，输入为 `schema.object({})`，不同时声明流式输出。处理函数在用户确认后运行，保持到自然结束或收到 `ctx.signal`。用 `finally` 释放监听器、文件和定时器。服务入口不参与常规工具调用。它可以和同一工厂的普通工具共用实例内的状态。不要在顶层或工厂预热时抢占独占资源。

本机用户先信任版本，再为每次启动选择时长。工作台提供 5、15、60 分钟。服务不可自行续期、开机启动或由 Agent 启动。同组换版时，Host 先预热候选，再等待旧服务释放资源。成功切换后，新实例只获得原租约的剩余时间。清理失败时停止交接，核对外部结果后再决定是否重启。进程崩溃或撤权后需重新核实外部结果并显式启动。

## 单文件与插件目录

从 `review.tsx` 起步。需要拆分时，将入口移到 `review/plugin.tsx`，通过 `import { rank } from "./src/rank"` 引用排序逻辑。一个入口可以声明多个动作，按动作分别授权。只拆自己的代码无需锁文件。

```text
review/
├── plugin.tsx         # 入口、能力声明和动作
└── src/
    ├── rank.ts        # 排序逻辑
    └── Results.tsx    # 结果组件
```

- **入口。** 单文件为 `.ts` 或 `.tsx`。目录根下的 `plugin.ts`、`plugin.tsx` 必须恰有一个。可以导入包内 TS、TSX 和纯 JS 模块。JSON 仅承载样例、翻译、锁等数据，不能作为插件入口或执行步骤。复杂 Web 视图从包内代码构建为独立产物。依赖使用 `plugin.lock.json` 与 `vendor/` 中锁定的纯 ESM，不安装 npm 包或执行项目脚本。
- **命名。** 交付目录用单文件去掉后缀后的名称或目录名标识条目。最长 48 个字符，从小写字母开始，只用小写字母、数字和分隔单词的单个连字符。拒绝保留名、敏感名和大小写或规范化冲突。同一来源下 `review.tsx` 与 `review/` 只能保留一个。
- **范围。** 每个插件最多 32 个文件。本地草稿、热加载、个人同步、团队目录和社区投稿共用这一上限。入口、模块、样例、翻译、锁和随包依赖都计入，目录本身和传输封装不计。源码单文件最多 256 KiB，合计最多 2 MiB。仅跟踪明确选定的路径，不自动扫描开发仓库或运行自定义构建。
- **保存。** 只处理用户选中的插件。一次提交增删改和锁变更，预览失败保留上一版。导出时保留相对路径和锁。无法选择目录的客户端可继续使用现有源码包。

## 工程、编译与可重建性

- 入口遵循[插件目录约定](#单文件与插件目录)。可用 `fixtures/` 放合成输入，`locales/` 放翻译数据。不引入工作区的 `node_modules`、`.env`、`package.json`、`tsconfig.json`、声明文件、用户配置、路径别名、编译器插件或启动脚本。
- 私人纯动作项目可在 `meta.uses` 声明多个动作所需能力的并集。每个动作必须独立声明自己的子集，每次执行创建独立的调用上下文。用户可以只启用审查动作，保留测试和创建草稿为未授权。默认视图不能持有测试、模型、委派或草稿拉取请求权限。默认视图和具名动作可分开声明权限。每次扩大权限都需要重新核对。
- 草稿拉取请求动作限 `workspace.changes.read` 与 `git.pr.draft`。建议返回 `{ title, body }`。样例和只读试用不接触 GitHub。启用后由人选择已连接的 GitHub 账号和基准分支，核对目标仓库、可见范围、已推送的两端提交、差异和最终文案，再确认创建。核对结果只读取状态，不重发创建。没有真实账号时只显示本地建议。
- 用于隔离测试的私人无界面动作同时声明 `workspace.files.read` 与 `task.run`，不混用其他能力。操作人可选 JS 或 TS 主文件和同名的 `.test` 或 `.spec` 文件，并明确选中最多四个同目录 JS 或 TS 辅助模块。测试须直接导入主文件，导出 `test(): boolean | Promise<boolean>`，所有辅助模块都须从测试可达。只有主文件会交给插件。隔离测试前另行展示全部暂存文件，绑定其路径、版本、内容和动作输入，只批准一次。任一变化都会使结果过期。测试环境无法从项目读取缺失依赖、运行任意命令或加载项目测试框架。
- TSX 支持展开片段和有界嵌套的组件数组，去掉 `false`、`null` 和 `undefined` 子节点，允许空容器。根节点仍为单个 `Panel`。文本经 `Text` 表示，禁止用数字、字符串或布尔真值替代组件。同层键、事件和帧限额按展开后的结果校验。
- 可用同文件前置常量复用 `schema.object(...)` 等输入输出模式，支持常量属性简写、`satisfies Meta`、负数边界以及默认导出的箭头函数组件。常量解析不调用作者函数，按展开次数和深度限额。导入 `./count.js` 时优先匹配原文件，仅在其不存在时允许唯一的 `count.ts` 或 `count.tsx`。语法、类型和实际求值共享同一解析图。
- 逻辑目标为严格类型检查、ES2022 语义、ESM 和 SDK JSX 运行时。支持类型导入、联合类型、泛型、异步函数、闭包、普通函数组件和有界异步迭代。基于检测结果列出需要额外运行时的特性。浏览器 DOM、React Hook、CSS、Worker 和 Canvas 不属于跨端逻辑环境。Web 入口单独编译和授权。
- 路径是包内规范化 UTF-8 相对路径，拒绝绝对路径、父级越界、链接、规范化或大小写碰撞。相对导入按显式扩展或唯一的 `.ts/.tsx/.js/.json` 解析，歧义报错。静态 ESM 和可列举的字符串字面量 `import()` 在构建期收齐，禁止运行时下载或动态解析。纯 JS 的 CommonJS 只在能静态转换并通过目标测试时支持。普通入口拒绝 Node 内置模块。受信图可直接导入 Bun 支持的系统模块，单独提供运行时类型。包内都拒绝原生附加组件、安装脚本、自定义装载器和动态求值依赖。对直接执行的本机程序不宣称可重建。
- 工具管理 `plugin.lock.json`，核对依赖名称、精确版本、许可、入口和逐文件摘要。`vendor/<包名>/` 中的每个文件都必须在锁中。变更依赖生成新锁和候选摘要。缺失、额外或不匹配的文件阻断本次构建，保留旧版。
- 先抽取字面量 `meta` 与具名动作模式，再检查类型、解析能力和目标，生成规范清单与确定性产物，最后在隔离环境运行普通动作的样例。受信模块只检查静态样例，不得执行。禁止计算权限、展开不明对象或重复字段。构建输入相同的两次干净构建必须有相同的内容摘要。将时间、日志与本机路径排除在产物之外。源码映射仅留给作者，提交前另做白名单打包。

### 动作与来源

一个包可以提供多个动作。编译器为每个动作绑定唯一的处理函数和执行环境。视图、命令和 Agent 工具按同一个动作 ID 调用。Web 是附加界面，`toolRef` 是对已登记操作的引用。二者都不能改变处理函数的权限。

Host 只公布当前可用的特性，包括 `trusted-host-v1`、`agent-tools-v1`、`request-hooks-v1`、`provider-v1`、`service-v1`、`github-catalog-v1` 和 `github-link-v1`。特性缺失时禁用相应动作。禁用前后都保留真实的权限说明。禁止过滤掉 `host.full` 后当成普通插件运行。

GitHub 源码无需作者填写版本。用仓库身份、条目路径和完整提交定位来源，用整包 `sourceDigest` 比较内容。工具生成清单和本地修订。推荐记录只覆盖索引对应的原始内容，编辑后显示为本地改编。来源、批准与运行时在包外保存。

## 视图、可选操作与状态

- 可以将 `meta.viewUses` 设为 `meta.uses` 的子集。只对默认视图有效，允许空数组。具名动作仍各自声明权限。视图不能接收 `task.run`、`model.request`、`agent.delegate` 或 `git.pr.draft`。例如顶层声明 `["workspace.changes.read","workspace.files.read","task.run"]`，面板只声明 `viewUses: ["workspace.changes.read"]`，具名动作只读待测文件并可选运行测试。仅安装 `open` 时无需授权文件或测试。
- 具名动作可以将本地结果和后续步骤分开。`meta.uses` 列出全部权限。例如 `uses: ["workspace.files.read"], optionalUses: ["task.run"]` 允许只统计暂存文件，另选配套测试才产生运行入口。差异读取可搭配模型或 Pi，改动元数据可搭配草稿拉取请求。每次最多一个可选步骤，不允许将数据读取、写入、外发账号或任意程序放进可选列表。组合权限仍须通过单动作检查。提案与审批覆盖完整权限。动作说明保留声明并用 `availableOptional` 返回当前身份可选择的步骤。适配器恢复不补发历史操作。
- “改动审查”模板提供独立的 `review`、`test`、`draft` 三个动作，分别以暂存差异、暂存源码和改动元数据为输入。缺少后续连接器时仍可在本地统计。TS 只生成具名动作。TSX 另加一个只读的排行面板。
- `pi-review` 要求独立无界面动作只声明 `workspace.diff.read` 和 `agent.delegate`。调用 `ctx.workspace.diff()` 可生成本地统计。操作者在核心界面分三步调用 `reviewModel`，每次均选 `delegate: "pi"`。Host 把审查要求和选段编码为独立 JSON 字段，系统角色固定，预览给出 Pi 版本、程序包摘要及完整消息。复用下一项的选段、费用提示和单次批准限制，每次调用只允许一个无工具、无历史且不可再委派的 Pi 回合，Host 最多并发两次。缺少受限 Pi 时没有自动代发。
- `model-review` 仅用于声明 `workspace.diff.read`、`model.request` 的独立无界面动作。插件在本地统计一次暂存差异，操作人选择 1 至 200 行和一条指令，合计最多 8 KiB。一次确认绑定运行、文件版本、选段、账号修订、线路和完整正文，60 秒过期。Host 在发送前再次核对，通过已验证的本机 Magpie 网关只发一次，最多输出 1,024 个令牌。网关可能转发给云端。没有金额硬上限。回复仅在操作人的当前运行中可见。脚本不能选择接收方、读取答案或继续请求。已送达但未保存与送达未知分开提示。
- `meta.stateKeys` 可以把当前字段名绑定到长期存储键。将 `total` 改名为 `visits` 时声明 `state: { visits: 0 }, stateKeys: { visits: "total" }`，后续版本沿用同一键。省略的字段使用自己的名字。不得重名、重复引用或改变同一存储键的类型。若把 `progress` 从整数改为开关，可声明 `state: { progress: false }, stateKeys: { progress: "done" }`，分别保留旧数值和新开关。新版隐藏字段或重新开放已保留值时，操作人客户端展示 `stateChange`，确认后用 `plugin.prepare.stateReview` 传回摘要。数据变动使旧确认失效。人核对映射后才允许 `acceptStateKeys`，启用时复查修订。回退保留新版本的写入，旧版看不到的新增键可单独查看、导出，重新升级仍能使用。两类合计最多 64 个，删除时一起清除。
- 私人修订的源码包格式为 `ramulus.plugin.source.v1`。只含标题、`sourceDigest` 和文件项 `{ path, blobId, source }`。摘要按路径排序，以路径和内容哈希组成的数组计算。这里的 JSON 外壳只用于传输，收到后仍从包内唯一的 TS 或 TSX 入口构建。标题不参与源码摘要，不能据此推断作者。最多 32 个文件、单文件 256 KiB、源码合计 2 MiB、外层 5 MiB。分享前人工检查源码和依赖。接收端校验字节，Host 再查一遍，凭 60 秒一次性票据创建独立修订 1，并按本地策略重建样例。不携带运行产物、权限、安装或保存的设置。

目录返回可用动作和当前安装代次。文件与差异按已授权的资源引用定位。一次选区复核可包含最多 32 个操作者明确选定的路径，`ctx.workspace.files()` 只返回这些经过 Host 读取和版本复核的成员，`file(path?)` 与 `diff(path?)` 只能定位这组快照。`ctx.workspace.propose(after)` 仍绑定第一项文件，目录写入走单独的 Host 批处理边界。操作者先用 `plugin.workspace.root.open` 绑定工作区内的相对目录，再用 `plugin.workspace.batch.preview` 生成完整差异，最后以同一 `requestDigest` 调用 `plugin.workspace.batch.apply`。创建、替换、重命名和删除最多 64 个操作，现有条目必须提供预览时的版本摘要，新建条目可以在同一批次中继续替换、改名或删除。任一文件、目录或根身份漂移都会拒绝整批，执行中发生外部错误则返回 `outcome_unknown`，不得自动重发。目录句柄只存于 Host 内存，重启、撤权或过期后必须重新选择。Client SDK 另提供 `watchWorkspaceFiles(workspaceId, since?)`，复用 Host 已授权的 SSE 变更信号，只返回路径、大小和原因等失效元数据，调用方必须重新读取正文。省略 `since` 时，Host 从建立连接时的实时边界开始，不重放此前的 durable Host 事件。传入 `since` 只用于恢复既有游标，收到的事件仍只包含目标工作区的 `workspace.changes.dirty`。事件没有路径或路径为空时，必须让该工作区下的全部目录预览失效。目录根为 `""` 时，任意工作区文件事件都视为受影响。子目录根只在事件路径等于根或以 `根/` 开头时失效。预览失效后必须重新绑定目录句柄并重新生成 preview，不能复用旧 `requestDigest`。`workspace.files.watch` 仍只作为作者运行时能力声明，插件内部长连接和页面桥接尚未纳入首发实现。对话不附带试用正文。选区请求不能扩大为全工作区。视图通过 `plugin.invoke` 或独立 `plugin.preview.start` 返回的 `viewLease` 释放。原会话提交 `plugin.view.release {workspaceId, runId, lease}`。释放只退役界面和回调，取消任务单独使用 `plugin.cancel`，已发出的效果必须核对。

详情展示回退造成的改名、隐藏和重新可见字段。把 `stateChange.review` 原样作为 `stateReview` 提交。并发写入后需重新复核。最近记录仅索引操作人自己的最近十次已安装调用。以 Host 终态为准，遇到 `outcome_unknown` 时不重发。

## v1 清单和事件

清单从源码中的静态信息生成。下表是解码所需的最小字段组。协议边界使用严格模式，拒绝重复 JSON 键、原型键、非法数值、未知权限与不支持的必需字段。可选扩展只放在命名空间 `extensions` 中，忽略后不得改变安全判断。

| 对象 | 字段与约束 |
| --- | --- |
| 身份 | `format=1, pluginId, title, license?, sourceDigest`。Host 为私人作品分配独立 ID，另行保存核实的来源与本地修订。显示名可变，身份不可变。 |
| 契约 | `protocol=1, features[], stateVersion?`。首发 SDK、Host 与视图共用一份契约，只检查协议与实际所需特性。插件有持久状态时才写入其状态版本。 |
| 动作 | `actions[{id, input, output, effects[], uses[], optionalUses[], slots[], handler, examples[]}]`。局部 ID 符合 `^[a-z][a-z0-9-]{0,47}$`。运行标识由 Host 加上安装和工作区范围。 |
| 执行 | `handler={kind, path, export, requires[]}`。`script` 绑定隔离图，`host` 绑定独立的受信工厂与静态工具描述。`path` 为包内文件。普通处理函数按导出名定位，工厂内的工具按动作 ID 定位。不接受备用处理函数或由调用方指定的执行器。 |
| 文件 | `files[{path, bytes, sha256, mediaType}], lockDigest?, fixtures[], locales[]`。只列负载，不含清单自身。分发索引在包外记录来源提交与完整对象摘要，避免自引用。 |
| 参数 | `schema` 限有界字符串、布尔、有限数、整数、枚举、数组、对象、可选与可空。默认拒绝额外键，递归深度 ≤ 8，数组 ≤ 1,000 项，字符串 ≤ 16 KiB。引用只能用 Host 分配的资源句柄。 |
| 效果 | `read, localState, workspaceWrite, external, background, native`。Host 对代理操作按真实效果提升风险，声明不足时拒绝。`host.full` 始终按任意本机执行处理，不能标成只读。具体资源和账号永远不随包。 |

首批插槽为 `palette, workspace.panel, selection, conversation.result, agent.action, cli`，后台注册由另行审批的 `automation.target` 消费。每个贡献项以稳定局部 ID 标识，卸载或撤权时移除。禁止覆盖核心标识、优先于安全控制的快捷键和未经用户选择的常驻界面。

视图 v1 以 `Panel` 为根，含 `Stack, Text, Badge, Button, Toggle, Input, Select, List, Table, Meter, Notice, Diff, Progress`。每个节点有 `kind,key`、经校验的属性、允许的子节点和可选的事件引用。只接受语义色、布局与图标令牌，文本按纯文本渲染。最大 512 节点、深度 12、256 KiB。大表使用分页。`Diff` 消费授权片段，不向插件隐式授予文件读取。图表可退为带数值列表，确认始终由宿主绘制。

```json
{
  "frame": {
    "protocol": 1, "instance": "p1", "generation": 5, "revision": 9,
    "root": {"kind":"panel","key":"root","title":"改动排行","children":[
      {"kind":"toggle","key":"tests","label":"包含测试文件","checked":false,"event":"e7"}
    ]}
  },
  "input": {
    "commandId":"cmd-42","instance":"p1","generation":5,"revision":9,
    "event":"e7","value":true
  }
}
```

示例并列两个独立消息。`Toggle` 只接收布尔值，`Input` 提交受限字符串，`Select` 只接收已有选项键，`Button` 无任意附加参数。序列化前将回调留在执行器。令牌须由 Host 生成并绑定调用上下文。刷新后旧事件失效。断线和重复命令处理见[运行设计](design.md)。

## 能力检查与生成记录

- 首发只定义一份插件协议。Host 在能力响应中给出 `protocol=1` 和实际支持的特性。客户端只在双方支持时启用对应功能，按需订阅插件事件。不支持时保留核心体验，不生成旧协议投影。渠道和本次授权仍由 Host 逐次检查。
- 首个检查点提交后用已有事件流通知获准查看者。跨标签页提示只携带变化信号，不带作者、文件或正文。重连按游标核对，授权变化立即清空提示与相关缓存。
- `buildHistory` 只返回作者或获准操作者可见的最近五次尝试，每次最多六步。每步记录真实阶段、Host 时间和相关文件，重试单独计次。无记录时返回空列表。CLI 与工作台读取同一份记录。隔离测试无法执行时标明编译、依赖、隔离或超时原因，只有实际运行且断言为假才显示测试失败。
- `unavailableActions` 标明每个不可用动作与原因。缺少可选图表可呈现数值列表，缺少必需控件则禁用相应操作。未知帧或错代次不能产生确认或写入。恢复时有删除记录待核对的安装保持锁定。
- 预览用合成样例。操作者输入只在[本人试用上下文](security.md#输入和原文的边界)内使用。试用者、工作区或授权变化时销毁上下文，不能把正文写入他人的草稿或样例。

## 正式版本维护

1. 首次上线前直接同步修改 SDK、Host、客户端、CLI、文档与测试。未交付的协议号、实验格式、开关和中间产物都不进入支持范围。构建缓存按实际契约和编译器标识失效。
2. 首次发布时记录实际交付的包格式、SDK、Host 协议、视图和可选能力。后续可添加可选字段。移除行为、改变类型、权限或效果时评审受影响的已发布版本、升级、恢复和停用路径。插件私有状态独立于 SDK 处理。
3. 后续回归只选真实发行的样例、包、Host 和客户端。首次发布前用现有正式版确认基础功能可用，缺少能力时相关插件功能不可用。未来存在受支持的旧版本时再验证相应组合。安全撤权始终优先。
