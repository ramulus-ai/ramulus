---
id: multi-host
order: 5
title: "Client ↔ Host M:N & Cross-Host Scheduling"
summary: "Source-qualified identity, multi-Host CLI, zero-trust PeerHostBinding and cross-Host recovery."
relatedFamilies: ["host", "agent", "plan", "run"]
relatedSkills: ["ramulus-core", "ramulus-orchestration"]
---

# Multi-Host & Cross-Host Dispatch

- Every resource across multiple Hosts carries source-qualified identity `(hostId, dataEpoch, id)`.
- Use `--all-hosts` or `--hosts a,b` on read/list commands to observe multiple paired Hosts in one command.
- Cross-Host Agent dispatch requires an explicit operator-reviewed `PeerHostBinding` (`ramulus host peer add`) on the source Host plus `cross_host.dispatch` in the Agent's grant.
- Never map filesystem paths across machines; exchange code explicitly through Git remotes/patches or read-only Host API diffs.
