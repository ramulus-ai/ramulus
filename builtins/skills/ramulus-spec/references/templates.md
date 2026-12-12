# Optional Spec Templates

## Quick Change (`changes/<slug>/spec.md`)
```markdown
---
title: "Short clear title"
status: draft
mode: quick
---
# Short clear title

## Objective
Why this change matters and what outcome is expected.

## Proposed Approach
Key design choices and affected files.

## Acceptance Criteria
Concrete, verifiable checks.

## Tasks
- [ ] [#T1] Implement core logic
- [ ] [#T2] Verify with automated tests
```

## Delta Spec (`changes/<slug>/specs/<domain>/spec.md`)
Use `## ADDED Requirements`, `## MODIFIED Requirements`, and `## REMOVED Requirements` with `### <Requirement Name>` subsections so archive merge computes clean diffs.
