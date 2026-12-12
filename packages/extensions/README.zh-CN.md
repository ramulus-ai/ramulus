# @ramulus/extensions

[English](README.md)

面向受信任 Host 注册项的类型化入口。Agent 扩展负责暴露适配器；Computer 扩展负责暴露有界就绪探测，并可提供精确窗口 Viewer 后端。Host 拥有票据与租约；后端会在执行原生派发前立即校验该租约，且仅关闭其自身创建的驱动会话。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`

[Host 扩展](../../docs/zh-CN/architecture/host-extensions.md) · [源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
