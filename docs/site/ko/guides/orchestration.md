---
title: 멀티 Agent 오케스트레이션 및 컨텍스트 포크
description: 재귀 서브에이전트와 DAG 작업 그래프를 위임하고, Coordination Graph에서 실시간 토폴로지를 확인하며, 세션을 네이티브 또는 컨텍스트 전달 방식으로 포크합니다.
section: guides
order: 2
---

# 멀티 Agent 오케스트레이션 및 컨텍스트 포크

[English](../../en/guides/orchestration.md)

Ramulus는 불안정한 프롬프트 복사나 폴링 루프 없이도 구조화된 멀티 Agent 협업을 가능하게 합니다. 권한이 부여된 모든 Agent는 작업을 위임된 자식 Agent로 분할하고, 의존성을 DAG로 조율하며, SSE를 통해 깔끔하게 대기하고, 계층 간에 간결한 참조 번들을 전달할 수 있습니다.

## 재귀 위임 및 작업 DAG

코디네이터 Agent는 Host가 단조적 계보 안전성(monotonic lineage safety)을 강제하는 가운데 동일 Workspace, 새 형제 Git Worktree 또는 승인된 원격 피어 Host에서 전문화된 자식 Agent를 생성할 수 있습니다.

- **위임 깊이와 권한** 자식 Agent의 깊이는 `depth = parent.depth + 1`입니다. 자식 Agent는 부모의 권한보다 높은 `permissionMode`를 사용하거나 부모의 `allowedPeerHostIds` 범위를 확장할 수 없습니다.
- **참조 우선 `ContextBundle` 핸드오프**: 원시 대화 기록으로 컨텍스트 윈도를 부풀리는 대신, 부모 Agent는 구조화된 참조(파일 경로, 줄 범위, diff, Spec ID, 이전 자식 Agent 보고서)를 전달합니다.
- **무폴링 SSE 대기**: Agent는 루프를 돌며 턴을 낭비하지 않고 `ramulus agent wait`를 통해 깔끔하게 대기합니다.

```sh
# 위임된 모든 워커가 안정 상태가 되거나 주의가 필요할 때까지 대기 (타임아웃되어도 작업은 취소되지 않음)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# 완료된 워커들로부터 구조화된 최종 보고서 수집
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Workbench에서 **Coordination Graph** 탭을 열어 실시간 오케스트레이션 토폴로지를 한눈에 확인하세요.

- 부모/자식 트리(`ramulus graph tree`), DAG 의존성 간선(`ramulus graph dag`), 조상 계보(`ramulus graph lineage`), 하위 영향 범위(`ramulus graph impact`)를 조회합니다.
- 차단된 노드, 대기 중인 네이티브 권한 승인, 실패한 워커를 즉시 파악하고 노드를 클릭해 실시간 대화로 바로 이동할 수 있습니다.

## 대화 포크 및 컨텍스트 복사

진행 상황을 잃지 않고 조사를 두 방향으로 분기하거나 작업 중간에 실행기를 전환해야 하나요?

- **네이티브 프로토콜 포크**: 외부 Agent가 네이티브 세션 포크를 지원하는 경우(OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi, Hermes Agent 등), Ramulus는 해당 Agent의 고유 세션 구조를 유지한 채 즉시 네이티브 포크를 실행합니다.
- **컨텍스트 전달 포크(Context-Carried Fork)**: 네이티브 포크를 지원하지 않는 실행기이거나 **서로 다른 실행기 간에 포크할 때**(예: Claude Code에서 진행한 조사를 Codex로 넘길 때), Ramulus가 구조화된 컨텍스트 전달 캡슐을 생성하여 새 형제 Agent가 완전한 연속성을 갖고 즉시 이어받도록 합니다.
- **컨텍스트 복사(Copy Context)**: 아무 턴이나 대화를 우클릭해 민감 정보가 마스킹된 깔끔한 컨텍스트 번들을 복사한 뒤 다른 Agent, Spec 또는 이슈 트래커에 붙여 넣을 수 있습니다.
