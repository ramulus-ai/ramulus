[English](README.md)

# Ramulus Host

在自己的机器上运行 Host、浏览器工作台、命令行、终端和搜索工具。项目和 Agent 账号都留在服务器上。请用同一用户安装 Git 和所需的 Agent 命令行。

## 引导安装与配对

在支持安装向导的版本上，请用普通用户登录 glibc Linux x64 或 ARM64 服务器，在私密终端运行。需要 Bash、curl、tar 和 GNU 常用工具。执行前可先查看[安装脚本](https://ramulus.dev/install.sh)。

```sh
curl -fsSL https://ramulus.dev/install.sh | bash
```

安装器按架构选择便携包，核对大小和 SHA-256，安装到 `~/.local/opt/ramulus-host`。已有安装会保留。没有交互式终端时，安装后就会停止。运行 `~/.local/opt/ramulus-host/ramulus-host onboard` 可继续配置。

1. 选择「完整工作站」获得独立的虚拟桌面、浏览器检测、FFmpeg 和中文字体支持，或选择「开发服务器」使用项目、终端和 Agent，跳过桌面依赖。默认选择完整工作站。当前可用内存不足 1 GiB 时，向导会推荐开发服务器，仍可手动选择完整工作站。Debian 和 Ubuntu 会通过 apt 提示安装缺失的系统包。精简系统还可能要求选择时区。若安装中断，请按包管理器提示完成恢复，再运行 `onboard`。如果 fontconfig 未检测到简体中文字体，工作站方案会请求安装 Noto CJK 字体。Debian 的工作站方案包含 Chromium。Ubuntu 有可用的 snapd 时，会单独询问是否安装 Chromium。其他发行版请使用各自的包管理器。请用同一用户安装并登录所需的 Agent 命令行。
2. 使用默认安装位置、端口和数据目录，且 systemd 用户管理器已运行、没有同名服务时，向导会询问是否启用登录自启。前台运行时请保留终端。已有运行中的 Host 通过校验后会直接进入配对。
3. 为每台可信设备单独选择权限。「本人设备」可访问 Host 文件和全部工作区、控制 Computer、管理配置和调度 Agent。「开发设备」可读取和操作当前及未来的全部工作区并调度 Agent。两者都能以当前 Linux 用户的身份执行命令。如需更小的授权范围，请使用工作台中的设备邀请设置。设备选择时直接回车可跳过。
4. 前两项会沿用已配置的加密中继，未配置时启用官方中继。无需开放公网端口。在桌面端或手机端的「配对电脑」中粘贴邀请，终端空间足够时也可扫码。HTTPS 邀请可直接用浏览器打开。没有网页入口的自建中继可能只提供应用链接。若终端字体使二维码显示不全，可直接粘贴链接，或缩小终端字号后再生成新邀请。确认前请核对指纹和权限。若只想通过 SSH 隧道连接本地浏览器，选「3」并按终端提示操作即可。

如需在自己的设备上通过账号连接，请选「4 我的 Ramulus 账号」。已运行的便携版可在安装目录运行 `./ramulus-host connect`，Nightly 使用 `./ramulus-host-nightly connect`。使用自定义端口时，在 `connect` 前加上 `--port <端口>`。未登录时，请保持终端开启，在另一台设备上打开链接，或进入「设置 → Ramulus 账号 → 用登录码授权另一台电脑」输入登录码。只批准你本人发起且两边登录码一致的请求。已登录的主机会跳过此步骤。向导单独询问是否启用官方加密中继，并检查主机列表。需要跨网络访问时选择 `y`。按回车保留当前网络设置。在自己的手机或平板上登录同一账号，等主机出现可用的连接方式后再点「一键连接」。账号连接拥有完整访问权限。

私密邀请十分钟内有效，只能使用一次。要添加另一台设备，可在向导中继续生成邀请，或在另一终端运行 `~/.local/opt/ramulus-host/ramulus-host connect`。若中继无法连接，可用 `./ramulus-host cli host relay` 检查，或选择 SSH。在「设备配对」中可以逐台查看和撤销授权。请勿在日志、录屏或共享终端中暴露邀请链接和二维码。

## Linux 免装 Node 和 npm

使用 glibc Linux 的便携包 `.tar.gz`。aarch64 选 `arm64`，x86_64 选 `x64`。从同一次发行中下载对应的校验文件。在空目录中将 `ARCHIVE` 换成下载的文件名。

```sh
sha256sum -c ARCHIVE.sha256 && tar -xzf ARCHIVE
cd ramulus-host
./ramulus-host
```

请保留此终端。无需管理员权限、系统 Node、桌面应用或系统服务。

## 已安装 Node 的服务器

也可以使用[通用启动器](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/README.zh-CN.md)。在支持的平台上安装 Node 24.x（最低 24.22.2）和 tar 后，运行 `npx --yes --ignore-scripts ramulus-ai --port 14317 serve`。首次使用会按需下载并校验运行环境。配对时在另一个终端执行 `npx --yes --ignore-scripts ramulus-ai --port 14317 host pair`。Linux 需使用 glibc，支持 ARM64 和 x64。以下命令以便携包为例。

## Nightly 实验功能

独立 Nightly Host 在 macOS ARM64 和 x64、Windows x64 及 glibc Linux x64 和 ARM64 上提供实验性 TypeScript 插件。首次运行时检查通过后自动开启创作。若检查失败，仍可使用内置功能。正式版和 Beta 不提供此功能。

进入解压目录，使用 Node 24.x（最低 24.22.2）运行 `node start.mjs`。在另一终端运行 `node start.mjs pair`，通过配对后的浏览器打开「插件」。默认端口为 `24317`。Linux 便携包将这些命令中的 `node start.mjs` 换成 `./ramulus-host-nightly`。

| 目的 | 命令 |
| --- | --- |
| 检查编译器、执行环境和默认连接器 | `node start.mjs doctor --plugin-scripts` |
| 查看随包 Bun 的状态 | `node start.mjs plugin-bun` |
| 仅启用 GitHub 和模型提供方连接器 | `node start.mjs serve --plugin-scripts --plugin-connectors=github,providers` |
| 临时只启用内置功能 | `node start.mjs serve --no-plugin-scripts` |

Host 默认请求 `github`、`providers` 和 `bun`。显式指定的列表会替换默认列表。每个系统工具版本都须由本机操作者在执行工作区确认信任。受信工具拥有运行 Host 的系统账号权限。个人 GitHub 同步默认关闭，需自行开启。随包提供社区索引，选中社区源码并导入时需要联网。

插件专用的 Node 和 Bun 均已随包提供。Host 不会下载替代程序，也不会改用缓存或系统中的 Bun。仅 Bun 检查失败时，普通脚本仍可运行。如果运行时文件缺失或损坏，请重装对应的 Nightly 包，并在原配置目录重启以保留草稿。Bun 的导入和下载选项仅用于自管构建。

## Apple 芯片上的本地插件构建

本地构建命令 `pnpm plugins:host` 不会将外层 Host 的提交号写入两份清单。请单独记录工作树版本和本地修改。Nightly 打包仍须提供发行提交号。

[私有构建](https://github.com/ramulus-ai/ramulus/blob/main/docs/zh-CN/engineering/plugin-distribution.md#本地独立-host)在首次使用时检查启动 Host 的 Node 和隔离环境。请使用带签名的 Node 24.22.2、独立的配置目录和相同端口。需要提前诊断时可运行 `node start.mjs --port 15321 doctor --plugin-scripts`。进入安装目录启动 Host。

```sh
node start.mjs --port 15321 serve
```

检查失败时仍可使用内置插件。若本次只想使用内置插件，可用 `node start.mjs --port 15321 serve --no-plugin-scripts` 重启。在同一配置目录正常重启后即可继续编辑原草稿。原有的 `serve --plugin-scripts` 命令仍然可用。

要使用受信系统工具，先停止 Host。用 `node start.mjs --port 15321 plugin-bun` 查看固定版本信息，再用 `plugin-bun --import=/绝对路径` 导入匹配的 Bun 程序或官方压缩包，也可主动执行 `plugin-bun --download`。在 `--plugin-scripts` 后加上 `--plugin-connectors=bun` 检查并启动。获得信任的工具可以使用当前系统账号的全部权限，并与同组工具共用 Bun 进程。

在另一个终端进入同一包目录，使用相同的 Node、数据目录和端口。本机操作者可离线查看随附插件。核对文件和权限后，可执行复核结果中的导入命令。导入会用示例数据预览私人草稿，安装需另行批准。

```sh
node start.mjs --port 15321 cli --host local plugin community list --bundled
node start.mjs --port 15321 cli --host local plugin community review change-note --bundled
node start.mjs --port 15321 cli --host local plugin sync status
```

如果 Host 只有索引，列出时把 `--bundled` 换成 `--refresh`，复核时去掉 `--bundled`。个人备份可选，查看状态只读本机。需要私库时，在这台 Host 登录 GitHub CLI，保留相同的命令前缀执行 `plugin sync repos`。若无法确认写入结果，请在原端口查询原回执后再决定是否重试。

执行 `node start.mjs --port 15321 cli --host local plugin community updates --refresh` 检查关联草稿。按提示对比一份草稿，确认后保存并预览。安装需另行决定。

临时试用时，请在干净的环境里启动私有包，为每条命令设置同一个**全新且仅自己可读的 HOME** 和 `RAMULUS_PLUGIN_TRIAL=1`。启动器使用配置目录内的文件密钥，原生同步指向该目录，关闭官方中继、PTY 和 Agent 常驻进程、Computer 自动启动及终端环境缓存。妥善保护该目录，避免和钥匙串配置混用。这个开关不会阻断联网。常规包会忽略该开关。

## 内置工具

便携版 Beta 3 自带 Node、`uv`、`uvx` 和 `rg`。从便携版 Beta 4 开始，还包含 npm 和 npx。当前的独立版和便携版还内含 jq。新版工作台终端以交互式非登录 Shell 启动，继承 Host 的工具路径。个人交互式 Shell 配置仍可修改该路径。也可以在 SSH 中进入解压目录，运行以下命令检查工具。

```sh
./bin/npm --version
./bin/npx --version
./bin/uvx --version
./bin/rg --version
./bin/jq --version
```

这些命令不会修改系统 PATH。获取新的 npm 包或 Python 包可能需要联网。请将 Git 和需要的 Agent 命令行装在解压目录之外，方便升级时保留。

## Linux 上的 Computer

Linux x64 和 ARM64 包均内置 `bin/ramulus-computer`。启动器会将驱动的绝对路径传给 Host，无需将其加入 `PATH`。以下模式共用 Host 数据目录、SSH 隧道和下文的配对步骤。

- **纯服务器** — 直接运行 `./ramulus-host` 即可使用项目、Agent 和工作台终端。Browser 可无头运行已安装的 Chromium 系浏览器。若安装位置特殊，可将 `RAMULUS_BROWSER_BIN` 设为可执行文件的绝对路径。
- **已有桌面** — 从本地 X11 会话的终端启动 Host，Computer 会自动启动。仅有 `localhost:10.0` 等 SSH 转发的显示地址时不会自动启动。使用用户服务时，请让服务继承图形会话的 `DISPLAY`、`XAUTHORITY`、`XDG_RUNTIME_DIR` 和 `DBUS_SESSION_BUS_ADDRESS`，登录后重启服务。
- **本地 VNC** — 如果没有 `DISPLAY` 和 `WAYLAND_DISPLAY`，`serve` 可以使用本地会话提供的数字型 `VNC_DISPLAY`。X11 套接字必须属于当前用户，且 `xdpyinfo` 验证通过。SSH 会话、显式禁用自动启动或使用 `--virtual-desktop` 时会跳过此检测。
- **Wayland** — XWayland 可能只显示 X11 应用。要试用原生捕获与输入，在具有 `WAYLAND_DISPLAY` 和会话总线的图形会话中运行 `RAMULUS_COMPUTER_ENABLE_WAYLAND=1 ./ramulus-host`。若合成器提供 XWayland，请保留 `DISPLAY`。Sway 等 wlroots 合成器可用 `./ramulus-host setup --wlroots` 检查键盘输入所需的 `wtype` 和备用捕获工具 `grim`，跳过虚拟桌面工具。Debian 或 Ubuntu 可追加 `--install` 请求安装。捕获、控制和授权提示取决于合成器。

### 无头服务器上的虚拟桌面

启动 Host 前，运行 `setup` 可检查驱动、虚拟桌面工具和 Git。检查会单独报告可用的本地 X11 桌面。缺少虚拟桌面工具时，`serve` 仍可使用已有桌面。脚本可用 `--json`。退出码 0 表示所需检查通过，1 表示检查失败。

`localDesktop` 表示驱动有响应且 `xdpyinfo` 能连接本地 X11 桌面。`x11OverlayMissing` 列出光标浮层和实时标注缺少的扩展（RandR 和 SHAPE 1.1），无法判断或不适用时为 `null`。桌面捕获和输入不依赖这些扩展。

追加 `--browser` 会使用临时无头浏览器配置加载本地测试页，完成后移除临时配置，保留 Host 原有数据。`browser` 表示是否找到可执行文件。`browserStatus` 区分 `missing`（未找到）、`found`（未测试）、`ready`（已就绪）和 `cannot-start`（启动失败）。启动失败时，请检查浏览器依赖和沙箱支持后重试。

带有 Computer 工具的 Linux 构建会通过 `browserEngine` 标明 `chromium` 或 `firefox`。找不到 Chromium，或自动模式下 Chromium 在打开网页前启动失败时，`serve` 会依次查找 `/usr/bin/firefox-esr` 和 `/usr/bin/firefox`。可将 `RAMULUS_FIREFOX_BIN` 设为绝对路径以优先使用指定的 Firefox 启动器，或设为 `0` 关闭此功能。显式指定的 Chromium 路径 `RAMULUS_BROWSER_BIN` 优先级最高。更改后请重启独立 Host。

Firefox 需要支持 WebDriver BiDi。辅助进程先在临时配置中验证导航、DOM 检查和 JPEG 截图，通过后才发布仅限本机访问的私有桥接服务。已有的 Desktop 桥接会保留原有端点。启动后可运行 `./ramulus-host cli browser status` 检查状态。Firefox 使用 `desktop_bridge`，默认跟随系统配色。选择浅色或深色时，会在自动化配置内使用不含脚本的临时主题。同一配置中的所有标签须使用相同配色。如需同时比较不同配色，请分别指定不同的 `--profile`。`headless_cdp` 仍由 Chromium 提供。每个 Ramulus 浏览器配置在 `host/browser-profiles/<id>/firefox` 下单独保存 Firefox 数据。辅助进程保留个人浏览器窗口和配置，最后一个标签页关闭后退出对应的浏览器进程。

Debian 或 Ubuntu 可追加 `--install`，更新 apt 索引，安装列出的软件包并重新检查。启动器仅在需要时通过 sudo 运行包管理器，请核对系统提示。Debian 可加 `--browser` 一并安装 Chromium。Ubuntu 请单独安装 Chrome 或 Chromium。其他发行版可按缺失工具列表用系统包管理器安装。请使用普通用户运行 Host。

```sh
./ramulus-host setup
./ramulus-host setup --install
./ramulus-host serve --virtual-desktop
```

切换模式前请停止正在运行的 Host。在配对后的工作台打开 **Computer**，选择 **1440 × 900 显示器** 来操作终端。xterm 等应用可能忽略发往单个窗口的后台按键。可从该终端或工作台终端启动其他图形应用。使用便携版的用户服务时，可在启用前将 `--virtual-desktop` 追加到服务文件的 `ExecStart` 命令末尾。

启动器通过私有 X 授权启动禁用 TCP 的 Xvfb，同时启动独立会话总线、Openbox 和终端。桌面应用拥有当前 Linux 账户对文件和程序的访问权限。每次启动都会创建全新桌面，停止或重启 Host 前请保存工作。去掉该参数即可恢复普通服务器模式。

安装 Chromium 后，运行 `./ramulus-host cli browser status` 可刷新浏览器检测，无需重启。远程 Browser 视频可选用支持 `libvpx` 的系统 `ffmpeg`，在兼容连接上启用 WebRTC。

如果远程画面更新较慢，请查看工作台的连接菜单。免费 Relay 下，Computer 最多每两秒更新一帧画面，并且静音。Browser 在受限的 Relay 连接上定时刷新预览。安装 FFmpeg 不会改变这些限制。需要更流畅的交互时，可优先使用可达的直连路径。

可用 `./ramulus-host cli computer status` 和 `./ramulus-host cli computer targets` 查看状态与目标。启动失败时运行 `./bin/ramulus-computer --version` 检查动态库。设置 `RAMULUS_COMPUTER_AUTOSTART=0` 可关闭自动启动，设置 `RAMULUS_COMPUTER_BIN` 可指定替代驱动的绝对路径。驱动源码和重建说明见 `legal/Ramulus-computer-source.tar.gz` 和 `legal/linux-driver-rebuild.txt`。

## 从自己的电脑连接

1. 在**自己的电脑**上运行以下命令，将 `user@server` 替换成 SSH 别名或地址。保持隧道开启。新目录默认只监听本机回环地址，云防火墙无需放行 14317 端口。

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
   ```

2. 在**服务器**的另一个终端进入相同目录，运行 `./ramulus-host pair`。在自己电脑的浏览器里打开一次性私密链接。请勿将链接写入聊天、日志或共享终端。
3. 重连时恢复同一隧道，在原浏览器打开 <http://127.0.0.1:14317>。仅在会话过期、授权被撤销或浏览器丢失数据时重新配对。要让其他设备访问部分项目，请按需创建限定工作区和权限的邀请，保留自己的私密链接。

## 持续运行

如果云服务器上已有运行中的 systemd 用户管理器，可将解压目录放在 `~/.local/opt/ramulus-host`。先按 Ctrl+C 停止前台 Host。如需在用户登录时启动，请先检查包内服务文件，再从该目录执行以下命令。

```sh
mkdir -p ~/.config/systemd/user
cp -i ramulus-host.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ramulus-host.service
systemctl --user status ramulus-host.service
```

运行 `systemctl --user disable --now ramulus-host.service` 可关闭服务和自启。最后一次退出登录后能否继续运行取决于服务器的用户管理器和 linger 策略。UserLAnd 或没有 systemd 的系统可以使用已有的 tmux 等持久终端。Android 可能回收 Linux 会话。重新执行原启动命令后再连接即可。同一数据目录只用一个进程管理器。

## 排查与升级

受监督进程管理的安装可在服务使用的配置目录和端口下运行 `ramulus-host patches status`、`ramulus-host patches on` 或 `ramulus-host patches off`。Nightly 使用 `ramulus-host-nightly`。仅签名策略为独立服务指定的版本可在空闲时切换。前台会话仍需手动升级。

- 在服务器运行 `./ramulus-host status` 或 `./ramulus-host doctor`。项目命令见 `./ramulus-host cli --help`。
- 如端口占用，请在每条命令前添加 `--port 15321`，并同步修改隧道两端的端口。默认情况下每个端口使用独立的持久化目录 `~/.ramulus-host-preview/<port>`，与桌面版数据分开。可选范围为 1024–65535，桌面版的 4317 和 Nightly 桌面版的 24784 除外。
- 如需固定路径，请始终把 `RAMULUS_HOME` 设置为私有绝对目录，不得与桌面正式版、Nightly、插件试用版（`~/.ramulus-plugins` 或其自定义目录）以及 `~/Ramulus` 工作区重叠。已配置过的 Host 会沿用局域网和中继设置。
- 停止 Host，备份数据目录和工作区，将校验过的新包解压到空目录。沿用原数据目录和端口。确认升级成功前请保留旧程序和对应备份。删除程序会保留用户数据。

依赖与运行工具的许可说明见 [许可目录](legal/)。

## Nightly 包版本

Desktop Nightly 会将匹配的 Host、CLI 与 Web 编入相同的 `MAJOR.MINOR.PATCH-nightly.N` 版本和源代码提交。Nightly Host 压缩包不会作为 npm 发行版发布；npm 发行版仍遵循稳定版和测试版的版本规则。

独立 Nightly Host 使用命令 `ramulus-host-nightly`，默认监听 `127.0.0.1:24317`，数据保存在 `~/.ramulus-host-nightly/<port>`。即使显式指定相同端口，两个渠道仍使用独立目录。Linux 便携版解压至 `ramulus-host-nightly/`。按上文操作时，请替换命令、隧道端口及目录，并使用独立的 `ramulus-host-nightly.service`。
