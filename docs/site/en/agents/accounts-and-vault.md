---
title: AI Accounts, Isolated Profiles & SecretVault
description: Manage native CLI logins, OS Keychain-backed SecretVault API keys, and isolated multi-account agent profiles without mutating user home configs.
section: agents
order: 3
---

# AI Accounts, Isolated Profiles & SecretVault

[简体中文](../../zh-CN/agents/accounts-and-vault.md)

Ramulus separates **how Agents authenticate** from **how your workspaces are organized**, letting you combine existing terminal logins, OS-encrypted API keys, and isolated work/personal accounts cleanly.

## Zero-Mutation Native Authentication

By default, every external Agent runs with your existing native session and credentials—whether you signed in through Claude Code OAuth, ChatGPT/Codex login, GitHub Copilot CLI, or Gemini CLI. Ramulus probes readiness and rate limits without copying plaintext secrets or rewriting `~/.claude`, `~/.codex`, or `~/.agents`.

```sh
# Inspect login status and quota/rate-limit health across executors
pnpm ramulus agents accounts

# Launch an allowlisted interactive login or OAuth flow
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host SecretVault

When you prefer API-key authentication, custom OpenAI/Anthropic-compatible gateways, or MCP server tokens, store them in the Host's encrypted **`SecretVault`** instead of plaintext `.env` files:

- **OS Keychain protection**: Vault master keys are stored in the platform's native keychain (`dev.ramulus.host.vault` on macOS Keychain, Windows Credential Manager, or Linux Secret Service).
- **Zero plaintext printing**: Secrets are accepted via `--secret-stdin` or masked UI inputs, verified live against the provider, and automatically registered with the Host's secret redactor so values never leak into logs, terminal output, history search, or push notifications.
- **Reference protection**. Review the output of `vault list` before removal. A force removal requires the reviewed `--review-version` and can detach eligible bindings only. Release protected references such as MCP accounts, webhooks, pools and active sessions first. Launch settings remain in place.

```sh
# Check SecretVault protection level and locally discovered AI services
pnpm ramulus vault status

# Store an API key safely via stdin (never passed in shell arguments)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# Live-verify stored credentials or remove unused entries
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

If the vault is unavailable, preserve the original files and check the Host’s key store. Use `pnpm ramulus vault recheck` to check the current state. When the Host offers a matching encrypted backup, `pnpm ramulus vault restore` restores that version. Verify the result with `vault list` before resuming dependent sessions.

## Isolated Multi-Account Profiles

Need separate personal and enterprise accounts for the same Agent CLI? Ramulus supports **isolated Profiles** backed by per-profile environment roots (such as `KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME`, and isolated Gemini/Antigravity homes):

```sh
# List isolated profiles for an executor
pnpm ramulus agents profiles claude

# Sign into a dedicated isolated profile
pnpm ramulus agents login claude --profile work
```

Each isolated profile stores its own auth state inside Host-private directories (`<RAMULUS_HOME>/...`) so switching between accounts never collides with your global terminal CLI state.
