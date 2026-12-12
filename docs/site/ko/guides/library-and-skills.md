---
title: Library, Skill(ramulus-env), MCP 및 Hooks
description: 재사용 가능한 Instructions, 다중 파일 Skill, Profiles, Suites, MCP 서버, 네이티브 Hooks를 체계적으로 관리하고 홈 디렉터리를 수정하지 않은 채 Agent별로 깔끔하게 스테이징합니다.
section: guides
order: 3
---

# Library, Skill(`ramulus-env`), MCP 및 Hooks

[English](../../en/guides/library-and-skills.md)

**Library** 목적지는 여러 Agent 간에 공유하는 모든 재사용 프롬프트 자산과 도구 연동 — **Instructions**, **Skill**, **Profiles**, **Suites**, **MCP 서버**, **Hooks** 및 선택형 **Native Sync** — 을 한곳에서 관리하며, 세션마다 Host 전용 스테이징 디렉터리(`<RAMULUS_HOME>/host/library/agents/<agentId>/`)에 깔끔하게 주입합니다.

## 무설치 `ramulus-env` vs 사용자 `ramulus-skills`

Ramulus 안에서 실행되는 모든 Agent는 엄격히 분리된 두 가지 스테이징 메커니즘을 통해 자동으로 환경을 인식합니다.

1. **L0 환경 가이던스 + 상시 활성 `ramulus-env` 시스템 Skill 라우터** — 실시간 Workspace/저장소 정보가 담긴 간결한 헤더(`<= 350` 토큰)를 주입하고, 모든 내장 Ramulus 기능 Skill(`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui` 등)을 단일 최상위 `ramulus-env` 인덱스 Skill 아래로 묶습니다(`O(1)` 프롬프트 오버헤드, `/` 명령 피커 오염 없음).
2. **선택형 사용자 `ramulus-skills` 라우터** — 개인 및 팀 Skill을 내장 Skill과 깔끔하게 분리해 보관하므로, Ramulus 내장 기능이 사용자 커스텀 Skill의 공간(예: Codex의 1024바이트 설명 제한)을 침범하지 않습니다.

## 자립형 Skill 작성하기

Ramulus Skill은 `SKILL.md` 진입 파일과 선택적인 `references/*.md` 파일을 담은 휴대 가능한 폴더입니다.

```text
my-review-skill/
├── SKILL.md           # 트리거 설명, 워크플로 규칙 및 참조 포인터
└── references/
    └── checklist.md   # 필요할 때 점진적으로 로드되는 세부 체크리스트
```

모든 어댑터는 자신의 전달 방식(`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback`, `builtin`)을 정직하게 보고합니다. CLI에서도 Skill 위치와 링크/복사 전략을 관리할 수 있습니다.

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## 통합 MCP 서버 및 MCP Router

stdio, Streamable HTTP 또는 레거시 SSE MCP 서버를 Library에 한 번만 등록하고 SecretVault 자격 증명을 ID로 바인딩하면 토큰이 평문 설정 파일에 남지 않습니다.

```sh
# 특정 Agent 범위에 지정된 HTTP 또는 stdio MCP 서버 추가
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# MCP Router 토글 (온디맨드 연결 또는 code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## 네이티브 Hooks 및 선택형 Native Sync

- **네이티브 Hooks**: 명령 훅(`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`)을 연결하면 지원하는 각 Agent(Codex, Claude Code, Gemini CLI, Grok Build, Antigravity)의 네이티브 훅 엔진으로 매핑됩니다. 훅 실행 거버넌스는 Host 권한 아래 인간 운영자 전용으로 유지됩니다.
- **선택형 Native Sync**: 기본적으로 Ramulus는 `~/.claude`, `~/.codex`, `~/.agents`에 절대 쓰지 않습니다. Library의 MCP 서버, Skill 또는 Instructions를 단독 터미널 CLI에도 미러링하고 싶다면 Library에서 **Native Sync**를 명시적으로 활성화하세요. WYSIWYG 미리보기와 깔끔한 롤백(`--put-back`)을 지원합니다.
- **Profiles 및 Suites**: Instructions, Skill, MCP 서버, 시작 프롬프트를 공유 가능한 **Profiles**와 **Suites**로 묶을 수 있으며 `ramulus library project export`로 이식 가능한 번들로 내보낼 수 있습니다.
