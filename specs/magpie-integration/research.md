# Research Notes for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Technical design](./design.md) · [Product specification](./spec.md) · [Tasks](./tasks.md) · [Verification](./verification.md) · [Rollout](./rollout.md)

## Research boundary

The important distinction is between Magpie native Sync and Remote Magpie.

- Native Sync keeps selected Magpie setup aligned across multiple Magpie installations through user-owned storage.
- Remote Magpie lets one Magpie gateway serve other computers.

Ramulus should use both native capabilities at their natural boundary and keep its own integration small.

## Official Magpie capabilities

The inspected Magpie release was `0.1.8119`. The upstream CLI source at `f097a0e69` and the [Sync](https://usemagpie.ai/docs/sync) and [Remote Magpie](https://usemagpie.ai/docs/remote) guides informed these decisions.

| Surface | Observation | Integration |
| --- | --- | --- |
| `status --json` | A stopped gateway can still return valid JSON | Require a boolean running flag. Keep only a loopback origin. |
| `healthcheck` | Success can have empty stdout | Use the process result. Interpret only recognizable gateway authorization errors. |
| `webdav` without arguments | The CLI routes storage-specific displays through the same `syncShow` function in `internal/cli/webdav_cli.go` | Read once and recognize the reported provider. Never probe each storage service. |
| `sync` | Refreshes the model catalog | Excluded from configuration sync. |
| Native application with no arguments | Opens the application's default surface on supported installations | Show Settings → Sync and backup or Providers → Add provider → Remote Magpie. |
| `web --addr 127.0.0.1:0 --no-open` | Starts a loopback Web UI or reports a service that already serves it. It can also start the gateway. | Embed the installed UI. Require an explicit action for a stopped gateway. |
| Authenticated Web link | The CLI announces a management key. A 303 response sets a port-specific cookie. | Only the Host performs this exchange. Keep the link, management key and cookie out of the frame, logs and persistent state. |

A separately launched `magpie web` with an ephemeral login key can serve the existing gateway while the Host runs its own private management page. In 0.1.8119, `magpie web link` cannot recover the per-run key later. The Host relies on the native CLI announcement and never reads other processes’ output or credentials.

The adapter recognizes WebDAV, S3, Azure Blob, GitHub and Google Drive labels. Support varies across versions. Unexpected output produces an unknown observation. Provider names in fixtures demonstrate parser coverage only.

## Native Sync boundary

Native Sync is the right mechanism when several computers should share Magpie configuration. It carries the selected Magpie setup according to the user's sync policy and passphrase. Ramulus should not create another sync service, duplicate the sync store or ask for the passphrase.

A Ramulus Host can therefore observe a local Magpie whose providers, settings, model picks, groups or Library came from native Sync. Users configure Sync through Magpie's embedded forms. The authenticated transport carries the form data transiently. Agent launches consume the local gateway through the existing adapters.

With Magpie `0.1.8283`, the installed Web UI offers **Copy setup**. Its `api/davsync/setup-text` response contains a passphrase-sealed envelope with the storage location, applicable storage credentials and sync choices. The user enters the same passphrase in the receiving editor. Some providers can require separate authorization. The Workbench passes the envelope to the editor's paste handler in memory and never reads or writes the system clipboard. These internal UI bindings can change across releases. Manual setup remains available in Magpie.

Scheduled sync needs a running gateway. A Host-owned Web process can supply it temporarily, but the Host reclaims that process after two idle minutes or on shutdown. Keep the independent Magpie application or service running for unattended use. The Workbench does not register a daemon or change login settings.

Magpie 0.1.8283 hides **Open at login** in its browser layout. Its native settings endpoint still handles the action and the read-only `magpie autostart` command reflects the OS record. macOS may require approval even when the record exists. `magpie daemon install` starts a user service on macOS or Linux and rejects a competing login item. A daemon status report can contain a private Web link. The Host retains only status labels.

The Ramulus Account directory discovers owner Hosts. The platform already supports a separately confirmed device connection. Account preference sync has no Magpie setup namespace. Importing directly from a Host requires a reachable source. Routine sync subsequently uses Magpie's selected storage independently of Ramulus Account availability.

## Remote Magpie boundary

When the other machine runs Magpie, add the shared gateway as its Remote Magpie provider. The receiving Magpie still owns that machine’s Agent wiring. Direct Ramulus connections are a separate option for compatible executors, including on Hosts without Magpie.

The shared Magpie exposes a gateway endpoint and a user-created gateway key. Ramulus can reuse its existing custom gateway credential path for this fallback. Ramulus does not enable sharing, create a key, change key permissions or call the remote management API.

## Multi-Host scenarios

| Scenario | Ramulus behavior |
| --- | --- |
| Host A and Host B each run Magpie with the same native Sync | Each Host observes its local Magpie. Magpie handles setup consistency. |
| Host A runs Magpie and Host B has no Magpie | Host B can use a direct Remote Magpie credential or receive installation guidance. |
| Host A and Host B each run different Magpie setups | Each Host keeps its own local state and bindings. |
| Several Hosts use one shared Remote Magpie | Each Host stores its own credential reference and uses the same remote gateway without global Ramulus synchronization. |
| A local Magpie uses Remote Magpie upstream | Ramulus sees the local Magpie. Magpie owns the upstream remote relationship. |

## Native UI decision

| Option | Decision | Reason |
| --- | --- | --- |
| Rebuild Magpie Sync pages | Reject | Duplicates Sync ownership and passphrase handling |
| Read and decrypt Magpie Sync files | Reject | Creates a second secret and conflict boundary |
| Embed the installed Web UI | Primary | The user can manage native Sync and Remote Magpie directly in the Workbench |
| Show Sync status and request an application launch | Fallback | Keeps recovery and desktop-only actions available |
| Implement a Ramulus Sync service | Reject | Adds another multi-machine system |
| Rebuild Remote Magpie administration | Reject | Magpie already owns sharing, keys and permissions |
| Reuse the existing custom gateway path | Choose | Supports Hosts without local Magpie with minimal coupling |

## Compatibility limits

The inspected Web UI uses an import map, boot preferences, local modules and relative requests. Future versions can change those conventions. Unsupported versions should offer recovery instead of loading an unauthenticated page. Popup windows, OS file operations and third-party plugins can require the desktop application. No portable deep link to Sync settings has been verified. A desktop launch acknowledgement confirms process creation only.
