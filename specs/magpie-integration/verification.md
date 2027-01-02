# Verification Matrix for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Technical design](./design.md) · [Tasks](./tasks.md) · [Research](./research.md) · [Rollout](./rollout.md)

The evidence below covers working-tree checks and isolated acceptance. The Host and Workbench exercise the production routes. Test credentials, test data and the WebDAV endpoint are disposable.

## Contract and security checks

| ID | Scenario | Observed behavior |
| --- | --- | --- |
| V01 | Local Magpie provider | Core compatibility and ACP tests retain local Magpie support. |
| V02 | CLI bounds | Missing executable, stopped gateway, unexpected output, silent health success, authorization failures, timeouts and concurrent requests are covered by Host tests. |
| V03 | Sync display | Fixtures cover off, configured, successful, failed, replacement and unknown output for recognized storage labels. |
| V04 | Redaction | Tests reject key-bearing gateway inputs and extra handoff fields. CLI paths, upstream error text and echoed key values stay out of the bridge response. |
| V05 | Direct credential | A test gateway rejected a bad key. The wizard stayed open. A valid second attempt succeeded on the selected Host and survived its restart. |
| V06 | Authorization | A paired full-scope admin can open the embedded Web UI. Two isolated Hosts each rejected ordinary device and Agent requests, wrong epochs, custom addresses, expired IDs, invalid paths and paired desktop launches. |
| V07 | Storage | Schema and migration files are unchanged. The existing Host resource cache stores redacted observations in memory only. |

## Native Magpie and multi-Host checks

| ID | Scenario | Observed behavior |
| --- | --- | --- |
| V08 | Installed Magpie | A read-only probe of version 0.1.8119 returned a healthy loopback gateway and Sync off. No configuration changed. |
| V09 | Native Sync | Two independent portable 0.1.8119 app bundles ran on one macOS computer. A disposable marker appeared only on the first instance before native WebDAV sync and on both afterwards. A loopback test server held the opaque payload in memory. |
| V10 | Replacement record | Both native sync commands succeeded. The second instance reported a replacement notice. The Workbench displayed the review state instead of hiding it behind the success marker. |
| V11 | Missing installation | A CLI resolution test and a simulated missing HTTP observation cover the download, recheck and direct connection choices. |
| V12 | Stopped gateways | Both portable instances returned stopped with distinct loopback origins. Inspecting them did not start the gateways. |
| V13 | Native launch | An isolated executable received one no-argument request. Tests cover failed spawn and lost acknowledgements. Window focus, the native app's landing page and installed OS link handlers require separate acceptance. |
| V14 | Two Ramulus Hosts | A paired Web remote shell switched between two real isolated Hosts, first with controlled CLI fixtures and then with the portable installations. The target persisted when opening Accounts and bindings. |
| V15 | Shared upstream | Two Hosts used separate keys for one test model endpoint. Each saw only its own catalog. A malformed 200 left the first unverified, the second stayed verified, and the first recovered on recheck. Sharing one production Remote Magpie between physical computers remains untested. |
| V16 | Recovery | An old Host falls back to local service discovery. A denied read, removed Host or failed launch never changes the target. |

## Agent and UI checks

| ID | Scenario | Evidence |
| --- | --- | --- |
| V17 | Compatible direct executors | Resolver tests check environment injection for supported executors. A separate live Codex turn exercised a loopback Magpie credential in an isolated Host. |
| V18 | Local ACP | Adapter tests retain native Magpie translation. |
| V19 | Incompatible remote binding | Core selector and adapter tests enforce the loopback restriction for Kilo, Factory Droid and MiniMax Code. |
| V20 | Desktop | Inspected the top-level menu, Host selection, gateway and Sync states, credential entry and account navigation at 1440 × 900. |
| V21 | Tablet | Inspected 1180 × 820, 1024 × 640, 860 × 640 and 820 × 1180 browser layouts with touch emulation. After compacting the short layout, the direct connection action fit on the first screen at both 640-pixel heights with a 44-pixel touch target. |
| V22 | Phone | At 390 × 844 the More tile opened the destination. Touch navigation, the Host chooser and the credential sheet remained usable. |
| V23 | Performance | With the destination hidden on mobile, no status request was sent. Opening it sent one request. Returning within the freshness window reused the observation. |
| V24 | Localization | Inspected Simplified Chinese and English in light and dark themes. The catalog and documentation tests cover key consistency. |
| V25 | Named routes | The first live Codex turn reduced an explicit automatic route to a bare model name. After fixing alias matching, the Host, native session and a loopback test observer all reported the full requested route. The observer allowed one matching streaming request. The gateway returned HTTP 200 and the conversation contained one exact test reply. |

## Embedded Web UI

| ID | Scenario | Observed behavior |
| --- | --- | --- |
| V26 | In-place start | A stopped portable Magpie 0.1.8119 opened its first-run experience after a click. Selecting the full interface and changing the language through native Settings persisted across Host restarts. |
| V27 | Isolation | The frame reported a security error when reading the parent document. Loopback tests confirmed the fixed command, single service reuse, support for fresh sessions, redirect rejection and management key filtering. |
| V28 | Native workflows | The first Host displayed Sync and backup in Chinese. The second showed its own gateway port and English Remote Magpie provider form. Opening the WebDAV setup form on the dark phone layout showed the native storage choices. The forms were inspected without entering production secrets. |
| V29 | Responsive layout | The native Sync view remained available at 1440 × 900, 1180 × 820 with simulated standalone display, 1024 × 640, 860 × 640, 820 × 1180, 390 × 844 and 844 × 390. Visiting Connections and returning retained the native view. |
| V30 | Latency | Observed loads and Host changes took approximately 7–18 seconds on a heavily loaded development machine, including browser test waits. These measurements do not establish normal startup performance. |
| V31 | External launch | The local H5 client detected a separately started `magpie serve`. A paired full-scope admin detected a later `magpie web` launch on the second Host. Each opened the native page without a start click. With a simulated missing installation the page offered download, recheck and direct connection. Restoring the real status response on a phone viewport led to one automatic Web open. |
| V32 | Host changes and restart | Switching away, stopping the first gateway and returning within the cache window issued a status check without reopening the gateway. Both isolated Hosts then restarted from the updated source. The paired client retained the selected Host, read its status once on initial load and showed only the matching gateway after switching. In one repeat the remote page was ready in 2.3 seconds and the switch took 1.5 seconds, including browser waits. |
| V33 | Session recovery | Stopping only the second Host's management child produced a retry action. One click opened a fresh session and the original independently launched Web and gateway process stayed available. The Host rejected the old session ID. The paired client reached the native Remote Magpie form without submitting credentials. |
| V34 | Immersive layout | At 1440 × 900 the native page filled the 1440 × 856 area below the top bar. The phone layout used a single navigation row. Closing Connections with an outside click or touch, including an interrupted transition, retained the same frame and native Sync view. A sampled touch replay covered the paper palette. The landscape phone sheet scrolled to the gateway action. |

## Joining native Sync from the Workbench

Two paired Hosts on one Mac used separate Magpie 0.1.8283 homes, a Web/H5 client and an in-memory loopback WebDAV server. The test included provider settings without API keys, preferences and disposable profiles. Agent models, Library and memory stayed out of scope.

| ID | Scenario | Observed behavior |
| --- | --- | --- |
| V35 | Setup and preview | The new installation started with Sync off and no profiles. Manual setup opened a blank form. Choosing the source opened the native passphrase prompt. A wrong passphrase failed. Unlocking and previewing showed a profile download, a local preference upload and a replacement warning. Preview alone left the target unchanged. |
| V36 | First save and automatic sync | Saving in the native editor made the first profile visible in the target CLI. Connections showed the replacement record until it was reviewed. A second profile saved on the source appeared on the target after about four and a half minutes without a manual sync on either end. This was one observation with three-minute checks on each side. |
| V37 | Restart and idle expiry | Restarting the target Host stopped its temporary gateway. The settings and both profiles survived. Starting it again opened the configured editor without another passphrase. Leaving the page also let the temporary gateway expire after about two idle minutes. Connections showed the paused state and explained how to continue automatic sync. |
| V38 | Native editor and layouts | Opening the editor before handing over focus kept the native background refresh from clearing the form. The passphrase field remained visible at 390 × 844 and an existing draft survived a second import attempt. Inspected the chooser in light Chinese and dark English at 1440 × 900, simulated standalone 1180 × 820, 1024 × 640, 860 × 640, 820 × 1180 and 390 × 844, plus dark English at 844 × 390. |
| V39 | Background sync with the page closed | After the temporary gateway expired, both installations ran independently with `magpie serve`. With the Workbench page closed, a third profile saved on the source first appeared in a read-only check of the target about four minutes and twelve seconds later. Neither end received a manual sync request. |
| V40 | Account discovery | A synthetic directory in the H5 chooser presented an unpaired computer, excluded existing bindings and required a connection before offering **Use setup**. Offline devices offered a recheck. Sign-out invalidated the selection. The connection callback used a fixture. Cloud claim and owner verification have separate SDK and Host tests. No live Cloud account or physical second computer was used. |
| V41 | Native startup | In an isolated macOS home, the H5 action enabled the native login item. `magpie autostart` confirmed the record. Selecting manual sync in the native page removed the startup prompt. Restoring the three-minute interval brought the prompt back. The test did not install a service, log out of macOS or reboot the machine. |

The earlier gateway, native WebDAV and Agent checks are separate from the embedded form checks. These are Web/H5, isolated Host and local Magpie results. An installed PWA, Electron and Capacitor shells, multiple physical computers, desktop-only integrations, a live turn through a shared remote gateway and external storage providers beyond the test server remain separate acceptance boundaries.
