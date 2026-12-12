---
title: Pet、Plans（定时计划与 Webhook）与 Spec
description: 用 Pet 把真实 Host 状态变成有温度的协同伙伴，用 Plans 驱动离线定时与 Webhook 自动化，用 Spec 在 Planning Boundary 内完成方案评审。
section: guides
order: 4
---

# Pet、Plans（定时计划与 Webhook）与 Spec

[English](../../en/guides/pet-plans-spec.md)

除了交互式编程对话外，Ramulus 内置了三个一等公民功能区，覆盖任务开始前的方案推演、执行中的状态协同，以及无人值守时的持续自动化。

## Pet —— 扎根真实状态的协同伙伴

默认 Pet 名为 **Ramulus**。它不是单纯的桌面装饰，而是基于真实 Host 与 Agent 状态的常驻协同伙伴，拥有独立的 `role: pet` 个人工作区，可协助汇总进展、提醒待处理审批或协调后台跟进任务。

- **源自真实状态的表情反馈**：待机、运行中、等待关注或离线状态与真实执行一一对应。
- **严格的信任隔离**：Pet 轮次以独立的 `pet_turn` 主体运行，对外部不可信内容隔离，并受人类审批红线约束。
- **向导式创建与定制**：通过引导向导定制 Pet 的人格设定、记忆摘要、触发器与展示风格。

## Plans —— 定时自动化与 Webhook 触发

**Plans** 让你的 Host 即使在桌面窗口关闭后，依然按计划或按外部事件自动推进工作：

- **IANA 时区调度**：支持按小时、每天、工作日或每周定时触发，可定向发送到已有 Agent 或按模板新建 Agent；对夏令时切换具备确定性语义（重复时刻取首次、跳过不存在时刻）。
- **休眠恢复策略**：设备休眠醒来后，可按规则选择跳过错过轮次或仅补跑最近一次符合条件的计划。
- **公网 Webhook 接入**：配合自建 Relay（或即将上线的 Ramulus Cloud），通过 `POST /hooks/:publicHookId` 把 GitHub、CI 或监控事件安全桥接到本地 Host，无需暴露家庭/内网 IP。
- **完整 Run 历史记录**：交互任务与定时任务共享执行槽位，队列、准入与原生执行结果分别持久留痕。

```sh
# 通过 CLI 查看定时计划与运行日志
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec —— 轻量与增强版规格评审流

**Spec** 用来把模糊想法沉淀成清晰的工程决策与任务清单：

- **全局 + 项目双模存储**：个人构想可放在全局空间，项目规范则随仓库存放，方便团队与多 Agent 共享单一事实来源。
- **Planning Boundary 行内评审**：在明确的 `spec` 域围栏下与 Agent 共同起草与修订规格文档，先在行内审阅需求边界、架构取舍与验收标准，再放行进入写代码阶段。
- **知识晋升审批**：设计定稿与知识库晋升由人类操作者最终确认，防止未评审草稿悄然改写既定约定。
