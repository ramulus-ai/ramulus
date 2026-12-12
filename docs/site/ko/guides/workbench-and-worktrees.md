---
title: Workbench, 화면 분할 및 Git Worktree
description: 다양한 소스의 프로젝트를 가져오고, 패널을 자유롭게 분할하며, 중첩 Git Worktree를 생성해 수정 사항을 안전하게 이전하고 한 Workbench에서 PR까지 배포합니다.
section: guides
order: 1
---

# Workbench, 화면 분할 및 Git Worktree

[English](../../en/guides/workbench-and-worktrees.md)

**Workbench**는 일상적인 엔지니어링 작업을 위한 캔버스입니다. 반응형 멀티 패널 탭 셸, 풍부한 내장 파일 뷰어, 터미널, 퍼스트클래스 다단계 Git Worktree 관리를 하나로 결합하여 여러 Agent가 서로의 작업을 방해하지 않고 격리된 브랜치를 병렬로 편집할 수 있습니다.

## 멀티 소스 프로젝트 가져오기

**`⌘O`**(`Ctrl+O`)를 누르거나 **Add Workspace**를 선택해 시각적 가이드 워크플로로 저장소를 등록합니다.

- **로컬 폴더 또는 다중 선택** — 로컬 Host나 페어링된 원격 Host에 있는 하나 또는 여러 개의 기존 디렉터리를 등록합니다.
- **루트 디렉터리 스캔** — 상위 디렉터리(예: `~/dev`)를 지정해 Git 저장소를 탐색하고 깔끔하게 일괄 가져옵니다.
- **GitHub 복제** — 지정한 디렉터리로 바로 복제하고 새로 등록된 Workspace를 즉시 엽니다.
- **크로스 Host `CompositeProject`** — 서로 다른 Host에 있는 연관 Workspace들(예: 노트북 체크아웃과 Linux GPU 서버)을 하나의 논리적 Project로 묶습니다.

## 다단계 중첩 Git Worktree

동일한 체크아웃에서 두 개의 코딩 Agent를 실행하면 인덱스 잠금, 편집 충돌, 테스트 깨짐이 발생합니다. Ramulus는 Git Worktree를 간편하게 다룰 수 있게 해 줍니다.

1. **중첩 Worktree 생성** — 모든 Git Workspace에서 직접 또는 `ramulus worktree create`로 생성합니다. 진행 중인 기능 Worktree에서 분기하는 하위 Worktree도 지원합니다.
2. **수정 사항을 유지한 Main → Worktree 이전** — `main`에서 프로토타입을 시작하다가 격리된 브랜치가 필요하다고 판단했나요? 커밋되지 않은 변경 사항을 새 Worktree로 깔끔하게 이전할 수 있으며, 신뢰된 부트스트랩 스크립트(캐시 링크, 설치 훅 실행 등)를 선택적으로 함께 실행할 수 있습니다.
3. **나란히 열기(Open-Beside) 오케스트레이션** — Agent의 실시간 대화를 해당 Worktree Diff, 터미널 또는 다른 Agent의 형제 Worktree와 나란히 두고 살펴봅니다.
4. **부수 효과 없는 충돌 검사 및 배포 허브** — 작업 트리를 변경하지 않고 병합 가능 여부를 확인하고, 브랜치를 동기화·병합하며, 오른쪽 **Changes** 패널에서 바로 푸시하고 Pull Request를 생성할 수 있습니다.

## 화면 분할, 탭 및 리치 파일 미리보기

- **창 그룹 및 분할**: 패널을 오른쪽(**`⌘D`**)이나 아래(**`⇧⌘D`**)로 분할하고, 그룹 간에 탭을 드래그하며, 사이드바를 토글(**`⌘B`** / **`⌘L`**)하고, 닫은 탭을 언제든 다시 열 수 있습니다.
- **통합 명령 팔레트(`⌘K`) 및 빠른 열기(`⌘P`)**: 프로젝트, 파일, 목적지, 설정 사이를 빠르게 이동하거나 `ramulus://` URI 또는 네이티브 세션 ID를 붙여 넣어 바로 엽니다.
- **내장 미리보기**: 검색 가능한 CodeMirror 소스 편집기, Markdown 및 샌드박스 HTML 읽기 뷰, CSV/TSV 테이블, 확대 가능한 이미지, 오디오/비디오 재생, PDF 페이지, DOCX, XLSX 시트, PPTX 슬라이드, 완전한 `xterm.js` 터미널을 제공합니다.
- **모든 화면에 대응하는 반응형 설계**: 하나의 Workbench가 Desktop(`wide ≥ 1040px` 듀얼 도크), Tablet(`medium-dock` / `medium-sheet`), Phone(`mobile < 720px` 플로팅 하단 바 및 드래그 가능한 Inspector 시트 기반 마스터–디테일 셸)에 매끄럽게 적응합니다.
