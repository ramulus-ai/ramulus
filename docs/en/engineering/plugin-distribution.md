[简体中文](../../zh-CN/engineering/plugin-distribution.md) · [Plugin architecture](../architecture/plugins.md) · [Releases](releases.md) · [Verification](verification.md)

# Community plugin distribution and review

**Proposal, policy review dated 2026-12-26.** The goal is to distribute the widest useful set of Ramulus extensions that each channel can support. This is a plan for engineering and review. No channel has approved this proposal. Recheck the applicable agreement, current policy, product category and region for each submission.

## Local use and GitHub distribution

The default path is a local draft. A user can create, try, keep, edit, export and restore a tool without a GitHub account. A transfer carries only the reviewed source revision. The receiving Host checks the files, builds a private copy and asks for its own permissions.

| Source | How to use it | What changes on refresh |
| --- | --- | --- |
| Local file or folder | Use one TS or TSX file, or a directory with one `plugin.ts` or `plugin.tsx` at its root. | Replace a complete revision against the expected base. A conflict leaves the saved revision intact. |
| Recommended plugins | Browse the snapshot from the separate `ramulus-ai/community-plugins` repository. Try a copy as a draft. | The Host refreshes metadata independently from downloading a selected bundle. Installation and upgrades need a separate decision. |
| Independent author | Paste a public GitHub file or folder link with a full 40-character commit. Inspect the target before fetching. | The Host reads the specified tree anonymously, verifies blobs and rejects redirects, changed ownership and partial results. This action does not list the plugin. |
| Personal sync | Open sync explicitly, use the local `gh` account and select an owned private repository. Confirm creation of `ramulus-plugins` if needed. Choose which drafts participate. | Review file changes before pushing, pulling or restoring history. A moved branch or an uncertain write requires reconciliation. Disconnect locally even when offline. |
| Organization | Start a qualified source Host with `--plugin-directory=/absolute/config.json` after any connector option. Provide `sourceId`, `name` and an absolute read-only `root`. | The Host checks the selected files again before import. A changed directory requires another review. This path carries no personal GitHub credentials. |

Each source uses the [same limits](../../../packages/core/src/plugins/source-files.ts). Count helpers, examples, vendored dependencies and locks toward the 32 files, 256 KiB per file and 2 MiB of UTF-8 source. A transferable bundle is limited to 5 MiB. Keep secrets, symlinks, generated output and install scripts out. A directory entry never grants [system access](../architecture/plugins.md#trusted-host-tools).

## Community contributions and updates

The product checkout owns the SDK, compiler, verification and import logic. The separate community repository owns examples, `catalog.json`, contributor notices and the publication workflow. The current seed is an offline snapshot. Public refresh requires a repository with verified owner and repository IDs and a matching reviewed product pin.

1. Authors fork the community repository, add a file or folder under `plugins/`, supply license and attribution and submit a pull request. Include a synthetic example, inputs, effects and failure behavior. Flag all system access.
2. Pin the repository variable `RAMULUS_VALIDATOR_COMMIT` to a reviewed 40-character product commit. The workflow fails when this variable is missing or follows a branch name. A credential-free validation job checks paths, compiler output and deterministic snapshots. It never installs submitted dependencies or runs author code. Maintainers review changes to source, licenses, effects and workflows.
3. A protected `main` push builds the verified snapshot. Only the publication job can advance `dist`. It checks the source head and revision and commits the index and bundles together. Revert by publishing a newly reviewed higher revision.
   The minimal credential-free validation and protected publication workflow is available as [`community-plugins-workflow.yml`](../../assets/community-plugins-workflow.yml). Copy it into the separate community repository as `.github/workflows/plugin-registry.yml` and pin `RAMULUS_VALIDATOR_COMMIT` to a reviewed Ramulus commit.
4. The [Host reader](../../../apps/host/src/plugins/registry.ts) verifies the pinned seed, refreshes an eligible index with an ETag and a six-hour cache, and fetches selected content by digest. It rejects a lower revision or different bytes under the same revision. An unavailable network leaves the last verified snapshot accessible. A removed listing stops new discovery. Inform affected users of security issues separately. A private installation may be offline.
5. For offline distribution run `node apps/host/src/plugins/build-registry.ts <community-checkout> <new-directory>` in the product checkout. Review the resulting digest against the product pin. Use `pnpm plugins:snapshot <new-directory> --root=<registry-root>` to validate and install the snapshot. The command derives the digest from `registry.json`; `--pin=<sha256>` can require an exact value. The Host opens only the digest pinned by its qualified source entry, so installing a sibling snapshot never silently changes the active catalog. Rebuilding a local snapshot cannot silently enable online refresh.

## Select an experience for the installed build

A plugin can expose several named actions. Each has one handler and explicit requirements. The build sets the maximum capabilities for its distribution channel. The Host further narrows them per session and per action.

1. Identify the **distribution channel** from trusted build configuration. Stable, Beta and Nightly identify release tracks. They cannot establish where a binary was distributed. Compile out unsupported loaders, bridges and update paths. Remote configuration may narrow the reviewed feature set, never expand it.
2. Intersect the entry's requirements with the build, region, approved listing, Host isolation and API support, client components and current grants. Verify identity, version, digest and revocation independently at the Host. Repeat enforcement on deep links, offline imports, Agent and CLI requests, sync, refresh and rollback.
3. Select a permitted entry that completes the task. A compatible chart can become a list. A request to sign a release cannot become an unconfirmed shell command. If a required capability is missing, state which operation is unavailable and preserve the user's draft. An unknown build gets the built-in experience without third-party execution.
4. Expose the result before install. Show the actual target Host and Workspace, online requirement, data recipients, permissions, restricted features and available fallback. An installation on one Host does not grant a phone or another Host access to its data.

## Channel matrix

These are proposed launch choices. The current [release tracks](releases.md) and the two potential desktop stores have different engineering and review requirements.

| Channel | Initial experience | Boundary to verify |
| --- | --- | --- |
| iOS and iPadOS App Store | Built-in rendering, scoped project actions on the user's Host, sample previews. Offer only reviewed entries after the requirements below are met. | No downloaded community script in the main client, no privileged native bridge. Separately assess any software directory, private executable drafts and remote functionality. |
| TestFlight | Exercise the intended App Store scope with reviewer-accessible fixtures | Apply the same review rules. Do not use beta distribution to unlock a hidden runtime. |
| Google Play | Portable components and Host actions. Evaluate interpreted views separately before expanding the catalog. | Exclude self-update, external executable downloads, untrusted native WebView bridges and autonomous device control. |
| Direct Android APK | Same portable baseline. Consider an isolated Web view after platform and security review. | Prove separation from the Play build. A plugin cannot request package installation or reuse the official patch loader. |
| Mac App Store, if targeted | Start with built-in workflows and scoped display of authorized data | Keep the community software storefront, installer and local code downloads out of this build. Resolve the actual Host dependency and remote features with Apple. |
| Microsoft Store, if targeted | Consent-based extensions within the advertised product purpose. Start with portable entries. | Disclose required external software. Exclude unsupported drivers, services, secondary installers and fundamental changes of purpose. |
| Direct macOS, Windows and Linux distributions | Portable entries, isolated Host logic and optional rich views. An operator may connect trusted programs separately. | Preserve OS packaging, signing, consent and sandbox requirements. Never deliver an extension as a privileged application update. |
| Web and PWA | Portable view with capability checks. Optional isolated Web content on an unprivileged origin. | Keep session credentials out of community content. Handle cached shells, offline clients and old view protocols. |
| Standalone Host and CLI | Typed actions and text results with explicit Host selection | No renderer dependency. Enforce the same grants, isolation, receipts and revocation. Never force a client to display a restricted entry. |

### Apple review

- [App Review Guidelines 2.2, 2.5.2 and 4.7](https://developer.apple.com/app-store/review/guidelines/) and [Developer Program License Agreement 3.3.1 B–D](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/) cover beta distribution, downloaded code, plugins and additional functionality. A remote Host, a JSON format or an editable source file gives no automatic exemption. Keep the core Workbench useful on its own. Treat creator content under 1.2.1 only when it stays within the existing structured experience.
- For software offered under 4.7, maintain a complete index, metadata and working Universal Links for each offering. Enforce age restrictions based on declared or verified age, identify content above the app rating and keep reporting, blocking and moderation available. Resolve any scope question about private executable drafts before exposing them. Never publish a private draft just to index it.
- Under 4.7.2, exposing native platform APIs or technology requires prior Apple permission. Under 4.7.3, obtain explicit user consent for each instance of sharing data or privacy permissions with an individual plugin. A blanket account grant cannot stand in for this. Explain personal data transfers to third parties, including AI providers, and obtain explicit permission under 5.1.2(i).
- Assess the [remote desktop conditions in 4.2.7](https://developer.apple.com/app-store/review/guidelines/#minimum-functionality) if mirroring specific software or services. They address ownership, LAN access, rendering, account management and store-like experiences. Keep plugin discovery out of Computer mirroring. Seek review of the actual Workbench flows before assuming they qualify. The Mac App Store has additional restrictions under 2.4.5 and the license agreement's 3.3.1 D.

### Google Play and Microsoft Store review

- [Google Play device and network abuse](https://support.google.com/googleplay/android-developer/answer/16559646?hl=en) limits external executable downloads such as DEX, JAR and native libraries. The interpreter exception still requires policy compliance. Keep community content away from [native WebView bridges](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges). Do not give general Agents autonomous Android control through [AccessibilityService](https://support.google.com/googleplay/android-developer/answer/10964491?hl=en).
- Require acceptance of content rules before community creation or upload. Support in-app reports for users, content and generated results, blocking and ongoing moderation. Cover unexpected sensitive data access with prominent disclosure and consent. Review [user-generated content](https://support.google.com/googleplay/android-developer/answer/9876937?hl=en), [AI-generated content](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en) and [user data](https://support.google.com/googleplay/android-developer/answer/10144311).
- [Microsoft Store policies 10.1.5, 10.2.2 and 10.2.4](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies) allow qualifying extensions with consent, constrain dynamic changes of purpose and require disclosure of dependencies needed for core functionality at the start of the description. Review the standalone storefront rules separately if the primary purpose changes.
- Start with free community distribution. Review Apple 3.1 and [Google Play payments](https://support.google.com/googleplay/android-developer/answer/9858738?hl=en) by region before introducing paid functionality.

## Restricted builds

Keep the default store experience to built-in functionality until the actual feature set has been reviewed. Exclude the private source launcher, Bun installer, third-party authoring and synchronization routes from restricted artifacts. Never infer trust from a query parameter or a paired Host. Inspect the actual binary, web resources, permissions, update paths and network activity before expanding a channel.

## Required changes and release evidence

1. **Channel enforcement.** Extend the existing [desktop build checks](../../../apps/desktop/src/main/index.ts) and [Android build distinction](../../../apps/mobile/android/app/build.gradle) to plugin eligibility. The [mobile updater](../../../apps/mobile/src/mobile-updates.ts) can produce both Play and direct APK targets. Verify the Play artifact cannot fall through to APK download when the store URL is missing, opening fails or the user retries. Check the [native registration](../../../apps/mobile/android/app/src/main/java/dev/ramulus/mobile/MainActivity.java) as well as UI visibility. Keep registry keys and delivery separate from [application updates](releases.md).
2. **Links.** Check that restricted builds cannot import source through deep links. If a channel later offers per-item links, verify domain associations, cold and warm starts and a web fallback before releasing them.
3. **Review materials.** Provide test access, an accessible sample Host or equivalent demo mode, data and execution diagrams, concrete notes for each enabled feature, a list of dependencies, age ratings, privacy disclosures, moderation contacts and recovery instructions. Show a refused grant and a missing Host. Expose all intended behavior to reviewers.
4. **Prove both paths.** For every claimed channel, exercise creation, preview, installation, use, updates, withdrawal and removal on the actual build. Attempt a disallowed entry through the catalog, direct link, file import and an older connected Host. Check unsupported operations produce no code execution or side effect. Combine these results with the [product acceptance tiers](verification.md). Record tested versions and any untested cases.
5. **Expand by evidence.** Qualify each distribution independently. Keep unavailable executors off and preserve built-in workflows and recovery.

## Open questions

- Which proposed offerings will reviewers classify as plugins, creator content or remote desktop functionality? Which can each submitted build expose?
- Who owns the moderation queue, response targets, age decisions, appeals and emergency revocation before the first public listing?
- Which grants may persist on each channel, how long can signed status remain valid offline and which operations need a fresh decision every time?
