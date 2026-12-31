# @ramulus/relay

[简体中文](README.zh-CN.md)

Self-hosted Relay between devices and Hosts. It forwards opaque Noise records over WebSockets with bounded per-device writer queues, backpressure and buffering. Host HTTP, credentials and event streams are encrypted end-to-end between the endpoints, so the Relay never sees plaintext requests, tokens, or screen streams.

It also optionally serves the built `@ramulus/web` static bundle in zero-install remote-Host mode (`https://<relay>/invite#<payload>`), letting mobile browsers scan a QR code and connect over E2EE Relay without Tailscale or a native app.

The local server's `sessionTraffic()` returns a snapshot of binary WebSocket session messages and payload bytes received from Hosts and devices since server creation. Each routed payload is counted once before forwarding, excluding the Host session ID, text control messages and UDP traffic. These aggregate counters do not track individual connections or confirm delivery. They stay in process memory and are not exposed over HTTP.

## Queue limits and optional upload scheduling

Use `sessionEndStats()` alongside `deviceWriterStats()` when investigating resets. It counts each ended device link once and records the maximum queue bytes, queued frames, socket bytes and oldest frame age in milliseconds **at teardown** since this server started. The maxima can come from different links. The in-process snapshot uses fixed categories for writer byte limits, frame limits, queue age, lack of progress and socket failures. A Host close request always counts as `host_closed`. No supplied reason or connection identifier is recorded. Host control messages retain the existing `device_write_stalled` reason for writer failures.

The `writerSocketCauses` counters sum to `counts.writer_socket`. Only the first operation that ends the link counts. A device socket may already be closing (`device_closing`) or otherwise unavailable (`device_unavailable`). The writer also distinguishes an ended Host registration (`registration_closed`), a send callback reporting an error (`send_callback`) and a synchronous writer exception (`pump_exception`). These counters hold no error text. Observing a closing socket alone cannot establish why it closed.

Each device has a FIFO writer. Reaching the high-water mark pauses writes, including the first record. A drain check resumes the queue at low water even without another message. A stalled or over-budget device loses its own session. Other devices keep their registration. The in-process `deviceWriterStats()` snapshot separates FIFO bytes from socket buffering. It also reports the number of active, paused and scheduled writers and the oldest pending record’s age in milliseconds. Reading it does not start a timer or return device identifiers.

`RAMULUS_RELAY_FAIR_INGRESS=1` enables experimental rotation of complete opaque records per Host registration. `RAMULUS_RELAY_INGRESS_MBPS` optionally caps that registration’s aggregate upload rate in decimal megabits per second. Zero or unset leaves it uncapped. Rotation cannot undo queueing beyond the Relay socket. Use only a measured, operator-controlled budget. For live rollback, call `withdrawIngress()` on the in-process server. New registrations bypass rotation immediately. Existing writers remove the cap and finish queued records before returning each socket to direct forwarding. Unset both options before restarting. No client flag or frame change is required.

## Authentication modes

1. **Stateless auto-provisioning (recommended, zero database)**:
   - Set `RAMULUS_RELAY_MASTER_SECRET` to a random secret of at least 32 characters (e.g. `openssl rand -base64 36 | tr '+/' '-_' | tr -d '='`).
   - Optionally set `RAMULUS_RELAY_ENROLLMENT_KEY` so only Hosts with your enrollment key can register.
   - Hosts call `POST /v1/provision` signed with their Ed25519 Relay key to receive deterministic, public-key-bound `registrationToken` and `accessToken` credentials. Restarts preserve all paired Hosts and devices without any database or route file.
2. **Static route file (`RAMULUS_RELAY_ROUTES_FILE`)**:
   - Point `RAMULUS_RELAY_ROUTES_FILE` to a private JSON file mapping each persistent Host ID to distinct random 32-byte base64url `registrationToken` and `accessToken` values (plus optional pinned `hostPublicKey`).
   - Both modes may be active at the same time.

## One-command Docker deployment (with automatic HTTPS/WSS + Mobile Web/H5)

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="optional-private-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

Caddy terminates TLS automatically via Let's Encrypt, streams WebSockets unbuffered, and scrubs `Sec-WebSocket-Protocol` and `Authorization` from logs.

## Bare Node startup

```sh
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_WEB_DIST=auto \
pnpm --filter @ramulus/relay start
```

The service defaults to `127.0.0.1:4318`. `RAMULUS_RELAY_HOST` and `RAMULUS_RELAY_PORT` select the listener; `RAMULUS_RELAY_PUBLIC_URL` overrides the advertised public invite origin (`https://relay.yourdomain.com`). For direct network TLS without a reverse proxy, supply `RAMULUS_RELAY_TLS_CERT` and `RAMULUS_RELAY_TLS_KEY`. Exclude `Sec-WebSocket-Protocol` headers from proxy logs. The endpoint accepts `wss:` for network use and permits `ws:` on loopback for local checks.

## Endpoints

- `GET /healthz`: process liveness (`200 ok`).
- `GET /v1/info`: capabilities discovery (`protocol`, `provisioning`, `enrollmentKeyRequired`, `webAppAvailable`, `webAppUrl`).
- `POST /v1/provision`: Ed25519-signed stateless Host credential issuance.
- `WS /v1/relay`: `ramulus-relay-v2` Noise-opaque multiplexed Host/device sessions (zero bridge sockets, client-initiated `ping` -> `pong` keepalive).
- `WS /v1/peer-relay`: descriptor-bound source/target opaque packet bridge. Both legs require the Host access token and a Host-signed, single-use Peer Relay descriptor. The Relay never constructs Host HTTP or decrypts application payloads.
- Optional native UDP Peer Relay pilot. Set `RAMULUS_RELAY_PEER_UDP_PORT=4319` on the same Relay process. `RAMULUS_RELAY_PEER_UDP_HOST` defaults to the HTTP listener address. Container deployments must explicitly publish the UDP port. Set the same `RAMULUS_RELAY_PEER_UDP_ENDPOINT=udp://relay.example.org:4319` on both Node Hosts and enable NAT traversal. Pinned static keys and live dynamic registrations are supported. Restarting the Relay rotates its key. Older clients keep using WebSocket.
- Browser WebRTC on that UDP port is opt-in. Set `RAMULUS_RELAY_PEER_WEBRTC=1` on this Relay and the destination Node Host. On the Host use a numeric IPv4 endpoint, for example `RAMULUS_RELAY_PEER_UDP_ENDPOINT=udp://203.0.113.10:4319` with the example IP replaced by the reachable Relay address. Both transports must reach the same process. The Relay loads `werift` for STUN only when enabled. It receives both temporary ICE credentials over the authenticated Host control socket. Never log these messages. Only a pair of verified return addresses can exchange STUN and DTLS. Limit each device connection to four flows and the process to 1,024. The control session renews a 60-second registration every 40 seconds. Closing the session removes the registration.
- `GET /push/health`, `POST /push/send`: stateless redacted APNs/FCM push gateway.
- `POST /hooks/:publicHookId`: public webhook ingress bridged to connected Hosts.
- `GET /`, `/invite`, `/app`: optional zero-install Web/H5 shell when `RAMULUS_RELAY_WEB_DIST` is configured.

`pnpm --filter @ramulus/relay test` exercises real loopback sockets, stateless provisioning, Noise identity checks, static Web shell serving, binary response bodies, and event cancellation.

- Entry: `src/main.ts`
- Workspace dependencies: `@ramulus/relay-transport`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
