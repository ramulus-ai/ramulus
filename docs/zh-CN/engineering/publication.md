[English](../../en/engineering/publication.md) · [文档](../index.md) · [发版指南](releases.md)

# 公开发布检查

按渠道记录版本标签、发布目标、复核人、依据和待定事项。合同、凭据和个人信息请保存在公开仓库之外。

## 公开源码

- 确认每项贡献、引入的素材、截图和示例均可公开，核对雇佣和外包协议。检查拟公开分支和标签的历史、大文件、被忽略的构建输入和发布附件中是否有保密信息。
- CI 在 Linux x64 上通过 `bash scripts/scan-release-history.sh` 扫描 HEAD 可达的完整历史。其他分支和标签在公开前单独检查。首次提交无法包含自身哈希。扫描脚本只对首次提交解析 `.gitleaksignore` 中已复核的 `# root-blob` 条目，并要求对应文件与记录的 Git 对象完全匹配。后续误报应记录提交、路径、规则和行号组成的精确指纹。发现凭据泄露时立即撤销，并与维护者协调后续处置。
- 保留 [Apache-2.0](../../../LICENSE)、[驱动 MIT 许可](../../../native/computer/LICENSE.md)、[第三方声明](../../../THIRD_PARTY_NOTICES.md)和[品牌政策](../../../TRADEMARKS.md)。在各目标市场按实际提供的软件和服务检索 Ramulus 名称和标识。
- 补充署名时保留 Agent 原图。分别核对集成选择器、官网、截图和商店页面中素材的来源与适用品牌条款。准确说明兼容关系，避免暗示官方背书。可参考 [OpenAI 使用规范](https://openai.com/brand/)。
- [Anthropic 产品集成条款](https://code.claude.com/docs/en/legal-and-compliance)允许用纯文字准确说明产品可运行 Claude Code，其他名称或标志用途需要书面许可。[清单](../../../scripts/integration-icons.tsv)显示两份 Claude SVG 均与 Lobe Icons 对应，但这种比对无法证明已获 Anthropic 授权。按照[商标指引](https://www.anthropic.com/legal/trademark-guidelines)，应提前取得对具体材料的批准，核对是否使用 Anthropic 提供的未改动原图，以及尺寸、间距和背景是否符合要求。私下留存授权凭据、适用位置、日期和限制条件。许可未覆盖的位置暂缓使用，单独复核。

## 独立发行

内部使用、测试和贡献代码的分支可以保留原品牌。使用自己品牌销售产品或对外提供托管服务无需另购代码许可。详见[品牌政策](../../../TRADEMARKS.md)。

- 对外发行时，检查 `apps/desktop/electron-builder.yml` 的产品名、图标、签名身份和更新源。逐一核对 `design/assets/brand/`、`packages/workbench-ui/src/assets/brand/`、Web 与 Mobile 的 `public/` 目录、iOS AppIcon 和 Android 启动器资源。
- 使用自己的应用标识、应用组、权限、链接、推送配置和签名密钥。确认安装后的产品、更新程序、浏览器清单、商店页面和托管域名都能识别为自己的发行版。保留兼容和署名所需的引用。
- 附上适用的许可和声明。在修改过的 Apache 许可文件中显著标明改动，并保留相关署名和适用的 NOTICE 内容。保留第三方组件的上游许可。随包分发或托管外部 Agent 前分别核对服务商条款。

## 安装包和应用商店

- 运行 `pnpm check:licenses` 和 `pnpm computer:check-licenses`，按[发版指南](releases.md)检查随包声明及对应源码。按实际分发版本核对第三方可执行文件、原生 SDK、浏览器资源和模型下载，并按目标平台留存依据。
- 对照权限、隐私清单、出口分类、内置 SDK 和实际网络请求核实商店申报。在送审版本上验证告知、同意、拒绝和账号删除流程。按渠道核对 [Apple 审核指南](https://developer.apple.com/app-store/review/guidelines/)和 [Google Play 账号删除要求](https://support.google.com/googleplay/android-developer/answer/13327111)。

## 官网、Cloud 和付费功能

- 确认运营主体的法定名称、联系方式和目标市场。逐语言核对隐私政策和服务协议，覆盖生产数据流、处理目的、适用法律依据、接收方、跨境传输、保存和备份删除。验证联系邮箱、候补名单退订和所有已配置接收端的删除流程。
- 按本地使用、托管和转售场景检查各 Agent 的最新条款。登录保留在原生运行时。对 [Claude Code](https://code.claude.com/docs/en/legal-and-compliance)，订阅凭据由用户保管，商业集成需核对获准的认证方式。
- 收款前按市场确认销售主体、套餐限额、税费、续费、取消、退款和商店支付规则。在沙盒中验证购买、撤销和权益变化。服务和条款落实这些决定前保持结账关闭。
