# Open-source team collaboration

[简体中文](../../zh-CN/architecture/teams.md) · [Protocol and acceptance](team-protocol.md) · [Architecture](../../../ARCHITECTURE.md) · [Documentation](../index.md)

**One team, multiple members and Hosts, one access table.** Administrators grant access per member and Host. Members connect with their own devices to view files and join conversations in shared Workspaces. Team and personal tabs share the Workbench. Personal pairings grant no team access.

The Teams page is available in the Nightly Workbench. It defaults to the Ramulus Cloud account for team management. This requires deployed team endpoints. Small teams can also [run their own service](team-protocol.md#running-the-preview). Share only with members who trust the same execution environment. Sharing starts off.

## Who controls access

| Participant | Responsibility |
| --- | --- |
| Team service | Store members, device public keys, the Host directory and grant records. Sign a separate access policy for each Host |
| Host | Confirm enrollment, select Workspaces and set an access ceiling. Verify devices, signatures and each operation. Keep files, team conversations and run history local |
| Member device | Store its own device key and authorized Host addresses. Verify the target Host before connecting directly and sending requests as the member |

**Effective access is the intersection of the team grant, local sharing selection and ceiling, and device status.** Administrators manage grants and need explicit grants to use Workspaces themselves. The team service records changes. The last administrator must transfer the role before leaving.

| Access | Allowed actions on this Host |
| --- | --- |
| None, the default | Connections are denied. Regular members cannot see the Host. Administrators can manage enrollment |
| Read | View shared Workspaces, text files, team conversations and run progress |
| Collaborate | All read actions, plus starting conversations, sending messages and attachments, saving existing text files when enabled, editing and withdrawing one's own queued messages, and handling one's own runs and approvals |

Each Host joins one team at a time. Authorized members see the same set of Workspaces and team history, including conversations from before they joined. Personal space, unselected Workspaces, other Worktrees and private conversations stay private. A replaced folder requires local review and selection again.

## Working together

1. Sign in to Ramulus under **Settings → Teams**. An existing login loads teams automatically. Create a team or enter a single-use invitation bound to your account. Self-hosted teams have a separate sign-in under the disclosure. Members start without Host access.
2. Administrators can request a Host from their signed-in account or start directly on the machine. On the target Host, check the team, select Workspaces and confirm the connection paths and access ceiling. Assign access in the member table, including your own.
3. Members can register this device and open a granted Host in one action. Reopen it from the Workbench sidebar or mobile conversation list. Shared Workspaces and conversations appear in the same tree. Tabs, splits and the Files inspector work there. The header shows effective access. Readers can browse files and conversations.
4. Conversation rows show the creator’s avatar. Member names and avatars stay above each message bubble, including your own. The first message identifies the creator. As in a personal conversation, Agent replies start with the text, followed by the current activity or available actions. Hover over a message, focus its actions or tap the bubble on a touchscreen to see the time. When the initiator differs from the author, both names appear. The Host records attribution from verified identities. Workspaces without creator records stay unattributed.
5. Each conversation runs one turn at a time. Other messages queue in arrival order. Only the initiator with current collaboration access can answer approvals or stop that turn. Runs can continue after the member closes the page while authorization remains valid.

## Disconnection and revocation

The authority runs separately from shared Hosts. Self-hosted deployments use SQLite and can choose local accounts or a compatible cloud account verifier. File reads, messages and approvals go directly to the Host. The authority needs no conversations or files. Model calls remain subject to the executor and provider's data policies.

- **During normal operation**, Hosts refresh every 5 minutes. Changes wake waiting Hosts earlier. The UI distinguishes pending and synced changes.
- **While the authority is offline**, previously bound devices can reconnect to running Hosts at known addresses. A policy lasts at most 15 minutes from issuance. First binding and Host cold starts require online verification.
- **While a Host is unreachable**, the current view can retain displayed content and drafts until authorization expires. Members confirm sending after reconnect. Switching or closing tabs keeps the connection in that window. Disconnecting from the Host menu, closing the window or losing access clears the view and drafts.
- **When the Host receives a revocation, sharing pauses or access expires**, the Host denies affected access, interrupts queued messages and requests cancellation. Unconfirmed stops show an unknown outcome. Revocation cannot recall downloads or reverse completed external actions. Revoke personal pairings separately.

## Security boundaries

Only the authority holds the policy signing key. One Host's machine identity cannot grant access to other Hosts. Whoever controls a Host can access its local data. A compromised authority could forge grants within the locally approved scope. The local administrator can pause or unlink while offline.

Collaborators can use Agents to edit files and execute code. Access defaults to read-only until an operator provides a [restricted execution environment](team-protocol.md#restricted-execution). Share dedicated Workspaces and isolate personal credentials, management ports and signing keys. Read-only file filters cannot detect all sensitive content. Mutually untrusted members need separate environments.

The preview reuses the account directory and the SDK’s automatic selection across approved HTTPS routes, including Tailscale HTTPS. Loopback is for local tests. Team Relay and richer member profiles remain future work. See [deployment, interfaces and acceptance scope](team-protocol.md).
