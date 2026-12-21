---
title: Ramulus 소개
description: "기기를 바꿔도 같은 개발 환경에서 이어서 작업하세요. 프로젝트 트리와 분할 화면으로 여러 코딩 에이전트의 작업을 관리할 수 있습니다."
section: getting-started
order: 1
---

# Ramulus 소개

[English](../en/index.md)

**Ramulus는 로컬 환경을 중심으로 작동하는 코딩 에이전트용 워크벤치입니다.** 휴대폰에서 작업을 시작하고 브라우저에서 코드 변경 사항을 검토한 뒤 데스크톱에서 같은 대화를 이어 가세요. 데스크톱, iOS, Android, 웹 어디에서나 명령을 실행하고 파일을 다루고 에이전트에 작업을 맡기고 요청을 승인할 수 있습니다.

[npm으로 로컬 PWA를 시작](getting-started/quickstart.md#npm)하거나 [ramulus.app](https://ramulus.app)에서 컴퓨터를 연결하거나 데스크톱 앱을 다운로드하세요. 프로젝트와 Agent는 연결한 컴퓨터에서 실행됩니다.

## Ramulus를 선택하는 이유

- **프로젝트 트리에서 찾아 한 화면에 나란히 보기.** 왼쪽 사이드바에는 프로젝트별로 워크스페이스와 Git 워크트리가 표시됩니다. 에이전트를 펼치면 하위 작업, 브라우저 세션, 터미널이 보입니다. 화면을 나눠 대화, 코드 차이, 테스트 출력을 함께 확인하세요. 휴대폰에서는 세로로 들면 위아래로, 가로로 들고 너비가 충분하면 좌우로 두 창을 배치할 수 있습니다.
- **의존 관계에 따라 작업 실행하기.** 릴리스를 총괄하는 에이전트가 테스트와 릴리스 노트 작성을 별도 워크스페이스에 맡깁니다. 테스트 담당 에이전트는 플랫폼별로 작업을 다시 나눌 수 있습니다. 오케스트레이션 그래프에서 두 테스트를 최종 검토에 연결하면 결과가 모두 나온 뒤 검토가 시작됩니다. 여러 에이전트가 동시에 코드를 수정할 때는 워크트리를 분리하세요.
- **기존 도구 그대로 쓰기.** Codex, Claude Code, Gemini CLI 등 21개 이상의 에이전트를 각 도구의 CLI와 프로토콜로 연결합니다. 기존 계정과 승인 절차를 그대로 이용하세요. 내장 스킬은 기본적으로 세션 전용 디렉터리에서 불러옵니다.
- **확장 기능을 적용할 범위 정하기.** 라이브러리에서 스킬, MCP 서버, 지침을 에이전트와 워크스페이스별로 할당합니다. 기본으로 켜진 네이티브 동기화는 관리 대상 항목을 각 도구의 설정 파일에 기록합니다. 할당 결과를 미리 보고 충돌을 해결하거나 백업을 복원할 수 있으며 동기화를 끌 수도 있습니다.
- **작업을 지켜보다가 직접 제어하기.** 에이전트는 내장 Computer Use로 허용된 창을 조작하고 Ramulus Browser로 웹페이지를 확인합니다. 생성형 UI(GenUI)를 이용하면 대화 안에서 샌드박스로 격리된 카드를 조작해 테스트 결과를 살펴보고 여러 대안을 비교할 수 있습니다.

## 시작 경로 선택

| 목표 | 바로가기 |
| --- | --- |
| 설치 파일 다운로드 또는 npm이나 소스 코드로 실행 | [빠른 시작](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree 및 Agent 이해하기 | [핵심 개념과 작업 모델](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode 또는 Custom ACP 연결하기 | [21개 이상의 내장 외부 Agent](agents/overview.md) |
| 중첩 Git Worktree에서 여러 Agent 병렬 실행하기 | [Workbench, 화면 분할 및 Git Worktree](guides/workbench-and-worktrees.md) |
| 멀티 Agent DAG, 포크 및 컨텍스트 번들 조율하기 | [멀티 Agent 오케스트레이션 및 컨텍스트 포크](guides/orchestration.md) |
| 모바일 기기 페어링 또는 자체 호스팅 E2EE Relay 배포하기 | [멀티 Host, 모바일 페어링 및 자체 호스팅 Relay](guides/multi-host-and-relay.md) |
| CLI 플래그, 종료 코드 및 Pinned Agent Mode 확인하기 | [CLI 레퍼런스 및 자동화 계약](reference/cli.md) |
| 권한 레드라인 및 암호화 보장 검토하기 | [보안, 권한 및 프라이버시 아키텍처](reference/security-and-privacy.md) |

## 오픈 소스와 자체 호스팅

Ramulus의 전체 소스 코드는 [GitHub](https://github.com/ramulus-ai/ramulus)에 공개되어 있습니다. Host, 클라이언트, 릴레이는 Apache 2.0 라이선스이며 [Cua](https://github.com/trycua/cua)에서 포크한 네이티브 드라이버는 MIT 라이선스입니다. LAN, Tailscale 또는 직접 호스팅하는 종단 간 암호화 릴레이로 여러 컴퓨터를 연결할 수 있습니다.
