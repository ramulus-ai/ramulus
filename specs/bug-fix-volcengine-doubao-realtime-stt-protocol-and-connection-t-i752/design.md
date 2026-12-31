# Design: Volcengine Doubao realtime STT protocol and connection testing

## Architecture

```mermaid
flowchart LR
  U["Native voice cloud test"] --> H["Current-worktree Host"]
  H --> V["Vault read, in memory only"]
  H --> W["Volcengine WebSocket"]
  W --> E["session.created / transcript / session.closed"]
  E --> R["Redacted CloudSttTestResult"]
```

## Key Decisions

- Keep the existing zero-SDK `ws` adapter and the current canonical 16 kHz mono PCM path.
- Send the documented Volcengine `extension.request.mode` field while retaining the existing manual-commit behavior used by dictation.
- Treat `conversation.item.input_audio_transcription.completed` as the transcript boundary, then send `session.close` and wait for `session.closed` before resolving the request. A bounded timeout remains the recovery path.
- Keep API keys and app IDs in memory only. Never include a key, endpoint credential, raw provider body, or audio in diagnostics.
- Preserve the existing typed result shape unless a status field is required. Tests assert wire frames and redaction rather than printing payloads.
