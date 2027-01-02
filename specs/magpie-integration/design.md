# Design for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Product specification](./spec.md) · [Tasks](./tasks.md) · [Research](./research.md) · [Verification](./verification.md) · [Rollout](./rollout.md)

## Package boundaries

| Owner | Responsibility |
| --- | --- |
| Core | Observation, Web session, bounded request and handoff contracts, URL validation and provider compatibility |
| Host | CLI discovery, access control, loopback Web lifecycle, authenticated native requests, desktop launch and SecretVault verification |
| Client SDK | Optional typed `HostClient.magpie` operations scoped to the selected Host and authorization |
| Workbench | Lazy destination, Host picker, sandboxed native page, connection controls, recovery and credential dialog |
| Agent adapters | Existing binding resolution, runtime-specific environment and loopback-only ACP profiles |

Each Host resolves its own executable. Magpie owns its provider accounts, catalog, routing, service, remote sharing and synchronization. The bridge adds no database tables or migrations. Separate Hosts can run separate installations, share native Sync storage or use the same upstream gateway with different keys.

## Observation

`GET /api/magpie/status` requires the same access as credential administration. Paired administrators receive `canOpen: false`. Ordinary paired devices and Agent tokens have no access. The Host returns only a status, a version, a loopback origin, a Sync state, an optional provider label, launch availability and recognized background settings.

1. Resolve an executable using the Host runtime PATH and platform-specific application locations. An absent executable means missing. An unrecognized version means unknown.
2. After validating `--version`, read `status --json` and `webdav` concurrently. A stopped gateway can still have a successful earlier sync. Honor the boolean running flag before probing health.
3. For a running local endpoint, use `healthcheck`. Empty stdout with exit code zero is valid. Distinguish the gateway's authorization message from general failures.
4. Parse only recognized Sync labels and outcomes. A replacement notice takes precedence over a success marker. The Workbench offers directions for native review. No storage URL, CLI text, account, passphrase or backup path is returned.

Every CLI read uses a reduced environment, no shell, a nine-second timeout and a 128 KiB output limit. Requests in flight share a single probe on each Host. The Workbench uses the in-memory Host resource cache keyed by source, Host identity, data epoch and grant expiry. Fresh observations are reusable for 60 seconds with a 120-second retention window. Manual rechecks force a read. The visible destination schedules checks while waiting for a launch. The Host runs probes on demand and Magpie owns background synchronization.

Older Hosts returning 404 or 405 fall back to local service discovery through the Vault. The client can show a known local gateway but cannot infer installation, Sync or launch support from an absent service. Authorization failures never trigger this fallback.

## Embedded Web UI

When the Host advertises `canEmbed`, the Workbench attaches automatically to a running gateway, including one that requires separate model credentials. The visible page checks for a later launch after four seconds with a gradual backoff to thirty seconds. Focus and visibility restoration trigger an immediate check. Successful attachment, access errors and hidden destinations stop polling. A cached running observation is rechecked before reattaching. Stopped, unknown and unreachable gateways require an explicit start because Magpie Web can also serve the gateway. Missing installations and older Hosts retain recovery actions.

The installed interface fills the Stage up to safe area insets. The Host chooser, Sync, desktop launch and Connections share the shell’s single top bar. The overflow menu links to appearance and keyboard settings. With a phone’s virtual keyboard only the appearance action remains, so it appears directly. When a local operator can both embed and launch the desktop app, the page exposes that action in the same bar before and after attachment. The toolbar shares the page’s authorization scope and observation without another probe. Connections uses a shared popover or mobile bottom sheet. Outside taps reach the Workbench while the popover is open, including taps over the isolated document.

1. The SDK sends an empty object to `POST /api/magpie/web`. This route and each subsequent request require writable credential administration access. Paired administrators need full scope and matching Host identity and data epoch. Agent tokens cannot use either route.
2. The Host resolves and verifies its own CLI and invokes `magpie web --addr 127.0.0.1:0 --no-open`. It accepts only a recognized loopback announcement, including one from an existing service. It exchanges the login link for the expected cookie locally and refuses redirects on subsequent requests.
3. The Host shares one Web instance and one compressed bundle of that version's document, initial modules, styles and asset manifest. It reads the boot preferences afresh on each open. The SDK receives a disposable instance ID, the bundle and the boot script. The ID grants no authority. The Host drops idle sessions after two minutes and stops only the child it launched on expiry or shutdown.
4. The Workbench creates an opaque `allow-scripts` frame using the shared sandbox adapter. A private MessageChannel starts only after the parent checks the frame window, opaque origin and random channel. The frame loads local blob resources under a restrictive content security policy. Browser storage is temporary and isolated per mount.
5. The SDK forwards bounded native requests through `POST /api/magpie/web/request` with no automatic write retry. Only relative API, icon and language paths are accepted for regular requests. Deferred scripts and styles use a separate read-only request flag. The Host checks each exact versioned path against the running installation's manifest and styles referenced by its scripts. The Host supplies the native cookie and forwards selected response metadata. Treat form bodies and native responses as sensitive in transit. They stay out of persisted projections and diagnostic messages.
6. Opening Connections rechecks the Host observation while retaining the embedded view. Changing Hosts or losing the selected connection destroys the frame and cancels outstanding requests. Expired sessions offer an explicit retry. Desktop-only actions remain available through the separate native handoff where supported.

## Native Sync setup

The toolbar and Connections use one session-only action bound to the current frame. For a target with Sync off, the chooser shows other live administrator Hosts and their cached observations. A source must support embedding, have a running gateway and report a successful sync. A model API key requirement does not prevent Web administration. Manual setup stays available. An already configured target opens native management directly.

After the user chooses **Use setup**, the Workbench checks both observations afresh and verifies the selected clients, Host identities and grants throughout the request. It opens the source Web session through the existing SDK and requests Magpie's **Copy setup** envelope from `api/davsync/setup-text`. Only the selected target frame receives the bounded `magpie-sync:` text. The Workbench never puts the envelope on the system clipboard, in persisted state or in diagnostics. Cancelling the chooser or switching Hosts aborts outstanding reads.

The sandbox navigates to the installed Sync editor and waits for its asynchronous settings and Sync reads. It requests focus after opening the editor so the native focus refresh preserves the form. An in-memory paste event hands the envelope to Magpie's own listener. The native page handles the passphrase, provider sign-in, category selection, preview, save and conflict review. The adapter leaves drafts intact and reports unavailable or incompatible native controls. Native mutations refresh the Host observation without replacing the page. No Host endpoint, persisted schema or automatic write retry is added.

## Ramulus Account and background operation

The chooser combines authorized sources with unpaired entries from the current account directory. **Connect** uses the normal Cloud claim with its full Host grant, including admin. An offline entry offers a read-only check. The binding must match the selected Host ID, public key and data epoch. A login or directory identity change invalidates the account selection. Paired Hosts remain subject to their own grants independently of sign-out. The account stores no Magpie setup, login item or passphrase.

For automatic Sync, the Host projects the role from `status --json` and reads `magpie autostart` and the supported platform's `magpie daemon status`. Only recognized states reach the client. The Workbench offers the installed app's login item on a local desktop when the item is off and no service is installed. The action is available in Connections and briefly offered after automatic Sync is enabled. Withdrawing the action or switching Hosts dismisses its prompt. A user click rechecks both states, sends one native `api/settings/login` request through the active session and refreshes the observation even on a lost reply. The OS may require approval. The login item takes effect on the next login. Opening the app keeps the gateway available for the current session. The operator runs service commands on the selected computer.

## Native handoff

`POST /api/magpie/handoff` accepts only a `surface` of `magpie` or `sync`. The Host enforces operator access, rechecks availability and starts the verified executable without arguments in a graphical session. Concurrent requests share the same launch. No browser login link, arbitrary URL, path or command can be submitted. The SDK disables automatic retries.

The result distinguishes requested, unavailable and unknown. A spawn acknowledgement says nothing about window focus or which page opened. For Sync, show **Settings → Sync and backup**. For native remote providers, point to **Providers → Add provider → Remote Magpie**. The platform's external-link handler opens public setup and download pages. Installation, sharing, immediate sync, conflict repair and updates remain explicit actions in Magpie.

## Direct gateway and Agent bindings

The optional direct path creates a `custom_gateway` credential for provider `magpie` in the chosen Host's SecretVault. The wizard requires a separate gateway key and a remote HTTP(S) origin or API root. It normalizes the base to `/v1`, rejects embedded credentials, query strings, fragments, arbitrary paths and local key sentinels, and warns about plain HTTP. A disappearing target blocks submission. An explicit Host choice must never redirect a write to the default Host.

Verification uses the existing model endpoint without following redirects. The Host withholds upstream error bodies and suppresses echoed keys in model IDs. Rejected keys keep the dialog open for correction. Inconclusive tests retain the credential with a visible unverified state. The overview projects only display fields from the selected Host's existing Vault snapshot. Editing, testing, removing and binding reuse Accounts and bindings.

Binding precedence stays unchanged. The Host and adapters preserve `auto/` and `group/` routing prefixes when matching native model aliases. A bare model can share the group's name while following a different policy. Generic compatible executors can consume a remote endpoint. Kilo, Factory Droid and MiniMax Code require a loopback Magpie gateway in their dedicated ACP integrations. They can still use a local Magpie configured with a Remote Magpie provider. A failure never switches to a different Host or credential automatically.
