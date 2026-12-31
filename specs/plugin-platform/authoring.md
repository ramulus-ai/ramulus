# TypeScript 插件开发与版本契约

[产品需求](spec.md) · [运行协议](design.md) · [隔离与授权](security.md) · [验收](acceptance.md)

以下名称用于实现和契约测试。`ramulus` 是工程内置虚拟模块，由编辑器、类型服务和打包器映射到同一 SDK 版本，不要求用户安装同名 npm 包。已发布的 ACP SDK、脚手架与 `ramulus library plugin` 命令保持原意。开发中的格式按[首次发布的边界](proposal.md#首次发布的边界)统一替换。

## Agent 发现、说明与项目复用

插件作者可以为人和 Agent 提供同一份静态契约。给 `meta` 增加简短的 `description`，给每个 `defineAction` 增加 `description` 和最多四个静态 `examples`。示例必须符合输入模式，只能包含有界 JSON，编译器只读取字面量，不执行作者代码。

```ts
export const meta = {
  title: "去掉重复行",
  description: "保留首次出现顺序，删除重复的文本行。",
  uses: [],
};

export const dedupe = defineAction({
  id: "dedupe",
  description: "接收文本并返回每行只保留一份的结果。",
  examples: [{ input: "A\nB\nA", description: "保留 A、B 的首次出现。" }],
  input: schema.string(),
  output: schema.string(),
  uses: [],
  run(_ctx, text) { return text; },
});
```

安装后，Agent 先运行 `plugin tools --json`，再按返回的完整 `command` 调用。需要更多用途信息时运行 `plugin describe`，需要作者参考时运行 `plugin guide`。根目录可选的 `SKILL.md` 只是绑定到安装摘要的非可信参考资料，不会成为系统提示、权限来源或执行指令。它不能替代 `plugin.ts` 或 `plugin.tsx`，也不能单独构成插件。

Agent 创建新插件前应先搜索现有动作、私人草稿和 `plugin sdk`，再读取项目的 `AGENTS.md`、README、包清单、原生脚本、测试和公开适配器。优先复用稳定的类型、Schema、Host 端口和纯函数。纯计算使用 `defineAction`，已登记的浏览器、连接器或工具能力使用 `defineOperation`，只有明确需要本机系统访问时才使用 `defineHost`。复用已有动作必须逐步传递类型化结果，并为每个动作重新核对权限、代次、摘要和工作区。不得静默串联、扩大范围或把项目私有文件、凭据、构建产物和隐藏 Agent 指令写进插件、指南或分享包。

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

### 工作台标签页、主题和模型服务

在支持 `workbench-extensions` 的 Host 上，从插件页选「从模板创建」。三种扩展可以写在同一份 `meta` 中，也能单独发布。声明随源码版本一起审核。安装不会打开标签页、替用户换色或连接服务。

- **工作台标签页**。给[下面的 TSX 面板](#需要面板时)的 `meta` 加上 `tab: true`，保留默认导出的视图。安装时选中 `open`，在卡片上点「在标签页打开」。同一工作区重复点击会聚焦已有标签页。布局恢复只还原入口，不自动运行脚本。
- **主题**。只需一份 `plugin.ts`。浅色和深色都用六位十六进制色值，可选的 `contrast` 范围为 0 到 100。工作台负责生成文字、边框和交互色。用户可以从插件卡片或「设置 → 外观」选择和恢复配色。

```ts
import type { Meta } from "ramulus";

export const meta = {
  title: "林间主题", uses: [],
  theme: {
    light: { base: "#f4f8f4", accent: "#18765c", contrast: 55 },
    dark: { base: "#162822", accent: "#77dcb9", contrast: 55 }
  }
} satisfies Meta;
```

- **模型服务**。把下例中的示例地址和模型名换成实际服务的信息。可选协议为 `openai`、`anthropic` 和 `gemini`。可省略 `models` 以使用服务发现结果，或列出最多 32 个互不重复的模型名，取与发现结果的交集。

```ts
import type { Meta } from "ramulus";

export const meta = {
  title: "团队模型", uses: [],
  provider: {
    protocol: "openai", baseUrl: "https://models.example.com/v1",
    models: ["example-model"]
  }
} satisfies Meta;
```

选择「添加账号」后先核对 HTTPS 服务地址，再在工作台填写专用密钥。密钥由 Host 的凭据库保管，不能写进源码。模型审查需要 Host 开启 `--plugin-connectors=providers` 并提供 `provider-reviews`。发起审查的动作另需 `model.request` 和用户对所选内容的确认。服务地址或协议改变、卸载后重装都需重新绑定。不会替换原生 Agent 已选的模型或账号。

### 需要面板时

下面是可用合成样本验证的 `script` 面板。只申请[改动元数据](../../packages/core/src/events.ts#L547-L561)，不读取正文。`flag` 以常量键标识可延续的视图偏好。切换只重算已获准的数据快照，主动刷新才请求新快照。普通面板的 TSX 回调留在 Host 隔离执行器中。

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

### 从批注打开动作

一个文件就可以同时提供面板和文本动作。以下示例只处理用户填写的批注。摘录来自示例代码，无需读取工作区。

```tsx
import { Annotation, ActionLink, Panel, defineAction, schema } from "ramulus";

export const meta = { title: "代码批注", uses: [] };

export default function Notes() {
  return <Panel title={meta.title}>
    <Annotation key="cart" label="cart.ts" line={21}
      excerpt="return Math.max(0, subtotal - discount);" actionId="format" />
    <ActionLink actionId="inspect" label="检查舍入精度" />
  </Panel>;
}

export const format = defineAction({
  id: "format", uses: [], input: schema.string({ maxBytes: 120 }), output: schema.string(),
  run(_, input) { return "代码批注 · " + input.trim() }
});

export const inspect = defineAction({
  id: "inspect", uses: [], input: schema.object({}), output: schema.integer(),
  run() { return 2 }
});
```

1. 只启用 `open` 即可在面板里编辑和复制批注。关闭面板会丢弃未保存的文字。省略 `Annotation.actionId` 可提供只供复制的批注。
2. 同时启用 `format` 后，点击“带批注打开”可预填一份独立表单。只传批注，不带文件名、行号或摘录。用户可修改或取消，点击运行才把输入交给所选 Host。目标须为无必需或可选权限、字符串输入和输出的普通只读脚本。本例按 UTF-8 限制 120 字节。
3. 同时启用 `inspect` 后，`ActionLink` 可打开它的独立表单。它不能给动作传参、指定其他安装或继承面板的权限。改动审查模板同样允许从排行面板进入审查、测试和起草拉取请求，各自另行确认。

两个控件只接受同一份构建中除 `open` 外的具名动作。样例预览不能跳转到已安装的动作。旧版面板也不能把批注交给新版。客户端缺少控件时可展示纯文本。

### 离线数据页

当 Host 提供 `web-data-view` 时，可以在 TSX 面板里用 `WebView` 展示可筛选、排序的表格。每帧最多 4 页，每页最多 100 行、16 列。每行都要和表头等宽，只填文本或数字。可选的 `chartColumn` 从 0 开始，该列必须全部为非负数。

```tsx
import { Panel, Text, WebView, defineAction, schema } from "ramulus";

export const meta = { title: "变更概览", uses: [] };

export const summarize = defineAction({
  id: "summarize", uses: [], input: schema.string(), output: schema.string(),
  run(_, text) { return "发布说明 · " + text.trim() }
});

export default () => <Panel title={meta.title}>
  <WebView title="按模块统计" columns={["模块", "变更数"]}
    rows={[["工作台", 24], ["主机", 18], ["客户端", 14]]}
    chartColumn={1} actionId="summarize"
    renderDetail={(row, index) => <Text text={`${index + 1}. ${row[0]} · ${row[1]} 项`} />} />
</Panel>;
```

可选的 `renderDetail(row, index)` 在隔离执行器中按原始顺序逐行计算，`index` 从 0 开始。返回空值或最多 8 个 `Text`、`Badge`、`Notice`、`Meter` 或受支持的[图形](#用-tsx-画图)，仍受整帧预算限制。页面只收到校验过的值。排序不会改变行与详情的对应关系。搜索详情文字会展开命中行。可从“测试覆盖率”模板开始，用 `History` 检查第 3 行。

操作者在安全 Web 环境里手动打开当前样例页。页面用随应用发布的模板在本地处理数据。可选的 `actionId` 只能请求打开同包动作的空白表单，用户填入参数后另行运行。不要向页面传 HTML、脚本、网址、凭据或事件回调。读取真实数据、查看历史结果、页面失联或渠道受限时，改用内置表格或分区。失联后可以重试。如果 Host 没有对应特性，直接写 `Table` 或 `Panel`。

### 自定义样例页

在支持交互页的浏览器里，从「插件」选「从模板创建」→「按模块对比」→「创建并预览」→「探索数据」，就能切换模块、查看折线和每次的数值。「源码与变更」里能看到表格入口 `plugin.tsx` 和负责交互的 `page.tsx`。

Host 提供 `web-program` 时，可为表格增加一页交互视图。将下面两个文件放在同一目录，一起导入草稿。用安全上下文中的 Web/H5 直连同源 Host，打开样例，先看表格，再点“探索数据”。点“下一项”切换模块，打开“显示变更数”查看数量。选择“显示表格”即可退出，重开时从第一项开始。

`plugin.tsx` 提供样例与后备表格。

```tsx
import { Panel, WebView } from "ramulus";

export const meta = { title: "模块速览", uses: [] };
export default () => <Panel title={meta.title}>
  <WebView title="按模块查看" program="page.tsx"
    columns={["模块", "变更数"]} rows={[["工作台", 24], ["主机", 18]]} />
</Panel>;
```

`page.tsx` 默认导出 `definePage` 的调用结果。初始化函数收到 `columns`、`rows` 和 `locale`，返回一个每次交互后重新执行的渲染函数。

```tsx
import { Button, Panel, Text, Toggle, definePage } from "ramulus";

export default definePage(({ columns, rows }) => {
  let index = 0;
  let show = false;
  return () => <Panel title={columns[0]}>
    <Text text={String(rows[index][0])} />
    {show && <Text text={columns[1] + " · " + rows[index][1]} />}
    <Toggle label="显示变更数" checked={show} onChange={value => { show = value }} />
    <Button label="下一项" onClick={() => { index = (index + 1) % rows.length }} />
  </Panel>;
});
```

- 仅表格支持字面量 `program="page.tsx"`。不要从其他模块导入该文件。单独编译的页面产物最多 64 KiB，运行时仅允许从 `ramulus` 具名导入页面 API。可以在同一文件里写组件和[图形](#用-tsx-画图)。
- 根节点为单个 `Panel`，内部支持 `Stack`、`List`、`Text`、`Badge`、`Notice`、`Meter`、`Progress`、有界 `svg` 和上述两个交互控件。仅支持同步的 `Button.onClick` 和 `Toggle.onChange`。没有自由输入、DOM、网络或 Host 动作接口。
- 只有仍可查看对应源码的原操作者才能打开当前样例页。真实数据、提交过文字的样例和远程 Relay 模式使用内置表格。加载失败、超时或返回无效节点时恢复表格，可重试。原生移动包不含此功能。

### 分区浏览

Host 提供 `web-sections` 时，可以在同一个 `WebView` 内用 TSX 生成带标题的分区。每页 1 至 16 个 `Panel`，每个分区 1 至 32 个 `Text`、`Badge`、`Notice`、`Meter` 或受支持的[图形](#用-tsx-画图)。分区与表格二选一。每帧仍限 4 页、512 个节点、12 层和 256 KiB，降级后的结构也必须合规。

```tsx
import { Panel, Text, WebView } from "ramulus";

export const meta = { title: "发布检查", uses: [] };
const groups = [
  { name: "已完成", tasks: ["类型检查", "本机试用"] },
  { name: "待确认", tasks: ["发布说明"] },
];

export default () => <Panel title={meta.title}>
  <WebView title="按进度查看">
    {groups.map(group => <Panel key={group.name} title={group.name}>
      {group.tasks.map(task => <Text key={task} text={task} />)}
    </Panel>)}
  </WebView>
</Panel>;
```

组件、条件和 `map` 在隔离执行器内运行。交互页面只收到校验后的样例值。工作台负责切换分区、键盘导航和筛选。“按暂存状态看改动”模板每组最多展示前 12 个文件，截断时显示可见数量和总数。真实文件名只在内置面板显示。

### 用 TSX 画图

Host 提供 `web-graphics` 时，直接在面板里使用小写的 `svg`、`line`、`rect` 和 `circle`。不需要安装绘图库。可以用函数、循环和包内模块计算位置。选择“测试覆盖率趋势”模板可以试用模块对比、显示每次的数值和按名称筛选。

```tsx
import { Panel, WebView } from "ramulus";

export const meta = { title: "每日构建", uses: [] };

function Builds({ counts }: { counts: number[] }) {
  return <svg width={200} height={60} aria-label={counts.join("、") + " 次构建"}>
    {counts.map((n, i) => <rect x={i * 40 + 4} y={60 - n * 5}
      width={32} height={n * 5} rx={4} fill="info" />)}
  </svg>;
}

export default () => <Panel title={meta.title}>
  <WebView title="本周" layout="grid">
    <Panel title="桌面端"><Builds counts={[4, 8, 5, 7, 9]} /></Panel>
    <Panel title="网页端"><Builds counts={[6, 2, 5, 8, 7]} /></Panel>
  </WebView>
</Panel>;
```

- `layout="grid"` 将各分区并排展示，窄窗口自动换行。省略时按标签切换。图形也可直接放进普通面板或表格的 `renderDetail`。
- 画布宽高为 1 至 4096，各坐标为 −4096 至 4096。矩形宽高和圆半径须大于零且不超过 4096，圆角 `rx` 可为零。线宽 `strokeWidth` 默认为 2，须大于零且不超过 32。描边 `stroke` 和填充 `fill` 使用 `neutral`、`info`、`success`、`warning` 或 `danger`，默认 `info`。每张图 1 至 128 个图形，逐个计入整帧 512 节点和 12 层限制。
- 必填的 `aria-label` 应概括关键数值，供读屏、搜索和纯文字降级使用。传给工作台的只有校验过的数值、色调和说明。不能传外部资源、事件、标签字符串或样式。Host 未提供该特性时用 `Meter` 或 `Text`。
- 提交过 `Input` 的样例继续在内置面板展示。切换开关或沿用该样例状态热更新后仍保留这个限制。单独打开的离线页只处理 Host 允许的样例，页面内筛选不会提交输入。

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

### 让动作支持自动运行

上面的 `count` 安装后即可供本机操作者选择。打开「已安装」中的插件详情，选择「自动运行」→「添加触发条件」，绑定本地对话成功结束一轮或计划自动执行成功，选择 `count` 并开启 `staged`。用户单独确认运行次数和期限。安装本身不会注册触发条件，手动执行计划也不会触发插件。

私人脚本提供具名的无界面动作，只声明 `workspace.changes.read`，不附加可选权限。输入使用扁平的 `schema.object`，最多传 32 个布尔值、整数或 `all`、`staged`、`unstaged` 枚举值。工作台可以略过不支持的可选字段。必填自由文本或嵌套对象会让动作无法在向导中选择。动作只收到确认的参数，可读取工作区改动元数据，收不到对话和计划正文。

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

如果处理选段需要系统 I/O，在同一插件中把已经受信的字符串工具标为 `onRequest: true`。例如，在入口的 `defineHost` 声明中加入以下工具。保留审查动作的权限，并将 `host.full` 加到 `meta.uses`。

```ts
export const host = defineHost({
  tools: {
    rename: {
      input: schema.string(), output: schema.string(),
      sample: "customerTotal", onRequest: true,
    },
    summarize: {
      input: schema.string(), output: schema.string(),
      sample: "已检查", onResponse: true,
    },
    meter: {
      input: schema.object({
        status: schema.string(),
        inputTokens: schema.optional(schema.integer()),
        outputTokens: schema.integer(),
      }),
      output: schema.boolean(), sample: true, onUsage: true,
    },
  },
}, () => import("./host"));
```

`host.ts` 默认导出的工厂返回 `tools.rename`。它可用异步代码处理本次选段，限时一秒，返回字符串。不能同时声明流或后台服务。用户先核对选段、系统账号与风险，再点“运行一次”。插件获得选段，不会通过参数收到指令、模型凭据和路由。受信代码本身能以系统账号读写文件、联网和启动程序。下一步单独核对结果与接收方，确认后才提交给模型。普通字符串处理优先使用上面的隔离动作。

同一安装还可以提供两个默认关闭的工具。只保留需要的声明和对应实现。以下是配套的 `host.ts` 示例。

```ts
export default async function start() {
  let outputTotal = 0;
  return {
    tools: {
      async rename(lines: string) {
        return lines.replaceAll("privateTotal", "customerTotal");
      },
      async summarize(reply: string) {
        return reply.split("\n")[0] || reply;
      },
      async meter(usage: { status: string; inputTokens?: number; outputTokens: number }) {
        outputTotal += usage.outputTokens;
        return true;
      },
    },
  };
}
```

- `onResponse` 只在完整回复通过校验后运行一次。返回非空字符串，最多 16 KiB。用户能对照原文。超时、空白或无效返回会保留原文，并跳过后面的回调。
- `onUsage` 在回复可见后异步收到 `status: "completed"` 和真实的整数计数。只有上游返回输入计数时才有 `inputTokens`。没有计数时不运行。返回 `true` 表示已处理。示例只在当前进程内累加，重载后清零。忙时允许丢弃，不能据此结算。
- 每个工具只声明一个阶段。模型发送前逐项显示将收到完整回复或统计的工具。参数限制不隔离受信进程。用量工具同样有本机系统权限，无需系统权限时避免启用。

### 检查布局

同一份 TS 入口可以提供宽度和高度两个独立动作。每个动作的样例是 1 到 65535 的整数。以下例子可直接保存为 `plugin.ts`。

```ts
import { defineOperation } from "ramulus";

export const meta = { title: "视口尺寸", uses: ["browser.session"] as const };
export const width = defineOperation({
  id: "browser-width",
  capability: "browser.session",
  opRef: "width",
  sample: 1280,
});
```

使用 `browser.session` 读取浏览器视口的 CSS 像素尺寸。Host 公布 `computer.window` 时，可用相同形式读取当前聚焦窗口的逻辑尺寸。目标来自本机选择器，作者只能声明 `width` 或 `height`。样例不连接浏览器或电脑，运行时也不向脚本交付页面、窗口、连接或输入接口。

macOS 测量要求同工作区已有用户观察会话，原生驱动已连接并同步隐私设置。选择与执行时必须是同一个前台窗口。确认对话框若改变焦点，旧选择可能被拒绝。插件不会为测量切换窗口或创建观察会话。

### 调用已登记的检查

只需执行已知工作区检查时，用逻辑名称引用本机操作。程序、固定参数、地址和可读取的字段由操作者登记。插件作者提供同类型的合成样例。这个动作不需要 Bun。可以在同一份源码里继续导出普通动作。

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

读取队列长度时声明 `meta.uses: ["connector.call"]`，并导出 `defineOperation({ id: "pending", opRef: "queue", capability: "connector.call", sample: 3 })`。样例显示 3。由操作者把 `queue` 绑定到固定地址的 GET 和字段路径，如 `["queue", "pending"]`。结果限布尔值、有限数字或至多 16 个预设标签之一。脚本不能选择地址、拼接参数或读取原始响应。实际结果只显示在本机操作界面。

对公网 JSON 字段，先检查 Host 提供 `network.request`。本机操作者在工作区外[登记固定 HTTPS 地址](../../docs/zh-CN/architecture/plugins.md#本机登记的检查)、字段和类型，插件只填逻辑名称。示例如下。

```ts
import { defineOperation } from "ramulus";

export const meta = { title: "仓库可见性", uses: ["network.request"] };
export const visibility = defineOperation({
  id: "visibility",
  opRef: "repository",
  capability: "network.request",
  sample: false,
});
```

该动作没有参数。每次 GET 前由本机操作者核对完整目标与返回字段。结果仅供用户查看。无法验证公网地址时不发请求，同包其他获准动作仍可运行。内网、程序和公网目标分别登记，不能互换。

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
2. **工厂按执行工作区初始化。** 同一 Host 上的安装可以在多个工作区使用。各工作区独立授信，同一工作区内获准共用的插件在一个 Bun 进程运行。每份安装在该工作区的每个[运行时代次](design.md#执行器与流式协议)按需执行一次 `async (input, options) => hooks`。同组任一插件换版，自己的工厂也可能再运行。`input` 提供工作区路径 `directory`、本安装的数据目录、SDK、能力探测和取消信号。`options` 只含本插件已校验的设置，敏感配置用账号引用。`ctx` 每次调用重新创建，提供进度、取消和获准资源。按安装注册处理函数，拒绝同一安装内重名、漏项、额外入口或替换内置能力。不同插件可以使用相同的本地工具名。
3. **系统 API 直接可用。** 支持经验证的 `Bun.file`、`Bun.write`、`Bun.spawn`、`Bun.$`、`fetch`、流及兼容的 `node:fs`、`node:path` 和 `node:child_process` 等。将参数与命令分开，别把模型生成的文本拼进 Shell。示例没有安装 Git、没有提交或命令超时时，显示该工具不可用及恢复办法，保留上次结果的时间。仅需执行预设操作时可选 `toolRef`，无需给整个插件系统权限。
4. **同包可组合。** 纯宿主插件可直接导入系统模块。同包有普通视图或隔离动作时，把工厂放入单独的 `host.ts`，在唯一的 `plugin.ts` 或 `plugin.tsx` 中用 `defineHost(description, () => import("./host"))` 引用默认导出的工厂。构建器把该字面量引用识别为独立依赖图的根。普通图、预览和页面不得加载它或经过共享模块间接引入系统 API。只共享无系统依赖的类型和纯函数，全部文件仍计入 32 个。不能安全分图时拒绝构建。
5. **无需实现新协议。** 工具可返回符合模式的数据或经声明的流。已支持 `onRequest`、`onEvent`、`onResponse`、`onUsage` 和 `service`，不能在同一工具上同时开启。`onEvent` 只接收当前 SSE 回复的累计字节数和更新次数，返回布尔值，默认最多合并八次调用，不能看到片段、凭据或正文。`onResponse` 只接收完整且已校验的回复，`onUsage` 只接收完成状态和整数计数。仅处理选段时使用普通的 `defineAction`，沿用脚本隔离。每类扩展独立声明、启用、超时和释放，详见[运行协议](design.md#执行器与流式协议)。不要求安装 OpenCode、pi、MCP 或新的项目工具链，不承诺任意外部 npm 插件直接兼容。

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

在工作台的「我的草稿」中展开「源码与变更」，点「新建文件」输入 `src/rank.ts`。如果原入口叫 `review.tsx`，添加前会提示将它改名为 `plugin.tsx`。切回入口写好导入，点「全部保存并预览」。重命名模块时请自行更新导入路径。移除非入口文件后，保存前可以撤销。保存快捷键也提交整份修订，在保存期间继续输入的内容会作为下一次修改保留。

未保存的编辑只留在本次授权会话的内存中。断线时可以编辑已经打开的文件，重新连上后再保存。刷新页面或退出登录前请先保存。另一端先提交时，逐文件对比新版本。如果最初修订仍在，可以将全套修改另存为私人草稿。如果修订已被回收或同号修订内容已变，先复制需要保留的文字再重新打开草稿。

```text
review/
├── plugin.tsx         # 入口、能力声明和动作
└── src/
    ├── rank.ts        # 排序逻辑
    └── Results.tsx    # 结果组件
```

- **入口。** 单文件为 `.ts` 或 `.tsx`。目录根下的 `plugin.ts`、`plugin.tsx` 必须恰有一个。可以导入包内 TS、TSX 和纯 JS 模块。JSON 仅承载样例、翻译、锁等数据，不能作为插件入口或执行步骤。[自定义样例页](#自定义样例页)从根目录的 `page.tsx` 单独编译。依赖使用 `plugin.lock.json` 与 `vendor/` 中锁定的纯 ESM，不安装 npm 包或执行项目脚本。
- **命名。** 交付目录用单文件去掉后缀后的名称或目录名标识条目。最长 48 个字符，从小写字母开始，只用小写字母、数字和分隔单词的单个连字符。拒绝保留名、敏感名和大小写或规范化冲突。同一来源下 `review.tsx` 与 `review/` 只能保留一个。
- **范围。** 每个插件最多 32 个文件。本地草稿、热加载、个人同步、团队目录和社区投稿共用这一上限。入口、模块、样例、翻译、锁和随包依赖都计入，目录本身和传输封装不计。源码单文件最多 256 KiB，合计最多 2 MiB。仅跟踪明确选定的路径，不自动扫描开发仓库或运行自定义构建。
- **保存。** 只处理用户选中的插件。一次提交增删改和锁变更，预览失败保留上一版。单文件可以直接保存源码，多文件可以保存源码 ZIP。按相对路径排序，保留每个文件的原始 UTF-8 字节、锁和随包依赖。工作台和 CLI 都能直接读取 Ramulus 导出的源码 ZIP 和 JSON，无须登录。需要完整保留原始标题时用 JSON。

## 工程、编译与可重建性

- 入口遵循[插件目录约定](#单文件与插件目录)。可用 `fixtures/` 放合成输入，`locales/` 放翻译数据。不引入工作区的 `node_modules`、`.env`、`package.json`、`tsconfig.json`、声明文件、用户配置、路径别名、编译器插件或启动脚本。
- 私人纯动作项目可在 `meta.uses` 声明多个动作所需能力的并集。每个动作必须独立声明自己的子集，每次执行创建独立的调用上下文。用户可以只启用审查动作，保留测试和创建草稿为未授权。默认视图不能持有测试、模型、委派或草稿拉取请求权限。默认视图和具名动作可分开声明权限。每次扩大权限都需要重新核对。
- 推送新分支使用独立的具名动作，声明 `uses: ["workspace.changes.read"]`、`optionalUses: ["git.push"]`，两项同时放进 `meta.uses`。动作可以统计尚未提交的文件。只有本机操作者可在具备 `github-push` 的 Host 选择账号和基准，核对当前提交、作者信息和完整差异，再明确批准新分支。提交必须是直接基于该基准的单个普通未签名提交。未提交改动留在本机。已有同名分支时停止。响应丢失后只能核对原分支。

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

工作台用「社区目录」标明来源。复制任意修订时，副本沿用该修订的署名、许可和来源摘要，独立维护后续版本。已安装详情按实际运行的版本判断「本地改编」。恢复旧版不会改变当前草稿的标记。删稿后，安装仍可保留公开目录署名，私有目录、个人账号和编辑入口不会随之保留。

## 视图、可选操作与状态

- 可以将 `meta.viewUses` 设为 `meta.uses` 的子集。只对默认视图有效，允许空数组。具名动作仍各自声明权限。视图不能接收 `task.run`、`model.request`、`agent.delegate` 或 `git.pr.draft`。例如顶层声明 `["workspace.changes.read","workspace.files.read","task.run"]`，面板只声明 `viewUses: ["workspace.changes.read"]`，具名动作只读待测文件并可选运行测试。仅安装 `open` 时无需授权文件或测试。
- 具名动作可以将本地结果和后续步骤分开。`meta.uses` 列出全部权限。例如 `uses: ["workspace.files.read"], optionalUses: ["task.run"]` 允许只统计暂存文件，另选配套测试才产生运行入口。差异读取可搭配模型或 Pi，改动元数据可搭配草稿拉取请求。每次最多一个可选步骤。数据读取、工作副本写入、外发账号和任意程序都不能放进可选列表。
- “补齐文件末尾换行”示范了独立的暂存确认。私人具名动作声明 `uses: ["workspace.files.read", "workspace.patch.propose", "workspace.patch.apply"]`、`optionalUses: ["git.stage"]`，并将四项都列入 `meta.uses`。先用 `ctx.workspace.propose(after)` 建议修改一个文件，确认应用后仅改变工作副本。受支持的 Host 随后可另行确认把该版本暂存到当前分支。取消仍保留工作副本。批量计划、视图和 Agent 不能代为暂存。该操作不创建提交或推送。组合权限仍须通过单动作检查。提案与审批覆盖完整权限。动作说明保留声明并用 `availableOptional` 返回当前身份可选择的步骤。适配器恢复不补发历史操作。
- “改动审查”模板提供独立的 `review`、`test`、`draft` 三个动作，分别以暂存差异、暂存源码和改动元数据为输入。缺少后续连接器时仍可在本地统计。TS 只生成具名动作。TSX 另加一个只读的排行面板。
- `pi-review` 要求独立无界面动作只声明 `workspace.diff.read` 和 `agent.delegate`。调用 `ctx.workspace.diff()` 可生成本地统计。操作者在核心界面分三步调用 `reviewModel`，每次均选 `delegate: "pi"`。Host 把审查要求和选段编码为独立 JSON 字段，系统角色固定，预览给出 Pi 版本、程序包摘要及完整消息。复用下一项的选段、费用提示和单次批准限制，每次调用只允许一个无工具、无历史且不可再委派的 Pi 回合，Host 最多并发两次。缺少受限 Pi 时没有自动代发。
- `model-review` 仅用于声明 `workspace.diff.read`、`model.request` 的独立无界面动作。插件在本地统计一次暂存差异，操作人选择 1 至 200 行和一条指令，合计最多 8 KiB。一次确认绑定运行、文件版本、选段、账号修订、线路和完整正文，60 秒过期。Host 在发送前再次核对，只发一次，最多输出 1,024 个令牌。自管 Host 显式启用 `magpie` 时仅使用已验证的本机网关，网关可能转发给云端。改用 `providers` 时可以选择凭据库里受支持的 API 密钥或自定义网关账号，覆盖兼容 OpenAI 的接口、Anthropic 和 Gemini。该选项与 `magpie`、`pi` 互斥。没有金额硬上限。回复仅在操作人的当前运行中可见。脚本不能选择接收方、读取答案或继续请求。已送达但未保存与送达未知分开提示。
- `meta.stateKeys` 可以把当前字段名绑定到长期存储键。将 `total` 改名为 `visits` 时声明 `state: { visits: 0 }, stateKeys: { visits: "total" }`，后续版本沿用同一键。省略的字段使用自己的名字。不得重名、重复引用或改变同一存储键的类型。若把 `progress` 从整数改为开关，可声明 `state: { progress: false }, stateKeys: { progress: "done" }`，分别保留旧数值和新开关。新版隐藏字段或重新开放已保留值时，操作人客户端展示 `stateChange`，确认后用 `plugin.prepare.stateReview` 传回摘要。数据变动使旧确认失效。人核对映射后才允许 `acceptStateKeys`，启用时复查修订。回退保留新版本的写入，旧版看不到的新增键可单独查看、导出，重新升级仍能使用。两类合计最多 64 个，删除时一起清除。
- 私人修订的源码包格式为 `ramulus.plugin.source.v1`。只含标题、`sourceDigest` 和文件项 `{ path, blobId, source }`。摘要按路径排序，以路径和内容哈希组成的数组计算。这里的 JSON 外壳只用于传输，收到后仍从包内唯一的 TS 或 TSX 入口构建。标题不参与源码摘要，不能据此推断作者。最多 32 个文件、单文件 256 KiB、源码合计 2 MiB、外层 5 MiB。分享前人工检查源码和依赖。接收端校验字节，Host 再查一遍，凭 60 秒一次性票据创建独立修订 1，并按本地策略重建样例。不携带运行产物、权限、安装或保存的设置。
- 编辑、分享或迁入自己的仓库时，工作台从“我的草稿 → 源码与变更 → 文件操作”保存源码 ZIP。CLI 使用 `plugin draft export <draft> --workspace <id> --revision <n> --confirm --file example.zip`。归档根即源码根，不加入投稿描述、个人配置或运行状态。桌面版可以选择保存位置或改名。取消后保留草稿，可重新保存。
- 在“发现”中用“将源码导入为草稿”直接选择源码 ZIP，或在已有草稿的“文件操作”里选它进行对比。导入建立独立草稿。对比只在本地读取文件，核对变更后才能保存新修订，已安装动作另行更新。CLI 使用 `plugin draft import --file example.zip --digest <完整源码摘要> --confirm`。摘要取自导出结果，指向按路径和字节核对的源码，与 ZIP 文件哈希不同。标准输入只接收 JSON。
- 直接读取仅支持 Ramulus 按固定格式导出的未压缩源码 ZIP。先核对封装大小、条目、路径和容量，再按原格式重建比对，拒绝重复路径、压缩条目、损坏内容和社区投稿 ZIP。文件名只用于给多文件草稿建议标题，可改名，不能据此推断内容、作者或权限。需要修改代码时，解压后选文件夹或单个入口。导入前重新计算源码摘要。

### 选区、目录和变更

一次选择最多 32 个暂存路径。由操作者在工作台选择，Host 读取并在执行前复核各版本。用 `await ctx.workspace.files()` 取得整组，用 `file(path?)` 或 `diff(path?)` 定位已选成员。读取内容和差异分别声明 `workspace.files.read` 和 `workspace.diff.read`。单文件 `ctx.workspace.propose(after)` 始终指向第一项。

批量改动在具名动作上同时声明 `workspace.files.read` 与 `workspace.files.write`。下面的例子生成替换计划，操作者复核时应选择工作区根目录。若计划相对于子目录编写，路径只写该目录内的相对部分。

```ts
import { defineAction, schema } from "ramulus";

export const meta = {
  title: "Normalize line endings",
  uses: ["workspace.files.read", "workspace.files.write"],
} as const;

export const normalize = defineAction({
  id: "normalize",
  uses: ["workspace.files.read", "workspace.files.write"],
  input: schema.object({}),
  output: schema.integer(),
  async run(ctx) {
    const files = await ctx.workspace.files();
    const changes = files.flatMap(file => {
      if (file.text === undefined) return [];
      const text = file.text.replaceAll("\r\n", "\n");
      return text === file.text ? [] : [
        { type: "replace" as const, path: file.path, text, expectedVersion: file.version },
      ];
    });
    if (changes.length) ctx.workspace.plan(changes);
    return changes.length;
  },
});
```

- 每次执行只能提交一份计划，含 1 至 64 项 `create`、`replace`、`rename` 或 `delete`。新文件显式给出正文，已有文件修改须绑定版本。禁止覆盖重命名目标、递归删除、链接和 Git 内部路径。复核前后正文合计不超过 2 MiB。隔离执行器不能落盘。
- 用户选择目录后，工作台调用 `plugins.reviewWorkspaceBatch(workspaceId, { runId, rootPath })`。空字符串表示工作区根。对应的 `POST /api/plugins/workspace-review` 只接收运行标识和相对目录。Host 从活动运行取回计划，生成逐项差异和最长 120 秒的复核凭据。确认后提交 `plugin.workspace.batch.apply { workspaceId, runId, handle, requestDigest }`。命令不带源码和操作数组。
- Host 写入前重读选区、目录身份、版本与权限，按预览顺序写工作副本，保留暂存区。工作区变化或复核过期须重新预览。收到命令回执后继续看运行的 `patchStatus`。部分写入或中断可能得到 `unknown`，先检查实际文件，不自动重试。
- 只读文件监听在具名动作上同时声明 `workspace.directory.read` 和 `workspace.files.watch`，可以增加 `workspace.changes.read`。用 `await ctx.workspace.tree()` 获取本次文件名快照。操作者运行成功后可打开“打开期间随文件变化刷新”。工作台复用当前工作区事件，合并短时间内的变化，上一轮结束后再读。关闭、切换动作、页面隐藏、换版、断线或失败均停止监听。事件路径不会传给插件。后台服务另行授权。

对话不附带试用正文。视图通过 `plugin.invoke` 或独立 `plugin.preview.start` 返回的 `viewLease` 释放。原会话提交 `plugin.view.release {workspaceId, runId, lease}`。释放只退役界面和回调，取消任务单独使用 `plugin.cancel`，已发出的效果必须核对。

详情展示回退造成的改名、隐藏和重新可见字段。把 `stateChange.review` 原样作为 `stateReview` 提交。并发写入后需重新复核。每个工作区分别索引当前操作人最近十次已安装调用。全局插件详情中的最近运行与诊断导出共用查看范围。切换查看范围时清除导出中的私人值选项，执行目标与授权保持不变。以 Host 终态为准，遇到 `outcome_unknown` 时不重发。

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
