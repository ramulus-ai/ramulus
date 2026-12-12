# Ramulus 产品设计

[English](DESIGN.md) · [架构](ARCHITECTURE.zh-CN.md) · [文档](docs/zh-CN/index.md)

## 产品意图

以原生方式接入外部 Agent，编排它们，并在同一处管理和使用它们。[产品概览](docs/zh-CN/product/overview.md)

## 视觉语言与质感

Ramulus 是陪伴日常创作与工程协作的工作伙伴，而不是冰冷的工具控制台。界面以**大圆角亲和力**为骨架，追求**优美、优雅、有意思**的整体气质——柔和舒展而不显得幼稚，从容克制而不流于冷淡，在细腻的质感与恰到好处的巧思中让高频使用成为一种愉悦的体验。

### 舒展同心的大圆角几何

Desktop、Tablet 和 Phone 共享同一套形状语法（[base.css](packages/workbench-ui/src/styles/base.css)）：

- **交互控件采用胶囊形（`--radius-pill: 999px`）**：按钮、chip、pill、标签、分段切换、开关、滑块轨道、滚动条滑块与单行输入框。
- **紧凑目标采用正圆形（`--radius-round: 50%`）**：纯图标按钮、头像、滑块拇指、开关圆钮、状态点与紧凑标识。
- **容器采用舒展的同心圆角（`外圆角 = 内圆角 + 内边距`）**：嵌套层级彼此呼应、曲率自然包裹，消除生硬夹角与拥挤感。例如 Library、Plans、History、设置页与嵌入式浏览器中的分组列表卡片统一以 `--radius-card: 22px` 外壳搭配 `10px` 内距与 `--radius-nav: 12px` 内嵌图标块；向导选项卡片以 `--radius-control: 16px` 外框嵌套 `--radius-nav: 12px` 图标徽标。

| 角色 | Token | 圆角值 | 典型界面元素 |
| --- | --- | --- | --- |
| 内联标记 | `--radius-mark` | `8px` | 行内代码、代码块、紧凑徽标 |
| 导航与图标块 | `--radius-nav` | `12px` | 侧边栏条目、菜单项、标签页、活动记录行、列表图标块 |
| 紧凑容器 | `--radius-control` | `16px` | 导航栏图标项、多行输入框、向导选项卡、分组开关列表 |
| 浮层菜单 | `--radius-menu` | `18px` | 下拉菜单、新建菜单、弹出浮层 |
| 卡片与消息气泡 | `--radius-card`、`--radius-message` | `22px` | 分组列表卡片、事项聚落、提示条、用户消息气泡 |
| 核心焦点容器 | `--radius-composer`、`--radius-dialog` | `28px` | 对话输入框坞站、对话框、引导向导、抽屉与浮窗 |

响应式布局只调整触控热区、间距和信息密度，**绝不改变形状角色**。无论桌面大屏还是手机窄屏，胶囊始终是胶囊，大圆角容器始终保持柔和舒展的轮廓。

### 六套明暗配色与同心波纹切换

- **温润耐看的配色体系**：内置 `neutral`（默认纯净白底与曜石石墨）、`ramulus`（青瓷素白与深松玉绿）、`paper`（书页暖白与烘焙深咖）、`rose`（山茶柔白与暮梅深黑）、`iris`（雾岚薰紫与暮夜深靛）、`slate`（冷雾石板与极夜深蓝）六套明暗配色（[palettes.css](packages/workbench-ui/src/styles/palettes.css)）。每套配色均按 OKLCH 感知色阶严格校准表面层级（`--inset < --sidebar < --surface <= --raised`），在深色下以低饱和染灰与克制的细描边营造沉静耐看的层次，并配以清晰的品牌强调色（`--brand-accent`、`--button`、`--focus`）和语义状态色（`--status-running`、`--status-attention`、`--status-accepted`、`--status-error`）。
- **色点极性与当前外观严格一致**：账号浮层与设置页中的配色色点始终随当前浅色/深色外观动态映射——浅色模式展示各配色的浅色强调色，深色模式展示对应的深色强调色，绝不反向或写死静态色值。
- **全界面语义色覆盖**：包括嵌入式浏览器工具栏、起始页磁贴、批注浮层与采集 HUD 在内的所有界面，全部基于 Workbench 语义 token 着色，不夹带脱离配色体系的硬编码蓝色或平台默认色。
- **自定义调色工作台（OKLCH 生成、单槽微调与分享码）**：在六套内置色板之外，用户可在「设置 › 外观」自由创作、保存（最多 24 套）、跨设备同步并分享个人主题（[custom-themes.ts](packages/workbench-ui/src/state/custom-themes.ts)、[CustomThemeStudio.tsx](packages/workbench-ui/src/settings/CustomThemeStudio.tsx)）。每套自定义主题以紧凑的明暗双端种子（`base` 底色基调、`accent` 强调色、`contrast` 对比度 `0–100`）在 OKLCH 空间实时派生全套语义 Token，默认保障表面单调层级（`inset < sidebar < surface <= raised`）与 WCAG AA/AAA 可读性；并可通过可折叠 `<Disclosure>` 展开 7 项核心槽位（主画布、侧栏导航、浮层卡片、主文字、边框线、强调色、用户气泡）手动微调，附带实时对比度体检与一键自动修正、明暗一键互补派生、`ramulus-theme:v1:...` 分享码导入导出，以及 Web/Mobile/Desktop 首帧零闪烁回填与原生窗口/托盘同步。
- **同心波纹主题切换**：切换配色或浅深外观时，新主题从被点击的控件中心以同心波纹在 `--motion-theme: 680ms` 内沿 `--ease-theme` 曲线舒缓铺展（[theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)）。过渡快照期间（`[data-theme-transition="radial"]`）临时冻结重型 `backdrop-filter` 为实底表面，避免 GPU 模糊合成闪烁或掉帧；在 `prefers-reduced-motion` 下瞬时完成切换。

### 四层通透材质与景深架构

透明度按浅色与深色外观分别随设备保存（0–100%，**浅色与深色默认均为 0% 纯实底**，在低内存或 GPU 受限设备上默认零 `backdrop-filter` 与零原生毛玻璃开销，用户可随时按需调高开启通透材质）。移动端、Web/H5 和桌面端通过 `--glass-surface` 调节应用内浮层的毛玻璃效果；支持原生毛玻璃的窗口在滑块高于 `0%` 时同时通过 `--tl` 调节窗框透明度，既保留浅色的轻盈通透，也让深色保持沉稳内敛、不发灰泛白，避免侧栏比主阅读舞台更亮。在无系统级窗口透明的平台（Web/H5、Capacitor 移动端、Windows/Linux），离线 **氛围底布（Ambient Backdrop）** 体系（[ambient-backdrop.ts](packages/workbench-ui/src/state/ambient-backdrop.ts)，默认跟随当前色板的 `"palette"` 色板柔雾，并提供 `"aurora"`、`"dusk"`、`"botanical"`、`"linen"`、本地 IndexedDB `"custom"` 自定义壁纸与 `"none"` 纯色）在透明度大于 `0%` 时以零额外 GPU 回读的柔光底布承托第 1 层窗框、第 2 层主舞台与移动端卡片，配合专为应用内折射标定的毛玻璃曲线，以及移动端 Hub、对话详情、Pet 与设置页的真悬浮毛玻璃顶栏与底栏。四层材质分别如下（[base.css](packages/workbench-ui/src/styles/base.css)）：

| 层级 | 对应界面 | 核心 Token | 材质策略 |
| --- | --- | --- | --- |
| **第 1 层 · 窗口框架** | 应用外壳、目的地导航栏、侧边栏、标题栏 | `--glass-chrome`、`--glass-sheen`、`--glass-divider`、`--chrome-glass`、`--chrome-well`、`--chrome-selection`、`--chrome-pill`、`--chrome-card`、`--chrome-accent-pill`、`--chrome-dot-ring` | 标题栏、导航栏、左右侧边栏共享同一块连续画布（`--glass-rail-well: transparent`，仅以两端渐隐细线轻分隔）。在默认的 `0%` 透明度下呈干净零模糊实底；当用户主动调高（`> 0%`）时采用感知缓出曲线（`--tl-curve = 2*tl - tl²`）调节底色浓度（浅色 `100% - tlCurve * 54%`、深色 `36%`；如浅色 30% 时保留约 72% 主题柔雾底色、深色 10% 时保留约 93% 烟熏深底，拉满 100% 时仍保留 46% 浅色 / 64% 深色保底，避免背后高饱和窗口或视频透出怪色与闪烁）。其上的搜索槽、选中行、分段滑块、底部圆形按钮、状态点描边与侧栏卡片全部通过 `--chrome-*` 随 `--chrome-glass` 协同缩放通透度，消除半透窗框上的贴片割裂感与泛白发虚；在 0% 透明度或无原生毛玻璃的 Web/H5（`--tl: 0`）中自动退化为干净实底。在 [macOS 桌面端](apps/desktop/src/main/index.ts)，原生 `"under-window"` 毛玻璃（`visualEffectState: "followWindow"`）在默认 `0%` 或系统要求降低透明度时保持关闭，仅在用户调高透明度后自动启用并跟随窗口状态。 |
| **第 2 层 · 主阅读舞台** | 主工作区窗格、对话线程、文件编辑器、设置正文及 Pet/History/Plans/Spec/Library 主舞台 | `--stage-tl`、`--stage-tl-curve`、`--stage-opacity`、`--stage-fill`、`--stage-border`、`--stage-shadow`、`--stage-rim`、`--stage-scale`、`--glass-composer` | 大圆角浮起阅读纸面与极轻阴影。默认（`stageGlass: null`）以柔和比例（`35%` 并对齐 5% 档位：默认 `0%` 时保持 100% 实底，调至浅色 30% / 深色 10% 时约 92% / 97% 实度）跟随总透明度轻轻微透，让正文、代码与 diff 保持稳重对比度的同时与窗框自然呼吸；设置 › 外观同时提供浅/深色独立的「主区透明度」覆盖滑块（`0–100%`，原生毛玻璃下保底 56% 浅色 / 72% 深色，也可设 `0%` 回归纯实纸面）与实时微缩场景预览。主区透光时，对话滚边渐隐自动切换为 alpha `mask-image` 避免实色条带，输入框通过 `--glass-composer` 保持略实层级，终端锚定实底 `--surface`。在桌面与平板档位，`--stage-scale`（`75%–150%`，同时透出在头像快捷菜单与设置 › 外观）可独立缩放中间主区排版与控件大小，而保持外围侧栏与顶栏不动。 |
| **第 3 层 · 磨砂滑出抽屉** | 平板/紧凑模式导航抽屉、悬停 Peek 侧边栏、Browser/Computer 侧抽屉 | `--glass-sheet`、`--glass-sheen-sheet`、`--glass-blur-sheet`、`--glass-highlight`、`--overlay-stage-lift` | 针对内容叠内容的防重影磨砂玻璃（浅色 `100% - surfaceCurve * 14%`、深色 `12%`，最低保持 ≥ 86%–88% 不透明，并在主区透光时经 `--overlay-stage-lift` 柔和补实），避免侧栏树覆于半透明对话/代码之上时出现双层文字串扰，覆于零模糊半透明遮罩之上（`--glass-veil-blur: none`）；仅在抽屉或 Peek 实际展开时启用 `backdrop-filter`，手势拖拽暂停模糊时切回实底 `--raised`。 |
| **第 4 层 · 悬浮玻璃浮层** | 菜单、弹出浮层、轻提示、回底按钮、浏览器/电脑/图谱 HUD、弹窗与向导、设置详情与底部抽屉、移动端顶部胶囊与底部导航 | `--glass-pop`、`--glass-bnav`、`--glass-dialog`、`--glass-sheen-pop`、`--glass-blur`、`--glass-tip-blur`、`--glass-highlight`、`--glass-border`、`--overlay-stage-lift` | 按防重叠密度分层定阶并配 `--overlay-stage-lift` 轻量防重影补偿：密集表单/弹窗/向导与设置详情抽屉采用瓷釉微透（浅色 `-8%` / 深色 `-7%`，≥ 92%–93% 不透明），杜绝填表重影；菜单/触发补全浮层/HUD 稳健磨砂（浅色 `-15%` / 深色 `-12%`，≥ 85%–88% 不透明），将底层正文柔和糊散；移动端悬浮顶栏与底栏胶囊保持灵动通透（浅色 `-34%` / 深色 `-24%`，≥ 66%–76% 不透明），配合顶部高光边（`--glass-rim`）。模糊半径采用稳态分级核（桌面 `24px` / `24px` / `14px`，移动端 `18px` / `18px` / `12px`），拖动透明度滑块时 120fps 平滑调节而不重编译 GPU 模糊核；滚动列表行、隐藏元素、无模糊粘性底栏与平移缩放画布子节点绝不分配 `backdrop-filter` 或未模糊半透明叠层。 |

当总透明度与主区透明度均为 `0%`、系统开启 `prefers-reduced-transparency: reduce`（或 iOS 15–17.3 原生 `UIAccessibility.isReduceTransparencyEnabled` 桥接 `[data-native-reduced-transparency="true"]`）或处于同心波纹主题过渡（`[data-theme-transition="radial"]`）时，全部玻璃 token 与氛围底布无损退化为干净实底并将 `--glass-blur` / `--glass-blur-sheet` / `--glass-tip-blur` 置为 `none`（零 `backdrop-filter` 合成层）；在拖拽分割线或调整窗口尺寸期间（`:root.is-shell-resizing`），仅暂停浮层 `backdrop-filter` 模糊开销而保持第 1 层 `--chrome-glass` 与第 2 层 `--stage-fill` 稳定以避免闪烁；移动端弹出抽屉、弹窗或打开设置遮盖视口时自动暂停底层顶/底栏模糊以严控同屏 GPU 模糊层数；macOS 桌面端在窗口外围或主区任一透明度大于 `0%` 时开启原生底层毛玻璃，两者均为 `0%` 或降低透明度时通过 `setVibrancy(null)` 关闭并切换为匹配当前配色的实色画布。

### 排版、基础质感与动效规范

- **四角色字体体系与语义字阶**（[base.css](packages/workbench-ui/src/styles/base.css)、[typography.ts](packages/workbench-ui/src/state/typography.ts)）：
  - **四个正交字体角色**并全链路补齐跨平台中文回退（`PingFang SC`、`Hiragino Sans GB`、`Microsoft YaHei`、`Noto Sans CJK SC`）与终端 Nerd Font 图标回退：`--font-sans`（界面控件）、`--font-prose`（对话正文、Spec 与 Markdown 长文阅读）、`--font-mono`（行内代码、代码块、差异视图与代码编辑器）、`--font-terminal`（xterm.js 与 CLI 认证终端）。
  - **混合字体供给策略**：默认零额外开销的原生系统字体栈；按需懒加载 4 套离线开源可变字体（`Inter`、`Newsreader`、`JetBrains Mono`、`Fira Code`，经 `@fontsource-variable/*` 与 [font-loader.ts](packages/workbench-ui/src/state/font-loader.ts)）；支持读取本机已安装字体（`queryLocalFonts()`，桌面端仅对受信任主渲染帧放行，Web 端由用户按需触发）与带实时安装探测的安全自定义字体输入（[local-fonts.ts](packages/workbench-ui/src/state/local-fonts.ts)）。
  - **全端响应字阶与四级标准字重**：全站文本统一消费 `--text-micro`（`11px`）至 `--text-display`（`24px`）、`--text-body`（`var(--prose-size)`）、`--text-code`（`var(--mono-size)`）与 `--text-editor`（`var(--editor-font-size)`），并随五档 `--text-scale`（`compact 0.92` / `standard 1.0` / `comfortable 1.08` / `large 1.16` / `xlarge 1.25`）在桌面、平板与手机端一致缩放；字重严格收敛在 4 个标准档位（`--weight-regular` `400`、`--weight-medium` `500`、`--weight-semibold` `600`、`--weight-bold` `700`），避免中英混排出现发虚的伪加粗。
  - **从容的阅读节奏**：提供四档阅读列宽（`narrow 680px` / `standard 780px` / `wide 980px` / `full 100%`）、独立可调的正文与编辑器行高（`--prose-leading`、`--editor-line-height`）、相对 `--prose-size` 等比缩放的 Markdown 标题阶梯（`em`）、可切换的代码编程连字（`data-code-ligatures`）、设备本地抗锯齿模式（`data-font-smoothing`）、平衡换行标题（`text-wrap: balance`）、顺滑折行段落（`text-wrap: pretty`）、等宽对齐数字（`.num`）以及圆头圆角线性图标（`stroke-linecap: round; stroke-linejoin: round`）；对话流以右侧用户气泡、左侧纯粹 Agent 正文与收敛安静的活动记录清晰分层。
  - **独立字体排版工作台与新手引导**：提供独立的「设置 › 字体与排版」一级页面（[TypographyPage.tsx](packages/workbench-ui/src/settings/TypographyPage.tsx) 及第 3 层 `.set-sheet` 选字抽屉 [FontPickerSheet.tsx](packages/workbench-ui/src/settings/FontPickerSheet.tsx)），内置三场景实时预览工作台（对话与文档 / 编辑器与差异 / 终端与界面）、5 套一键排版风格（默认均衡、现代几何、舒展长文、紧凑工程、大字舒适）、清晰的跨端同步与本设备边界，并在新手引导中设立专属的「字体与阅读」步骤（[Onboarding.tsx](packages/workbench-ui/src/onboarding/Onboarding.tsx)）。
- **统一的基础细节收敛**：
  - **全局细胶囊滚动条**：全应用滚动区域统一使用 `8px` 细胶囊滑块（`--scrollbar-thumb`、`--scrollbar-thumb-hover`），彻底消除生硬的默认系统滚动条。
  - **语义焦点光环**：输入框、组合输入栏、数字步进器与可选卡片统一采用柔和的缓冲光环（`--focus-glow`、`--focus-glow-err`），键盘导航清晰可见且不刺眼。
  - **细描边折叠与下拉控件（严禁实心黑三角）**：所有折叠展开区统一使用共享 `<Disclosure>` 原语（[Disclosure.tsx](packages/workbench-ui/src/ui/Disclosure.tsx) / `.rm-disc`，提供 `pill`、`section`、`card` 三档形态）或可旋转细描边 `<Icon name="chev" />`，绝不使用浏览器默认 `<details>`/`<summary>` 黑三角或实心 Unicode 三角符号（`▸`、`▾`、`▶`、`▼`）。[base.css](packages/workbench-ui/src/styles/base.css) 全局清除 `:where(summary)` 原生标记，[rich.css](packages/workbench-ui/src/styles/rich.css) 为 Markdown `<details>` 提供主题自适应细描边箭头，确需使用的 `<select>` 必须采用带 `appearance: none` 与双线细描边箭头的 `select.input` 或 `.voice-select`。
  - **视口安全区约束与触控质感**：所有锚定浮层、右键菜单与导航栏提示均在真实安全区与软键盘避让区内自动翻转与裁边。全部 `:hover` 规则严格限定在 `@media (hover: hover) and (pointer: fine)` 中以杜绝触控悬停残留，配合四级 `:active` 按压缩放体系（`--press-scale-icon` / `pill` / `card` / `row`）、`≥ 44 × 44px` 粗指针触控热区、纯 GPU `translateY` 驱动的 `BottomSheet` 与匹配平台曲线的软键盘动效变量（`--kb-duration`、`--kb-ease`，见 [touch.css](packages/workbench-ui/src/styles/touch.css)）。
- **统一校准的动效 Token**：

| Token | 时长 / 曲线 | 用途 |
| --- | --- | --- |
| `--motion-feedback` | `120ms` | 悬停底色、按压缩放、开关滑动、焦点光环 |
| `--motion-surface` | `180ms` | 弹窗浮起、向导步骤切换、抽屉与面板落位 |
| `--motion-overlay` | `220ms` | 模态遮罩、滑出详情抽屉 |
| `--motion-theme` | `680ms` | 配色与深浅外观的同心波纹 View Transition |
| `--motion-activity` | `1100ms` | 运行态柔和呼吸节拍 |
| `--ease-standard` / `--ease-theme` / `--ease-expo` / `--ease-spring` | 三次贝塞尔曲线 | 标准落位、舒缓波纹切换、柔缓减速、轻快微弹 |

- **源于真实状态的趣味与温度**：默认 Pet（`Ramulus`）把 Host 与 Agent 的实时状态化作鲜活而克制的陪伴表达，配合温和友好的空状态引导；所有非必要动效在 `prefers-reduced-motion` 下优雅降级。
- **守住风格边界，避免漂移**：
  - 不把大圆角与胶囊控件拍扁或拉尖成冷硬的小圆角企业风方框、僵硬表格与尖锐网格。
  - 不退化成干瘪寡淡、毫无温度的灰白后台，也不引入浮夸的营销页套路、刺眼渐变、霓虹发光、突兀装饰字体、无意义徽章堆砌或干扰阅读的持续晃动动画。
  - 严禁裸露浏览器默认的 `<details>`/`<summary>` 实心黑三角、Unicode 实心三角字符（`▸`/`▾`/`▶`/`▼`）或未去原生的系统 `<select>` 黑三角箭头；折叠区统一走 `<Disclosure>`（`ui/Disclosure.tsx`）或旋转细描边 `<Icon name="chev" />`，下拉选择统一走 `select.input` / `.voice-select`（由 [Disclosure.test.tsx](packages/workbench-ui/src/ui/Disclosure.test.tsx) 自动回归门禁守护）。
  - 不脱离共享 Workbench token 为单个页面随意发明临时圆角、颜色或动效时长。

## 交互载体与引导流规范

每条产品流程都必须匹配与其认知复杂度相称的交互载体：**绝不把需要分步决策、选范围或配对引导的流程塞进丑陋堆叠的裸表单里，也绝不把高频单字段重命名过度包装成繁琐的多步向导。**

### 交互载体选型矩阵

| 交互载体 | 共享原语 / 样式 | 适用场景 | 对应生产流程 |
| --- | --- | --- | --- |
| **分步引导向导（Guided Wizard）** | `.dlg.wiz` + [Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)（`WizardRail`、`WizardHead`、`WizardStep`、`WizardOptionCard`、`WizardToggleList`、`WizardFacts`、`WizardDone`、`WizardFooter`） | 需要分步做多个关联决策、新手启用、目录注册、设备配对/授权邀请、定时自动化编排等高认知流程，通过拆步降低出错与心理负担。 | Pet 创建向导（`PetCreateWizard.tsx`）、打开文件夹 / 添加工作区（`CreationDialogs.tsx`）、配对远程 Host（`HostConnections.tsx`）、创建设备配对邀请（`HostConnections.tsx`）、新建 / 编辑定时自动化（`plans-editor.tsx`）。 |
| **聚焦创建 / 可视化选择弹窗** | `.dlg.wiz` + `WizardOptionGroup` / `WizardDone` | 在 2–6 个具体领域对象或工作模式间选择、带格式引导的文件导入，或创建后紧接下一步核心动作的容器对象。 | 新建项目（创建完成后直接引导「添加工作区」，`CreationDialogs.tsx`）、把工作区移到其他项目（项目卡片单选，`CreationDialogs.tsx`）、Library MCP 传输方式与 Hook 触发时机卡片选择（`library.tsx`、`library-hooks.tsx`）、浏览器书签/Cookie 引导式导入（`BrowserDialogs.tsx`）。 |
| **侧滑详情抽屉（Slide-Over Sheet）** | `.set-sheet` | 在不丢失列表滚动位置、不打断浏览上下文的前提下，深入查看与配置复杂实体的各项属性。 | 设置 › Agents 执行器详情、Host 设备详情。 |
| **轻量单字段表单弹窗** | [form-dialog.tsx](packages/workbench-ui/src/ui/form-dialog.tsx)（`formDialog`） | 严格限定于 **1–2 个字段的原子编辑**，追求键盘直达与回车即保存的极致效率。 | 重命名项目 / 工作区 / Agent / 终端 / 文件（`actions.tsx`、`Right.tsx`、`FileView.tsx`）、新建文件/文件夹、复制文件、新建浏览器配置（`BrowserDialogs.tsx`）。 |
| **紧凑确认提醒（Confirm Alert）** | `.dlg.confirm`（`overlays.confirm`） | 破坏性、不可逆或涉及高权限升级的简短确认（`440px` 紧凑比例）。 | 删除空项目、吊销/移除 Host、完全权限模式确认、Hook 脚本执行审批、放弃未确认回执。 |

### 引导向导的结构与设计准则

1. **克制的弹窗眉题，清晰聚焦的步骤主问句**：`.dlg.wiz` 将弹窗顶部标题压轻为 `13px` 次要字阶，把视觉焦点让给每一步自身的 `WizardHead`（`19px` 半粗体明确问题 + 一行简洁说明）。
2. **可回跳的进度导轨**：`WizardRail` 用 `--brand-accent` 进度条清晰呈现当前位置与已完成步骤，允许用户一键回跳已填写步骤而保留既有输入。
3. **可视化选择优先于裸下拉框与复选框墙**：
   - 面对具体对象或互斥模式（Host、项目、工作区、MCP 传输方式、Hook 触发时机、漏跑策略等），优先使用带同心图标块、说明文字与实时元信息的 `WizardOptionCard`（单选支持方向键切换，多选带清晰勾选标识）。
   - 面对权限列表、中继开关或创建即启用选项，统一使用 `WizardToggleList` + `WizardToggleRow` 分组胶囊开关行，消除裸 `<input type="checkbox">` 堆叠。
   - 关联的次级运行参数（如执行器/模型/思考力度/权限模式，或 MCP 传输详细参数）收敛进 `WizardSection` 轻底卡片内，避免松散铺陈。
4. **诚实的 Host 权威与恢复态**：引导流完整保留 Host 事务与幂等回执语义。当注册或配对结果未知时，弹窗自动切换为清晰的待恢复视图（`WizardFacts` 展示原始请求标识 + 主操作核对原结果 + 需二次确认的放弃入口），绝不静默重发或掩盖未知结果。
5. **顺畅承接下一步的完成态**：创建空项目或注册新工作区成功后，在弹窗内平滑转入 `WizardDone`，直接给出下一步主操作（「添加工作区」或「新建 Agent」），不让用户落进关闭弹窗后的死胡同。

### 明确禁止的交互错位

- 禁止把多步设置、多 Host 工作区注册、远程配对、权限授权范围选择或定时自动化编排塞进通用 `formDialog`。
- 禁止用简陋的原生 `<select>` 下拉框承载 2–6 个语义明确的领域对象或核心工作模式选择（应使用 `WizardOptionCard` 或分段控件 `.seg` 让选项一目了然）。
- 禁止用未分组的原生复选框墙堆砌权限或范围选项（应使用 `WizardToggleList` 开关组或可勾选选项卡片）。
- 反之，禁止把高频单字段重命名或新建文件名输入包装成多步向导，拖慢日常操作节奏。

## 外壳与目的地

共享 React Workbench（[packages/workbench-ui](packages/workbench-ui)）定义了一套统一外壳：可选的固定 `54px` 宽目的地导航栏（单项 `46px`，可在新手引导、设置、账户菜单与 `⌘K` 中随时开关整条导航栏——隐藏后自动切换为顶部品牌切换菜单与右上角账户按钮——并按需定制其中显示的 Pet、各目的地入口与底部引导按钮）、目的地侧边栏、带标签页的分栏，以及右侧边栏。禁止为了较长文案或新语种加宽导航栏：内置语言应精简导航栏短文案（全称过长时通过 `DestDef.railLabel` 提供短文案，悬停提示、面包屑、命令面板与快捷键仍保留完整名称），未来其他语言或自定义 Pet 名称若仍超出固定宽度，一律由单行省略号截断并通过悬停提示展示全称。

| 目的地 | 模块 |
| --- | --- |
| 伙伴（Pet） | [destinations/pet.tsx](packages/workbench-ui/src/destinations/pet.tsx) |
| 工作台（Workbench） | [workbench/index.tsx](packages/workbench-ui/src/workbench/index.tsx) |
| 历史（History） | [destinations/history.tsx](packages/workbench-ui/src/destinations/history.tsx) |
| 计划（Plans） | [destinations/plans.tsx](packages/workbench-ui/src/destinations/plans.tsx) |
| Spec | [destinations/spec.tsx](packages/workbench-ui/src/destinations/spec.tsx) |
| 能力库（Library） | [destinations/library.tsx](packages/workbench-ui/src/destinations/library.tsx) |
| 电脑（Computer） | [destinations/computer/index.tsx](packages/workbench-ui/src/destinations/computer/index.tsx) |

默认 Pet 名为 Ramulus，与产品同名。设置页位于 [settings/](packages/workbench-ui/src/settings)，外壳与导航框架位于 [shell/](packages/workbench-ui/src/shell)，共享控件与向导原语位于 [ui/](packages/workbench-ui/src/ui)。

## 客户端

Desktop、Mobile 和 Web/H5 挂载同一个共享 React Workbench。[客户端](docs/zh-CN/architecture/clients.md)

## 视觉素材

- Workbench token、四层通透体系与配色方案：[packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css)、[packages/workbench-ui/src/styles/palettes.css](packages/workbench-ui/src/styles/palettes.css)
- 共享引导向导原语：[packages/workbench-ui/src/ui/Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)
- 主题同心波纹切换控制器：[packages/workbench-ui/src/theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)
- 品牌素材：[design/assets/brand](design/assets/brand)
- Agent 与 provider 标志：[design/assets/agents](design/assets/agents)、[design/assets/providers](design/assets/providers)
- 文件类型图标：[design/assets/file-icons](design/assets/file-icons)
