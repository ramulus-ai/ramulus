[简体中文](../../zh-CN/engineering/plugin-distribution.md) · [Plugin architecture](../architecture/plugins.md) · [Releases](releases.md) · [Verification](verification.md)

# Community plugin distribution and review

**Proposal, policy review dated 2026-12-26.** The goal is to distribute the widest useful set of Ramulus extensions that each channel can support. This is a plan for engineering and review. No channel has approved this proposal. Recheck the applicable agreement, current policy, product category and region for each submission.

## Nightly experiment

Nightly enables experimental TypeScript plugins on the following direct builds. Stable, Beta and store clients omit the destination. Stable and Beta Hosts disable the plugin API, commands, events and Agent guide. Nightly Hosts keep the built-in change ranking available. The direct Android Nightly APK can also display read-only panels explicitly shared by the local Host operator. The table lists packaging targets. Native acceptance and release evidence are tracked separately for each target.

| Host platform | Nightly Desktop | Standalone Nightly Host |
| --- | --- | --- |
| macOS, Apple silicon or Intel | Yes | Yes |
| Windows x64 | Yes | Yes |
| Linux x64, glibc | Yes | Yes, including portable |
| Linux ARM64, glibc | No Desktop package | Yes, including portable |

**Desktop.** Open **Plugins**, create a draft from a template or with an Agent, preview the sample and review permissions before installing. Electron manages the Host. The bundled Host and compatible Host patches managed by Desktop use the app’s plugin executables. For a read-only organization directory, save the fields below in `plugin-directory.json` in the Nightly profile (default `~/.ramulus-nightly`) and restart.

**Standalone.** Run `node start.mjs` in the unpacked Host directory. In a second terminal run `node start.mjs pair` and open **Plugins** in the paired same-origin browser. On portable Linux use `./ramulus-host-nightly` in place of `node start.mjs`. Foreground and supervised starts enable authoring after the first successful check. The [launcher guide](../../../scripts/npm/host/README.md#nightly-experiment) covers diagnostics and connector options.

Both packages include TypeScript, QuickJS/Wasm and dedicated Node 24.22.2 and Bun 1.4.2 executables in `host/plugin-runtime/` (`node.exe` and `bun.exe` on Windows). The Host starts without downloading a plugin runtime or searching for a system or cached Bun. Community browsing starts from the pinned index. Fetching a selected community source still needs a network connection.

Both request `github`, `providers` and `bun` by default. Accounts, personal GitHub sync and external actions still need separate setup or approval. A `host.full` tool can act as the Host’s OS user. Only the local operator can trust a version in an execution workspace and grant each Agent access to named tools. Tools in a trust group share a Bun process.

**Direct Android Nightly.** Pair a device with read access to a workspace. On the Host, open the installed plugin’s details, select **Share with devices** and confirm the device and workspace. In that workspace on the phone, choose **More → Plugins**. Opening a shared panel runs its approved `open` action once on the Host. The phone receives a read-only result. Only the built-in ranking has interactive controls. The phone cannot install plugins, edit source or use Bun.

Turn off the device switch to withdraw the share. A new installation generation, a safe mode cycle or a new pairing requires a fresh decision. Older plugin-capable Hosts and ranking-only clients keep the built-in ranking. A Host without plugin support offers no plugin actions. See [paired panels](../architecture/plugins.md#paired-read-only-panels) for the access checks.

### Runtime checks and recovery

The build checks native architecture, executable digests, versions and licenses. The first script request verifies the launcher, probes restrictions and compiles and runs a fixed sample. Ordinary plugin code runs in QuickJS/Wasm. The trusted compiler and guest launcher use restricted Node processes.

- **macOS** verifies upstream signatures and uses `sandbox-exec`. A separate probe checks that the OS denies file metadata reads outside the allowed paths, process creation and loopback listening.
- **Windows and Linux** verify the pinned Node digest, clear the worker environment, restrict modules and use Node permissions. The probe checks filesystem and process restrictions and blocks network module imports. Node permissions alone do not isolate sockets. The untrusted code boundary is QuickJS/Wasm.

Run `node start.mjs doctor --plugin-scripts` to inspect the standalone checks and `node start.mjs plugin-bun` to inspect the bundled Bun. A script check failure preserves drafts and built-ins. A Bun-only failure leaves ordinary scripts usable. For damaged or missing runtime files, reinstall the matching Nightly package, preserve the profile and restart the Host. Nightly rejects Bun import and download commands. To launch a standalone Host temporarily with only built-ins, use `node start.mjs serve --no-plugin-scripts`. Restart normally on the same profile to resume.

## Local use and GitHub distribution

The default path is a local draft. A user can create, try, keep, edit, export and restore a tool without a GitHub account. A transfer carries only the reviewed source revision. The receiving Host checks the files, builds a private copy and asks for its own permissions.

| Source | How to use it | What changes on refresh |
| --- | --- | --- |
| Local file or folder | Choose a TS or TSX file, a Ramulus source ZIP or JSON bundle, or a folder with one `plugin.ts` or `plugin.tsx` at its root. | Replace a complete revision against the expected base. A conflict leaves the saved revision intact. |
| Recommended plugins | Browse the snapshot from the separate `ramulus-ai/community-plugins` repository. Try a copy as a draft. | The Host refreshes metadata independently from downloading a selected bundle. Installation and upgrades need a separate decision. |
| Independent author | Paste a public GitHub file or folder link with a full 40-character commit. Inspect the target before fetching. | The Host reads the specified tree anonymously, verifies blobs and rejects redirects, changed ownership and partial results. This action does not list the plugin. |
| Personal sync | Open sync explicitly, use the local `gh` account and select an owned private repository. Confirm creation of `ramulus-plugins` if needed. Choose which drafts participate. | Review file changes before pushing, pulling or restoring history. A moved branch or an uncertain write requires reconciliation. Disconnect locally even when offline. |
| Organization | Provide `sourceId`, `name` and an absolute read-only `root`. On a source or standalone Host, place `--plugin-directory=/absolute/config.json` after any connector option. On standalone, begin with `node start.mjs serve --plugin-scripts`. | The Host checks the selected files again before import. A changed directory requires another review. This path carries no personal GitHub credentials. |

Each source uses the [same limits](../../../packages/core/src/plugins/source-files.ts). Count helpers, examples, vendored dependencies and locks toward the 32 files, 256 KiB per file and 2 MiB of UTF-8 source. A transferable bundle is limited to 5 MiB. Keep secrets, symlinks, generated output and install scripts out. A directory entry never grants [system access](../architecture/plugins.md#trusted-host-tools).

### Export and share source

In **Plugins → Discover**, import a source ZIP or JSON bundle directly as a draft. Either can also be compared with a saved draft. Only the original uncompressed Ramulus source ZIP is accepted. Its filename can suggest a title. Use JSON to preserve the exact draft title. To edit the files, extract the ZIP into your own repository. Bring edits back by selecting the TS or TSX file or the source folder. A community submission ZIP includes catalog data and cannot be imported as a draft.

On desktop, **Save As** lets you select the destination and retry after cancellation or failure. The [CLI](../../../apps/cli/README.md#plugins) also accepts `plugin draft import --file example.zip --digest <sourceDigest> --confirm`. Use the full source digest from the export.

Export works offline and publishes nothing. Check every file for private content and confirm permission to redistribute the code and dependencies. To share independently, commit the approved source to your own public repository and share the file or folder link pinned to that commit. For [community review](#community-contributions-and-updates), use `--community` to prepare the submission and open a pull request in the community repository.

### Connect a private repository

Open **My drafts → Sync with GitHub** on the local Host. Missing GitHub CLI opens the native tool settings through the setup button. If sign-in is required, copy `gh auth login --hostname github.com --web` into a terminal on that Host, finish in the browser and retry. A network error leaves drafts available locally.

The picker prioritizes `ramulus-plugins`. Filter the repositories already loaded or show more. Connecting alone never uploads a file. Select up to eight drafts and check the file diff and repository audience before confirming an upload. Open a linked draft’s short commit ID to inspect its exact revision on GitHub.

If an existing private repository has no commits on its default branch, add a README on GitHub, then select that repository again. Connecting never initializes an existing repository.

To recover a deleted plugin, open **Restore from GitHub** and use **Older commits** to reach a revision before the deletion. Choose by time and short commit ID, review the source and restore it as a new draft. Paging keeps the original history snapshot. Choose **Back to latest** to see new pushes. If a history rewrite prevents verification, reopen the latest version and choose again. Existing drafts and installations stay intact.

When two selected drafts share an entry name, the preview gives the second copy a distinct repository path. Check the paths before confirming. Each linked copy keeps its own destination. A single-file draft keeps its original filename on this Host. A conflicting remote change requires review even when the local name matches.

Restoring a plugin creates a local draft with sync off. When restoring the current branch tip, you can edit the draft immediately and select it for sync later. The Host compares both copies to the restored version before offering an upload. A historical copy has no shared baseline. Stopping sync or disconnecting removes that baseline and leaves both copies in place.

## Local standalone Host

Build the private unpacked Host on macOS ARM64 with signed standalone Node 24.22.2. Use the repository toolchain, built workspace dependencies and the standalone Host’s pinned uv, ripgrep and jq. The bundler reads them from the build machine or `RAMULUS_STAGE_RUNTIMES_DIR`. Use a fresh output directory and match the Web and Host versions.

```sh
VITE_RAMULUS_PRIVATE_PLUGINS=1 VITE_RAMULUS_RELEASE_VERSION=0.0.1 VITE_RAMULUS_WEB_MODE=local pnpm --filter @ramulus/web build
pnpm plugins:snapshot --community
pnpm plugins:host --out /absolute/path/to/private-host
```

Skip the snapshot command for an index-only build on a clean checkout. An existing pinned snapshot is verified and included. Invalid snapshots fail the build. Move the entire output directory together. Keep the Host profile separate. Follow the [launcher instructions](../../../scripts/npm/host/README.md#local-plugin-build-on-apple-silicon) for diagnostics, startup and optional offline Bun installation. The compiler, type declarations and QuickJS/Wasm are staged from pinned local packages. Bun binaries, accounts, installed plugins and grants are never copied.

The private build uses the Node running the Host. Check the service executable as well as your terminal. Run `node start.mjs doctor --plugin-scripts` for diagnostics. The private build requires explicit connectors for Bun, model access and GitHub writes. It carries a private marker in both manifests. Release packaging rejects these files, including a prepared private runtime. This directory has no distribution signature or store approval.

## Local Mac app

For a local installation on a qualified Apple silicon Mac, run `pnpm --filter @ramulus/desktop package:local --private-plugins` from a development checkout with no release or distribution stamp. Use the standalone prerequisites above, the official Node distribution with its license, and the pinned, signed Bun 1.4.2 at `~/.bun/bin/bun`. Prepare the community snapshot before packaging if offline browsing is required. The default output is `apps/desktop/dist/mac-arm64/Ramulus Plugins.app`. This preview is for local use only.

Open the app directly. It starts a loopback Host on port 15323, keeps its data in `~/.ramulus-plugins` and leaves login items, protocol registration and updates to the regular installation. For isolated tests set `RAMULUS_PLUGINS_HOME` to a fresh absolute directory outside other installations. Keep the Host, Desktop and spaces folders inside it. The preview writes a separate `plugin-preview` profile marker. If an earlier test build marked the folder as `official`, preserve it and select a new folder. Never change the marker to bypass the check. Quit the entire preview app to end its supervised Host. Closing a window can leave the app running in the tray.

Open **Plugins → Discover** on the target Host to try a file or folder or browse community picks. To add a private catalog, put a `plugin-directory.json` with the organization fields above in the preview profile and restart. Missing or invalid configuration leaves local drafts usable. Each trusted version still requires a separate local decision. The app uses its own signed Node and Bun. Check that a missing Bun disables system tools, a failed isolation probe preserves built-ins and the ordinary packaging verifier rejects the preview resources.

### Check the Desktop client locally

Use `pnpm accept:env up --name plugin-desktop --mode desktop --plugin-scripts bun --json` in a qualified checkout. Add `--plugin-directory /absolute/path/to/directory.json` for an operator-owned catalog. The isolated Electron client connects to a separate Node Host. In **Plugins → Discover → Private directory**, choose a source and inspect the draft. Enable only the actions under test. System tools require separate local approval in each execution workspace. A paired browser has its own drafts under **Plugins → My drafts**. Where source import is available, use **Plugins → Discover**. It cannot see the operator directory or grant system trust. Revoke test grants and run `pnpm accept:env down --name plugin-desktop --keep-artifacts` when finished. Verify release artifacts separately.

## Community contributions and updates

The product checkout owns the SDK, compiler, verification and import logic. The separate community repository owns examples, `catalog.json`, contributor notices and the publication workflow. The Host includes a reviewed public index pinned to the repository and owner IDs and the index digest. Local snapshots without these IDs stay offline.

1. Authors fork the community repository, add a file or folder under `plugins/`, supply license and attribution and submit a pull request. Include a synthetic example, inputs, effects and failure behavior. Flag all system access.

   In **My drafts**, open a ready local draft and choose **Source and changes → File actions → Prepare a contribution**. For a first submission, enter a lowercase ID, summary, attribution and license. Review the saved revision, paths and access. The export contains only the plugin source and catalog metadata. The Workbench and [CLI](../../../apps/cli/README.md#plugins) do this locally. They do not upload code, modify the fork or create a PR.

   **Read catalog from GitHub** works before you have a fork. Only this choice requests the public index and the matching `catalog.json` at its source commit. The Host sends no account credentials or draft details. Check the abbreviated commit, expand the file list and review bundled code and any `host.full` access. Save a Git patch. A new entry changes the catalog and adds source. If the ID exists, choose a new ID or explicitly switch to an update. Select a published plugin to fetch just its verified source and preserve its credit and license. This does not install it. The CLI equivalent is `--published --file sample.patch`.

   Apply the patch in a clean fork of [the community repository](https://github.com/ramulus-ai/community-plugins/blob/main/CONTRIBUTING.md). Run `git apply --check ../sample.patch` before `git apply ../sample.patch`, then check `git status --short` and inspect new files too. Regenerate against the current fork if it has diverged. Include a deterministic example and explain each requested capability in your pull request. Publishing and granting access are separate decisions.

   To work offline on a new plugin, select the current `catalog.json` from your fork for a patch or a merged ZIP. Extract the merged ZIP into the same checkout after checking the catalog is still current. Inspect the diff for one new entry and either `plugins/<id>.ts[x]` or `plugins/<id>/`. A stale catalog could discard other authors' changes. Reselect the file if the fork moved. A ZIP made without a local catalog, including one prepared from GitHub, contains only a new entry alongside the source. Merge the contents of `catalog.entry.json` into the existing catalog and omit the fragment from your PR. Verify third-party notices and redistribution rights for every dependency.

   To update offline, choose **Update an existing plugin**. Select `catalog.json` and the plugin’s original file or entire folder under `plugins/` from the same clean fork. Review the original ID, attribution, license, action permissions and changed paths. Splitting a file into a folder removes the old file and adds the complete folder in one patch. Follow the [CLI example](../../../apps/cli/README.md#plugins) to check and apply it. Review new files too, then submit one community pull request. Regenerate if the original source or checkout changes. Review catalog metadata changes separately with maintainers.
2. Pin the repository variable `RAMULUS_VALIDATOR_COMMIT` to a reviewed 40-character product commit. The workflow fails when this variable is missing or follows a branch name. The validation job has read-only access to repository contents and disables credential persistence in both checkouts. It checks paths and compiles the plugin sources to build a deterministic snapshot. It never installs submitted dependencies or runs author code. Maintainers review changes to source, licenses, effects and workflows.

   Before accepting a new SDK capability, build the current catalog and a small example using that capability with the candidate validator. Compare the unchanged catalog against the published index and bundles at the same revision. Record the reviewed validator commit in the PR and verify it matches the workflow checkout. If the capability fails validation, keep the existing snapshot and update the pin after review. Keep the pin independent of the contributor's branch.
3. The [registry workflow](../../assets/community-plugins-workflow.yml) in the community repository runs from `.github/workflows/plugin-registry.yml`. A push to `main` that matches its path filters triggers validation. After validation succeeds, the publication job builds from the triggering commit, increments the registry revision and commits the index and bundles together on `dist`. To revert a change, publish a reviewed higher revision.

   Verify branch protection separately. On 2026-12-30, GitHub’s public API reported protection disabled on both `main` and `dist`. Before relying on enforced review, protect `main`, require validation for plugin changes and restrict updates to `dist` to the publisher.
4. The [Host reader](../../../apps/host/src/plugins/registry.ts) verifies the pinned seed, refreshes an eligible index with an ETag and a six-hour cache, and fetches selected content by digest. It rejects a lower revision or different bytes under the same revision. An unavailable network leaves the last verified snapshot accessible. A removed listing stops new discovery. Inform affected users of security issues separately. A private installation may be offline.
5. For a qualified source Host run `pnpm plugins:snapshot --community` before packaging or starting the Host. The [product pin](../../../apps/host/src/plugins/registry-release.ts) fixes the distribution commit, source commit, repository and owner IDs, revision and index digest. The installer downloads only those immutable objects, checks the package and every file and atomically installs a complete generation under `dist/plugin-registry/<digest>`. An offline build can instead take the reviewed directory with `pnpm plugins:snapshot <directory> --pin=<sha256> [--root=<registry-root>]`. The Host opens only the pinned generation. Keep source objects outside the product repository.
6. Opening the picker and searching use the local index. **Check GitHub** requests a manual refresh immediately, subject to rate limits. Automatic checks use the six-hour cache. With only the index, the source Host shows metadata and downloads the selected package on demand. **Bundled only** requires an installed snapshot. Removed entries stay hidden after restart. On Hosts configured with a private directory, the picker waits for an explicit community selection before reading the public catalog. Importing an author’s pinned link keeps its own origin, even when a recommended item has the same bytes.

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
| Direct Android APK | Nightly offers the built-in ranking and explicitly shared read-only panels. Stable and Beta hide Plugins. | Keep plugin code, source and installers out of the client. The direct updater grants no access to plugins. |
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

Every mobile build uses the restricted schema. The [shared build check](../../../apps/mobile/scripts/plugin-distribution.ts) permits the command names for selection, invocation, input, view release and cancellation. Only the direct Nightly APK can also use `plugin.invoke` to open a shared panel. The [Client SDK](../../../packages/client/src/store-plugin-views.ts) verifies the target and serialized payload and restricts inputs to the current ranking toggle. Play, App Store and TestFlight builds exclude the shared-panel request and hide Plugins.

For full builds and frontend patches, the shared-panel request requires `RAMULUS_DIRECT_APK=1`, both `RAMULUS_DISTRIBUTION` and `VITE_RAMULUS_DISTRIBUTION` set to `nightly`, and matching `RAMULUS_RELEASE_VERSION` and `VITE_RAMULUS_RELEASE_VERSION` values of the form `X.Y.Z-nightly.N`. These fields select the compiled client. The Host independently checks each device grant.

Vite scans compiled resources. The [package verifier](../../../apps/mobile/scripts/verify-package.mjs) compares Web code with the chosen build and scans Android manifests and DEX files. Pass `--nightly-version X.Y.Z-nightly.N` for a direct Nightly APK and `--store-apk` for a Play APK. On Apple builds it checks the app and Share Extension executables and their adjacent dynamic libraries, including Xcode debug libraries. These checks detect known markers. Test store and direct APK update paths separately on devices.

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
