---
title: Pet, Plans (Schedules & Webhooks) & Spec
description: Turn live Host state into an expressive companion with Pet, automate recurring or webhook-triggered work in Plans, and review changes cleanly with Spec.
section: guides
order: 4
---

# Pet, Plans (Schedules & Webhooks) & Spec

[简体中文](../../zh-CN/guides/pet-plans-spec.md)

Beyond interactive coding threads, Ramulus ships three first-class destinations that keep projects organized before, during, and between coding sessions.

## Pet — A Living Companion Grounded in Real State

The default Pet is named **Ramulus**. Rather than a decorative gimmick, Pet observes real Host and Agent activity, keeps a dedicated personal Workspace (`role: pet`), and can triage updates, remind you about pending approvals, or coordinate background follow-ups on your behalf.

- **Grounded expressions**: Pet sprite states reflect actual Host execution—calm idle, focused work, waiting on attention, or offline.
- **Strict trust boundary**: Pet turns execute under an explicit `pet_turn` actor with untrusted-content isolation and human-only approval gates on sensitive actions.
- **Guided creation & customization**: Personalize Pet's personality, memory summary, triggers, and appearance via the guided Pet wizard.

## Plans — Scheduled Automations & Webhooks

**Plans** lets your Host execute recurring or event-driven engineering workflows even while your Desktop window is closed:

- **IANA timezone-aware cadences**: Schedule hourly, daily, weekday, or weekly runs targeting either an existing Agent or a fresh Agent template inside a specific Workspace. Daylight-saving transitions are handled deterministically (repeated local times use the first instant; nonexistent local times are skipped).
- **Downtime recovery policies**: Choose whether a Host waking up after sleep skips missed occurrences or runs the most recent eligible occurrence.
- **Public Webhook ingress**: When paired with a self-hosted Relay (or upcoming Ramulus Cloud), expose scoped `POST /hooks/:publicHookId` webhooks that bridge GitHub, CI, or monitoring events straight into your local Host without exposing your home IP.
- **Shared slots & honest Run history**: Interactive and scheduled runs share Host execution slots cleanly, with separate queue, admission, and native outcome records.

```sh
# Inspect Plans and trigger or review Runs via CLI
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — Lightweight & Enhanced Specification Workflow

**Spec** bridges the gap between vague ideas and clean pull requests:

- **Dual-mode storage**: Keep personal/cross-project Specs globally or store project-scoped Specs right inside your repository so teammates and Agents share one source of truth.
- **Planning Boundary inline review**: Draft or revise a Spec with an Agent under an explicit `spec` scope fence—reviewing proposed requirements, architecture trade-offs, and tasks inline before authorizing implementation code edits.
- **Knowledge promotion**: Verified design decisions stay human-approved under Host authority so unreviewed drafts never silently overwrite settled conventions.
