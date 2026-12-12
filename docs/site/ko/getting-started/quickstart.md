---
title: 빠른 시작
description: 소스에서 Ramulus를 실행하고 첫 번째 외부 코딩 Agent를 연결한 뒤, Workspace를 열어 네이티브 승인 기반의 첫 턴을 실행합니다.
section: getting-started
order: 2
---

# 빠른 시작

[English](../../en/getting-started/quickstart.md)

[GitHub Releases](https://github.com/ramulus-ai/ramulus/releases)에서 데스크톱 설치 파일과 릴리스 노트를 확인하세요. 운영 체제와 프로세서에 맞는 파일이 없으면 아래 설명에 따라 소스에서 실행할 수 있습니다.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`

## 사전 요구 사항

| 항목 | 권장 버전 | 참고 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host 런타임 및 빌드 툴체인에 필요 |
| **pnpm** | `10.28.1` | 모노레포 패키지 매니저 (`corepack enable`) |
| **Git** | `2.40+` | 다단계 Worktree 및 diff 워크플로에 필요 |
| **외부 Agent CLI** | 최소 1개 | 예: `claude`, `codex`, `opencode`, `gemini`, `pi` 또는 모든 ACP v1 CLI |
| **Rust 툴체인** *(선택)* | Stable | 네이티브 `ramulus-computer` 드라이버를 소스에서 다시 빌드할 때만 필요 |

## 1. 의존성 설치 및 실행

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# 워크스페이스 의존성 설치
pnpm install --frozen-lockfile

# Desktop을 실행하고 로컬 Host 자동 시작 (인프로세스 HTTP 핫스왑 지원)
pnpm dev
```

환경에 따라 자주 사용하는 실행 모드는 다음과 같습니다.

| 명령어 | 실행 내용 |
| --- | --- |
| `pnpm dev` | 관리형 로컬 Host에 연결된 Electron Desktop을 실행합니다. |
| `pnpm dev:all` | 2단계 핫 리로드 Host와 Desktop을 함께 실행합니다(`--web` 추가 시 Web/H5도 함께 실행, `--takeover` 추가 시 유휴 관리형 Host 대체). |
| `pnpm host` | Desktop을 열지 않고 포그라운드 로컬 Host 서비스만 실행합니다(헤드리스 Linux 서버에 적합). |
| `pnpm start:web` | Web/H5 PWA 번들을 빌드하고 이를 서빙하는 Host를 시작합니다. `pnpm ramulus host pair`를 실행하면 일회용 브라우저 페어링 링크를 열 수 있습니다. |
| `pnpm ramulus status` | 로컬 Host 연결 가능 여부를 확인하고 승인된 Workspace 목록을 출력합니다. |

## 2. 첫 실행 온보딩 완료

[ramulus.app](https://ramulus.app)의 연결 화면에서 Ramulus를 실행하는 컴퓨터의 Host 주소와 ‘설정 › 기기 페어링’에서 발급한 8자리 코드를 입력하세요. 초대를 붙여 넣거나 나중에 페어링해도 됩니다. 휴대폰에서는 탐색 레이아웃 설정을 건너뜁니다.

컴퓨터에서 처음 시작할 때나 나중에 필요에 따라 다음 설정을 확인하세요.

- **화면 테마 및 타이포그래피** — 라이트/다크 모드를 선택하고, 6종의 OKLCH 팔레트(`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`)와 읽기 프리셋(`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`) 중 하나를 고릅니다.
- **내비게이션 레일 및 레이아웃** — `54px` 내비게이션 레일 표시 여부와 고정할 목적지(`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`)를 결정합니다.
- **Agent 탐색** — Ramulus가 설정 파일을 변경하지 않고 `PATH`와 표준 설치 경로에서 지원되는 외부 Agent CLI를 자동으로 탐색합니다.
- **권한 설정(macOS / Linux)** — Ramulus Computer, 음성 받아쓰기 또는 LAN 검색을 사용할 계획이라면 화면 기록, 손쉬운 사용, 로컬 네트워크, 마이크 권한을 선택적으로 검토합니다.

## 3. 첫 번째 외부 Agent 연결

이미 터미널에서 Claude Code, Codex, OpenCode, Gemini CLI 등 지원되는 CLI를 사용 중이라면 **추가 로그인이 필요하지 않습니다**. Ramulus가 네이티브 인증 정보를 자동으로 인식합니다.

CLI 또는 **설정 › Agents**에서 직접 확인, 설치, 로그인할 수도 있습니다.

```sh
# 감지된 모든 실행기, 버전 및 로그인 준비 상태 목록 조회
pnpm ramulus agents

# 최신 공식 릴리스 확인 및 네이티브 채널을 통한 실행기 설치
pnpm ramulus agents check
pnpm ramulus agents install codex

# 통합 로그인 플로우 실행 또는 SecretVault 자격 증명 바인딩
pnpm ramulus agents login claude
```

## 4. Project를 열고 첫 턴 실행

1. **`⌘O`**(macOS) 또는 **`Ctrl+O`**(Windows/Linux)를 눌러 폴더를 가져오거나, 상위 디렉터리에서 Git 저장소를 스캔하거나, GitHub에서 바로 복제합니다.
2. **`⌘T`**를 눌러 해당 Workspace 안에 새 Agent 초안(draft)을 엽니다. 첫 프롬프트를 전송하기 전까지는 Host에 아무것도 기록되지 않습니다.
3. **실행기(Executor)** 칩, **모델(Model)**, **사고 강도(Thinking Effort) / Fast 티어**, **권한 모드(Permission Mode)**(`Read-only`, `Always ask`, `Auto`, `Full access`)를 선택합니다.
4. 프롬프트를 전송합니다. 외부 Agent가 발생시키는 모든 도구 권한 요청, 확인 질문, 네이티브 계획은 대화 스레드 안에 인라인으로 표시되며, 사용자의 결정이 Agent의 네이티브 프로토콜로 직접 전달됩니다.

## 다음 단계

- [핵심 개념과 작업 모델](work-model.md)에서 Host, Project, Workspace, Worktree, Agent가 어떻게 맞물리는지 살펴보세요.
- [18개 이상의 내장 외부 Agent](../agents/overview.md)에서 모든 내장 어댑터와 Custom ACP를 확인하세요.
- [멀티 Host, 모바일 페어링 및 자체 호스팅 Relay](../guides/multi-host-and-relay.md)에서 휴대폰이나 다른 노트북을 페어링하세요.
