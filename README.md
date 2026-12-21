# Ramulus

[简体中文](README.zh-CN.md) · [Website](https://ramulus.dev) · [Docs](https://ramulus.dev/docs/) · [Try the demo](https://ramulus.app/?demo=1) · [Download](https://ramulus.dev/download/) · [Get started](#get-started)

**One workbench for your coding agents. Pick up on any screen.**

Ramulus is a fully open-source, local-first workbench for Codex, Claude Code, Gemini CLI and more. Organize your agents in one project tree and follow parallel tasks in split panes.

Start a task on your phone, review the diff in a browser and pick up the same conversation on your desktop. Your files stay on the computer you connect to, and your terminals and agents keep running there.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-connected-obsidian.webp" />
    <img src="design/assets/brand/ramulus-connected-alabaster.webp" alt="The laptop shows a new agent session. A tablet and phone show code changes and test results in the same workspace." width="100%" />
  </picture>
</p>

Desktop, iOS, Android and the web share the same core tools. On a phone, tablet or computer, you can start agents, split work across workspaces, browse files, run commands, review changes and answer approval requests. [How devices connect](docs/en/architecture/clients.md)

## One project tree, multiple panes

The left sidebar groups workspaces and Git worktrees by project. Expand an agent to see its subtasks, browser sessions and terminals. Select a session to return to the exact page or command the agent was working on.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-panes-obsidian.webp" />
    <img src="design/assets/brand/ramulus-panes-alabaster.webp" alt="The relay worktree expands into agents, a browser and a terminal. Three panes show the conversation, diff and test output together." width="100%" />
  </picture>
</p>

On desktop, tablet and the web, split the workbench horizontally or vertically. Keep the conversation on the left and stack a diff above the test output on the right. Or open a browser preview beside another agent. On a phone, start from the task list and use two panes, stacked in portrait or side by side in wide landscape. [Explore split views and worktrees](docs/site/en/guides/workbench-and-worktrees.md)

## Get started

[Download Desktop](https://ramulus.dev/download/) for a bundled Host and CLI, or run this on the computer that holds your projects. You’ll need Node.js 24.x (24.22.2 or later) and `tar`.

```sh
npx --yes --ignore-scripts ramulus-ai
```

Keep the terminal open while the Host runs in the foreground. To install the local PWA, choose **Settings → General → Install Ramulus**. On another device, open [ramulus.app](https://ramulus.app), choose **Pair a computer** and follow the invitation from your Host.

[Connect from the web app](scripts/npm/README.md#connect-this-computer-from-ramulusapp) · [PWA and background setup](scripts/npm/README.md#install-the-workbench-as-a-pwa) · [Headless Linux](https://ramulus.dev/download/#portable-linux) · [Run from source](#develop-locally)

## Why Ramulus

### Orchestrate a release across workspaces

Ask Codex to coordinate a release. Claude Code runs tests while Gemini CLI drafts the release notes. Delegation is recursive. Claude Code can split the tests by platform and give each agent its own workspace.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-branches-obsidian.webp" />
    <img src="design/assets/brand/ramulus-branches-alabaster.webp" alt="Codex coordinates five workspaces. Gemini CLI writes release notes while Claude Code assigns desktop tests to Copilot CLI and mobile tests to OpenCode." width="100%" />
  </picture>
</p>

In the **Orchestration graph**, connect the two test runs to a final review. Ramulus schedules independent tasks in parallel and waits for both results before starting the review. Open any node to follow its conversation. For parallel edits, give each agent a separate Git worktree. [Orchestration](docs/site/en/guides/orchestration.md)

### Native agents, scoped extensions

Ramulus connects to 21+ coding agents through their native CLIs and protocols. You can also add custom ACP agents. Keep your existing sign-ins, subscriptions and approval flows. You can still use the same tools from your terminal.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-agents-obsidian.webp" />
    <img src="design/assets/brand/ramulus-agents-alabaster.webp" alt="Six agents connect to Ramulus. In the QA workspace, the release checklist, issue tracker and project instructions each have their own agent assignments." width="100%" />
  </picture>
</p>

Ramulus loads its built-in tools and skills from private session directories by default, leaving your repository and global agent settings alone. In **Library**, assign your own skills, MCP servers and instructions globally or to specific workspaces and agents. **Native Sync is on by default** and can write those assignments to native configuration files. Preview what each agent receives, review conflicts, restore a backup or turn sync off. [Native integrations](docs/en/architecture/agent-integration.md) · [Library and sync](docs/site/en/guides/library-and-skills.md)

### Watch a test run and explore the results in chat

With built-in **Computer Use**, an agent can operate an authorized desktop window while you watch and take over when needed. **Ramulus Browser** lets it check the web app too.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-computer-genui-obsidian.webp" />
    <img src="design/assets/brand/ramulus-computer-genui-alabaster.webp" alt="A demo desktop session beside a GenUI card showing sample test results, a load selector and a latency comparison." width="100%" />
  </picture>
</p>

With **Generative UI (GenUI)**, an agent can turn a test report into a sandboxed, interactive card right in the conversation. Switch the simulated load, compare latency and open the relevant diff without leaving the thread. [Browser and Computer](docs/site/en/guides/browser-and-computer.md) · [Workbench](packages/workbench-ui/README.md)

### Run the whole stack yourself

The Host, clients and relay are open source under [Apache 2.0](LICENSE). The native Computer driver uses the [MIT license](native/computer/LICENSE.md). Connect multiple computers over LAN, Tailscale or a self-hosted, end-to-end encrypted relay. [Self-hosting guide](docs/site/en/guides/multi-host-and-relay.md) · [Ramulus Cloud](https://ramulus.dev/cloud/)

## Status

Ramulus is in active development. [Phase 1](docs/en/product/phase-1.md) lists support by client and agent. The built-in executor in `packages/engine` remains in the repository but is disconnected from product surfaces.

Desktop can keep the Host running after the window closes. Scheduled Plans and their run history stay on the Host that executes them. [Host connections](docs/en/architecture/clients.md#desktop-and-cli-host-connections) · [Scheduling](apps/host/README.md#scheduling)

Ramulus is a public open-source project maintained for the long term by a community of contributors and maintainers. [Contributions are welcome](CONTRIBUTING.md). We favor compatible changes to published interfaces, configuration and data. Breaking changes need an impact assessment, migration instructions and recovery steps. Since schema `v17`, Host upgrades migrate `host.db` sequentially with WAL-consistent rolling backups.

## Develop locally

Use Node 24.22.2 and pnpm 10.28.1.

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus
pnpm install --frozen-lockfile
pnpm dev
```

| Command | Result |
| --- | --- |
| `pnpm dev` | Open Desktop and connect to the local Host. Desktop starts the Host if needed (with in-process HTTP/command hot-swap in dev). |
| `pnpm dev:all` | Start the two-tier hot-reloading Host together with Desktop (pass `--web` for Web/H5, `--takeover` to replace an idle managed Host). |
| `pnpm host` | Start the Host in the foreground. |
| `pnpm dev:host` | Start the Host with two-tier hot reload (in-process L1 route/command hot-swap + L2 graceful restart with warm executor cache). |
| `pnpm dev:web` | Start the Web/H5 development server with hot reload. Run a Host in another terminal. |
| `pnpm start:web` | Build Web/H5 and start the Host that serves it. Then run `pnpm ramulus host pair` and open the one-time link in your browser. |
| `pnpm build` | Build Desktop and Web/H5 with the local build cache. |
| `pnpm ramulus status` | Check the running Host. |

See the [Host README](apps/host/README.md) for the default directories and listen options.

### From development to release

1. Run `pnpm verify:local`, preview `pnpm verify:remote plan`, then review CI evidence and cover remaining gaps with the [verification guide](docs/en/engineering/verification.md#daily-workflow).
2. Push a task branch and open a PR to `main` (or `release/*` for hotfixes) to start [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Keep the branch current, resolve review threads and wait for `CI gate`. [CI scope and merge policy](docs/en/engineering/verification.md#what-ci-covers)
3. For a release, follow the [publication review](docs/en/engineering/publication.md) and [release guide](docs/en/engineering/releases.md). Maintainers preview versions with `pnpm release plan beta` or `pnpm release plan stable`. Actions builds the unified release train (`vX.Y.Z`: Desktop, 5-platform Host, Portable Linux, and all 5 npm packages) into a GitHub Draft Release with SLSA provenance; clicking **Publish release** seals the immutable release, publishes npm via OIDC (`--provenance`), and syncs `releases.ramulus.dev/channels.json` and `ramulus.dev`.

## Repository map

| Path | Contents |
| --- | --- |
| [apps/](apps) | Runnable entries: `host`, `cli`, `desktop`, `mobile`, `web`, `relay` |
| [packages/](packages) | Reusable workspace packages |
| [builtins/](builtins) | Built-in self-contained Skills, Profiles, Suites, topic docs, and native helper bridges |
| [native/](native) | MIT cross-platform native drivers (Rust `computer` driver forked from [`trycua/cua`](https://github.com/trycua/cua) & platform helpers) |
| [docs/](docs) | User-facing website docs (`site/`) and developer/Agent engineering docs (`en/`, `zh-CN/`) |
| [design/](design) | Product visuals, brand and Agent assets |
| [scripts/](scripts) | Repository build, check, package, test and verification scripts |
| [lint/](lint) | Custom Biome GritQL architecture lint rules |
| [fixtures/](fixtures) | Shared test fixtures |

See [source organization](docs/en/architecture/source-organization.md) for every package.

## Community & security

- [Ask a question or share an idea](https://github.com/ramulus-ai/ramulus/discussions) · [Report a bug](https://github.com/ramulus-ai/ramulus/issues/new/choose)
- [Official website (`ramulus.dev`)](https://ramulus.dev) · [Online user docs](https://ramulus.dev/docs/) · [Instant Web / PWA (`ramulus.app`)](https://ramulus.app) · [Ramulus Cloud](https://ramulus.dev/cloud/)
- [Developer & architecture docs](docs/en/index.md) · [Architecture](ARCHITECTURE.md) · [Design](DESIGN.md) · [Contributing guide](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md) — report vulnerabilities privately instead of opening public issues
- [Brand policy](TRADEMARKS.md) · [Independent builds](docs/en/engineering/publication.md#independent-builds) — commercial use and self-hosting are welcome. Use your own brand for independent distribution.

## License

[Apache-2.0](LICENSE) · Native driver under [`native/computer/`](native/computer) is an independent [MIT](THIRD_PARTY_NOTICES.md) fork of [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`) · [Third-party notices](THIRD_PARTY_NOTICES.md)
