---
title: AI 계정, 격리된 Profile 및 SecretVault
description: 사용자 홈 설정을 변경하지 않고 네이티브 CLI 로그인, OS 키체인 기반 SecretVault API 키, 격리된 멀티 계정 Agent Profile을 관리합니다.
section: agents
order: 3
---

# AI 계정, 격리된 Profile 및 SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus는 **Agent 인증 방식**과 **Workspace 구성 방식**을 분리하여 기존 터미널 로그인, OS 암호화 API 키, 격리된 업무·개인 계정을 깔끔하게 조합해 사용할 수 있도록 합니다.

## 무변경 네이티브 인증

기본적으로 모든 외부 Agent는 사용자가 이미 로그인해 둔 네이티브 세션과 자격 증명(Claude Code OAuth, ChatGPT/Codex 로그인, GitHub Copilot CLI, Gemini CLI 등)을 그대로 사용합니다. Ramulus는 평문 비밀을 복사하거나 `~/.claude`, `~/.codex`, `~/.agents`를 수정하지 않고 준비 상태와 사용량 한도를 점검합니다.

```sh
# 실행기별 로그인 상태와 할당량/속도 제한 상태 확인
pnpm ramulus agents accounts

# 허용 목록에 등록된 대화형 로그인 또는 OAuth 플로우 실행
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host SecretVault

API 키 인증, 커스텀 OpenAI/Anthropic 호환 게이트웨이, MCP 서버 토큰을 선호한다면 평문 `.env` 파일 대신 Host의 암호화된 **`SecretVault`**에 보관하세요.

- **OS 키체인 보호**: 볼트 마스터 키는 플랫폼의 네이티브 키체인(macOS Keychain의 `dev.ramulus.host.vault`, Windows Credential Manager, Linux Secret Service)에 저장됩니다.
- **평문 출력 차단**: 비밀 값은 `--secret-stdin`이나 마스킹된 UI 입력으로만 전달되며, 제공자에 실시간 검증을 거친 뒤 Host의 비밀 마스킹기(redactor)에 자동 등록되어 로그, 터미널 출력, 히스토리 검색, 푸시 알림으로 절대 유출되지 않습니다.
- **참조 보호**: 활성 Profile이나 MCP 서버가 참조 중인 자격 증명을 삭제하려고 하면 `--force`를 명시적으로 넘기지 않는 한 `409` 충돌 가드가 차단합니다.

```sh
# SecretVault 보호 수준 및 로컬에서 감지된 AI 서비스 확인
pnpm ramulus vault status

# stdin으로 안전하게 API 키 저장 (셸 인자로 절대 전달하지 않음)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# 저장된 자격 증명 실시간 검증 또는 미사용 항목 삭제
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## 격리된 멀티 계정 Profile

동일한 Agent CLI에서 개인 계정과 회사 계정을 분리해 써야 하나요? Ramulus는 프로필별 환경 루트(`KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME`, 격리된 Gemini/Antigravity 홈 등)에 기반한 **격리된 Profile**을 지원합니다.

```sh
# 실행기의 격리된 프로필 목록 조회
pnpm ramulus agents profiles claude

# 전용 격리 프로필로 로그인
pnpm ramulus agents login claude --profile work
```

각 격리된 프로필은 자체 인증 상태를 Host 전용 디렉터리(`<RAMULUS_HOME>/...`)에 저장하므로 계정을 전환해도 전역 터미널 CLI 상태와 절대 충돌하지 않습니다.
