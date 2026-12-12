---
title: AI 帳號、隔離設定檔與 SecretVault
description: 在不改動使用者家目錄設定的前提下，管理原生 CLI 登入狀態、由作業系統鑰匙圈保護的 SecretVault API 金鑰，以及多帳號隔離 Agent 設定檔。
section: agents
order: 3
---

# AI 帳號、隔離設定檔與 SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus 將 **Agent 的認證方式** 與 **工作區的組織結構** 分離，讓你能俐落地整合既有的終端機登入、作業系統加密 API 金鑰，以及隔離的工作與個人帳號。

## 零改動原生認證

預設情況下，每個外部 Agent 都會直接使用你既有的原生工作階段與憑證——不論你是透過 Claude Code OAuth、ChatGPT/Codex 登入、GitHub Copilot CLI 還是 Gemini CLI 完成認證。Ramulus 僅偵測就緒狀態與速率限制健康度，絕不複製明文機密，也不會改寫 `~/.claude`、`~/.codex` 或 `~/.agents`。

```sh
# 檢視各執行器的登入狀態以及配額／速率限制健康狀況
pnpm ramulus agents accounts

# 啟動受白名單保護的互動式登入或 OAuth 流程
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host SecretVault

當你需要使用 API 金鑰認證、自訂 OpenAI/Anthropic 相容閘道或 MCP 伺服器權杖時，請將它們儲存在 Host 加密的 **`SecretVault`** 中，而非明文 `.env` 檔案裡：

- **作業系統鑰匙圈保護**：Vault 主金鑰存放於平台原生的鑰匙圈服務中（macOS Keychain 的 `dev.ramulus.host.vault`、Windows 認證管理員或 Linux Secret Service）。
- **零明文列印**：機密透過 `--secret-stdin` 或遮罩輸入欄位傳入，即時向服務提供者驗證可用性，並自動註冊至 Host 的機密遮罩器，確保數值絕不外洩到紀錄檔、終端機輸出、歷史搜尋索引或推播通知中。
- **參照保護**：刪除正被啟用中的 Profile 或 MCP 伺服器參照的憑證時，系統會回傳 `409` 衝突保護，除非明確傳入 `--force`。

```sh
# 檢查 SecretVault 保護等級與本機探索到的 AI 服務
pnpm ramulus vault status

# 透過標準輸入安全存入 API 金鑰（絕不透過 Shell 引數傳遞）
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# 即時驗證已儲存的憑證，或移除不再使用的項目
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## 多帳號隔離設定檔（Isolated Profiles）

需要為同一個 Agent CLI 區分個人帳號與企業帳號嗎？Ramulus 支援以各設定檔專屬環境根目錄為基礎的**隔離設定檔**（例如 `KIRO_HOME`、`KIMI_CODE_HOME`、`CODEBUDDY_CONFIG_DIR`、`HERMES_HOME`，以及隔離式 Gemini/Antigravity 家目錄）：

```sh
# 列出某個執行器的隔離設定檔
pnpm ramulus agents profiles claude

# 登入至專屬的隔離設定檔
pnpm ramulus agents login claude --profile work
```

每個隔離設定檔都會將自己的認證狀態儲存在 Host 私有目錄（`<RAMULUS_HOME>/...`）內，因此在不同帳號間切換時，絕不會與你全域終端機的 CLI 狀態互相衝突。
