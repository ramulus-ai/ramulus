---
title: AI 账号、隔离配置档与 SecretVault
description: 在不改动用户主目录配置的前提下，统一管理原生 CLI 登录态、系统钥匙串保护的 SecretVault 密钥与多账号隔离配置档。
section: agents
order: 3
---

# AI 账号、隔离配置档与 SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus 将 **Agent 认证凭据** 与 **工作区组织结构** 彻底解耦，让你同时兼顾原有终端登录态、系统加密 API 密钥以及工作/个人多账号隔离。

## 零改动复用原生认证

默认情况下，所有外部 Agent 都直接复用你本机已有的原生登录状态（如 Claude Code OAuth、Codex/ChatGPT 登录、GitHub Copilot CLI 或 Gemini CLI）。Ramulus 仅探测就绪状态与配额健康度，绝不复制明文凭据，也不会改写 `~/.claude`、`~/.codex` 或 `~/.agents`。

```sh
# 查看所有执行器的登录状态与配额/限流信息
pnpm ramulus agents accounts

# 通过受白名单约束的统一认证流发起登录或登出
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host SecretVault 加密密钥库

当你需要使用 API Key、自定义网关或 MCP Server 令牌时，推荐存入 Host 内置加密的 **`SecretVault`**，避免散落在明文 `.env` 文件中：

- **系统钥匙串保护**：主密钥存放于操作系统原生凭据库（macOS Keychain `dev.ramulus.host.vault`、Windows 凭据管理器或 Linux Secret Service）。
- **全链路脱敏不打印明文**：CLI 通过 `--secret-stdin` 安全读入密钥，支持在线连通性校验，并自动注册到 Host 全局脱敏器，确保密钥绝不泄漏到日志、输出、历史搜索索引或推送通知中。
- **引用保护**。移除前先用 `vault list` 查看引用。强制移除需要提供复核过的 `--review-version`，只能解除符合条件的绑定。先处理 MCP 账号、回调、账号池和活动会话等受保护的引用。已有启动设置会保留。

```sh
# 查看 SecretVault 保护等级与本机发现的 AI 服务
pnpm ramulus vault status

# 通过标准输入安全写入 API Key（避免进入 shell 历史记录）
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# 列表查看、在线校验或删除凭据
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

凭据库不可用时，保留原始文件并检查主机的密钥存储。通过 `pnpm ramulus vault recheck` 复查状态。主机提供匹配的加密备份时，可用 `pnpm ramulus vault restore` 恢复该版本。用 `vault list` 核实结果，再继续依赖该库的会话。

## 多账号隔离配置档（Isolated Profiles）

如果同一个 Agent CLI 需要同时区分个人账号与公司账号，可使用 Ramulus 的**隔离配置档**（基于 `KIRO_HOME`、`KIMI_CODE_HOME`、`CODEBUDDY_CONFIG_DIR`、`HERMES_HOME` 及独立 Home 目录视图实现）：

```sh
# 查看某个执行器已建立的隔离配置档
pnpm ramulus agents profiles claude

# 为独立配置档发起登录
pnpm ramulus agents login claude --profile work
```

每个隔离配置档的认证状态都保存在 Host 私有目录（`<RAMULUS_HOME>/...`）下，多账号并行切换时与你全局终端的 CLI 状态互不干扰。
