# Specification: Volcengine Doubao realtime STT protocol and connection testing

## Requirements

1. Volcengine realtime sessions use `wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime` by default and accept the configured model ID.
2. The first client event contains a transcription session with 16 kHz PCM input, the selected model, manual turn detection, and the standard transcribe mode extension.
3. After audio is committed and a final transcription is received, the Host sends exactly one `session.close`, continues reading provider events, and resolves only after `session.closed` or a bounded provider failure/timeout.
4. `voice cloud test` reads the selected preset key from the Host Vault when no draft override is supplied and returns only the typed, redacted diagnostic result.
5. The supported model catalog remains `seed-asr-realtime-2.5-261225` and `seed-asr-realtime-2.0` for Volcengine.
6. Provider auth, forbidden, not-found, quota, WebSocket close, and timeout failures remain classified without exposing credentials.

## Acceptance Criteria

- Focused Host and Core tests pass for both Volcengine model IDs, the exact session frame, close ordering, one-time close behavior, and redaction.
- A current-worktree native `voice cloud test` is run once per model against the current Vault on a non-4317 Host port. The report records only `ok`, `code` or WS/HTTP status, latency, preset, model, and a safe message.
- If both tests connect and return the model name, the bug-fix is accepted. If the provider rejects the existing Vault secret or lacks permission, the result records that evidence without changing credentials and gives the operator the console/IAM next step.
- `pnpm verify:local` and scoped package tests are run. No claim is made for unrun native or remote layers.
