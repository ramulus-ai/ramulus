---
title: "Bug-Fix: Volcengine Doubao realtime STT protocol and connection testing"
status: active
---

# Proposal: Volcengine Doubao realtime STT protocol and connection testing

## Problem & Motivation

The current Volcengine realtime STT adapter reaches the documented WebSocket endpoint and sends the Realtime event family, but its session lifecycle is shorter than the official contract. It resolves a transcription as soon as `conversation.item.input_audio_transcription.completed` arrives and closes the socket before observing `session.closed`. The connection test also uses a silent probe, so an authenticated service that rejects empty audio can be reported as a transport failure. The current native Nightly Host does not expose the new `voice cloud test` route, so the live result must be collected from a Host running the current worktree on a non-default port.

## Scope

- In scope
  - `apps/host/src/voice/cloud-stt.ts` Volcengine headers, session fields, close handshake, and safe test diagnostics.
  - `packages/core/src/voice.ts` only when a typed contract is needed for the supported model or diagnostic status.
  - Focused Host/Core/CLI tests covering request fields, close ordering, error redaction, and both model IDs.
  - Current-worktree native `voice cloud test` evidence using the existing Vault secret without exposing it.
- Out of scope
  - Changing or rotating Vault credentials.
  - Modifying provider/account/project/region configuration in the Volcengine console.
  - The default Host on port 4317, `cloud-stt-trial`, or any push/publication.

## Evidence and constraints

The official realtime voice guide documents `wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime`, API Key access, both `seed-asr-realtime-2.5-261225` and `seed-asr-realtime-2.0`, a `session.create` frame, and a required `session.close` → `session.closed` shutdown sequence. Official IAM guidance says API Key permissions are controlled by the key or its IAM user and can be disabled. Live results will be kept to success/failure, HTTP or WS status, latency, and model name.
