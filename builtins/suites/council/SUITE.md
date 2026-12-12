---
name: council
version: "1.0.0"
description: "Multi-angle deliberation & audit council: fans out parallel read-only researchers and reviewers, cross-checks facts and risks heterogeneously, and gates any writes on human approval."
category: knowledge
whenToUse: "Deep research synthesis, major decisions, pre-mortem plan reviews, or adversarial security and architecture audits where multiple independent viewpoints reduce blind spots."
starters:
  - label: "Multi-angle research & decision brief"
    prompt: "Partition this question into distinct angles across parallel researchers, verify all claims with reviewer, and draft a clear decision brief with writer once approved."
  - label: "Adversarial security & risk audit"
    prompt: "Map modified entry points and trust boundaries with researcher, run parallel independent reviewer critiques heterogeneously, and synthesize a prioritized remediation checklist."
  - label: "Pre-mortem plan review"
    prompt: "Evaluate this proposal from user, operational, and risk angles in parallel with researcher and reviewer, fact-check assumptions, and produce a prioritized decision checklist."
entryProfile: coordinator
mode: council
requiresProfiles: [coordinator, researcher, reviewer, writer]
---

# Multi-Angle Council Suite (`council`)

Bring multiple independent read-only perspectives to bear on a hard question, audit, or decision before taking irreversible action.

## Workflow
1. **Fan out independent perspectives (`researcher` / `reviewer`):** Partition the question into 2–4 distinct angles (evidence, metrics, security/risk, architecture, user impact) and investigate in parallel without altering files.
2. **Cross-verify heterogeneously (`reviewer`):** Challenge unsupported claims, stress-test trust boundaries, verify primary sources, and separate confirmed blockers from open uncertainties.
3. **Synthesize & optional human-gated brief (`coordinator` -> human gate -> `writer`):** Present an evidence-backed verdict; only dispatch mutating document drafts after explicit human confirmation (`defaultGate: human`).
