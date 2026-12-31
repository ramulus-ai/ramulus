# Tasks: Volcengine Doubao realtime STT protocol and connection testing

- [x] [#T1] Confirm official Volcengine/IAM protocol and affected Host/Core contracts
  - Evidence: official realtime guide, IAM API-key guidance, current adapter and connection-test route.
- [x] [#T2] Implement the Volcengine lifecycle/auth fix and focused regression tests
  - Evidence: session frame assertions, `session.close`/`session.closed` ordering, redaction and both model IDs.
- [x] [#T3] Run scoped verification and two native live connection tests
  - Evidence: commands, tested revision, sanitized per-model results, and any blocked account/configuration findings.
