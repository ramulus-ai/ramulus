---
name: cross-host
version: "1.0.0"
description: "Hybrid multi-Host orchestration: pairs local editing with remote build, test, or verification runs on authorized peer Hosts, with clear local fallback."
category: multi-host
whenToUse: "Keeping interactive editing local while offloading heavy test suites, platform-specific checks, or long batch jobs to a paired peer Host."
starters:
  - label: "Edit locally, verify on peer Host"
    prompt: "Apply the scoped changes locally with builder, offload build and test verification to an authorized peer Host via builder in cross-host scope, and summarize local vs. remote results with reviewer."
  - label: "Cross-platform peer compatibility check"
    prompt: "Inspect connected peer Hosts and capacity, dispatch builder to verify target commands on a peer Host, and have reviewer summarize local vs. remote compatibility."
entryProfile: coordinator
mode: cross-host-hybrid
requiresProfiles: [coordinator, builder, reviewer]
---

# Cross-Host Hybrid Suite (`cross-host-hybrid`)

Combine fast local iteration with zero-trust execution on paired peer Hosts.

## Workflow
1. **Inspect peers & capacity (`coordinator`):** Query live peer Hosts and capacity (`ramulus host peer list --json`, `ramulus host capacity --json`).
2. **Local edits & remote execution (`builder`):** Keep workspace edits responsive locally, and offload heavy verification, builds, or platform-specific checks to an authorized peer Host (`allowedScopes: [cross-host, same-workspace, sibling-worktree]`); if no eligible peer is online, clearly state the fallback and run locally.
3. **Independent verification (`reviewer`):** Audit local and remote evidence without conflating peer-Host checks with local desktop acceptance.
