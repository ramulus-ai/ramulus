[简体中文](README.zh-CN.md)

# Ramulus Host

Run the Host, browser Workbench, CLI, terminal and search tools on your own machine. Your projects and Agent accounts stay on the server. Install Git and the Agent CLIs you need as the same user.

## Linux without Node or npm

Use the portable `.tar.gz` for glibc Linux. Choose `arm64` for aarch64 or `x64` for x86_64. Download the matching checksum from the same release. In a fresh directory, replace `ARCHIVE` with the downloaded filename.

```sh
sha256sum -c ARCHIVE.sha256 && tar -xzf ARCHIVE
cd ramulus-host
./ramulus-host
```

Keep this terminal open. No root privileges, system Node, Desktop or system service are required.

## Servers with Node

You can use the [general launcher](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/README.md) on supported platforms with Node 24.x from 24.22.2 and tar. Run `npx --yes --ignore-scripts ramulus-ai --port 14317 serve`. The launcher downloads and verifies the runtime as needed. Pair with `npx --yes --ignore-scripts ramulus-ai --port 14317 host pair` from a second terminal. On Linux, use glibc on ARM64 or x64. The steps below use the portable archive.

## Bundled tools

Portable Beta 3 includes Node, `uv`, `uvx` and `rg`. Builds starting with portable Beta 4 also include npm and npx. In these builds the Workbench terminal inherits the Host's tool path in an interactive, non-login shell. Your interactive shell configuration can still change that path. To check the tools from SSH, run the following commands in the extracted directory.

```sh
./bin/npm --version
./bin/npx --version
./bin/uvx --version
./bin/rg --version
```

These commands leave the system PATH unchanged. New npm and Python packages can require network access. Install your own Git and Agent CLIs outside the extracted directory so they survive upgrades.

### Bundled Computer runtime on Linux ARM64

Linux ARM64 has no official Desktop installer, so `linux-arm64-gnu` Host archives and Portable Linux ARM64 bundles include the native Computer daemon at `bin/ramulus-computer`. The Host finds it automatically; set `RAMULUS_COMPUTER_BIN` to an absolute path to override it (the standalone launcher passes `RAMULUS_COMPUTER_BIN` through). Desktop's Computer driver still takes precedence when a compatible Desktop app manages the Host. Computer use requires an active graphical session on the server (X11, or a supported Wayland compositor such as wlroots/sway, KWin or GNOME) and its normal desktop permissions; standalone Host sets `RAMULUS_COMPUTER_AUTOSTART=1` when the bundled driver is present and `WAYLAND_DISPLAY` or `DISPLAY` is set, and keeps `0` otherwise (headless servers never spawn it). On a native Wayland session (e.g. sway/wlroots), the driver's native Wayland backend remains experimental opt-in as on other Linux builds: set `RAMULUS_COMPUTER_ENABLE_WAYLAND=1` in the Host environment (the standalone launcher passes it through to Host and daemon) so capture/input do not fall back to partial rootless XWayland capture. Pass `DISPLAY` alongside `WAYLAND_DISPLAY` when XWayland is running to avoid a pure-Wayland `get_screen_size` fallback error, and keep `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS` from the graphical session. `Ramulus-computer-source.tar.gz` for the bundled driver's LGPL component remains attached to the release (and carried forward on `host-npm` releases).

Packaging verification for the bundled driver lives in `scripts/npm/host/host.test.mjs` (`stageComputerBinary`) and `scripts/npm/host/smoke.mjs` (Linux ARM64 checks the bundled executable bit and runs `--version`). CI covers them in `package.yml` (`Host (linux-arm64-gnu)` runs smoke for both the native and portable archives). Locally, after building the driver on Linux ARM64, stage and smoke-test with `RAMULUS_COMPUTER_BINARY=/path/to/ramulus-computer node scripts/npm/pack.mjs host --version 0.1.0 --out /tmp/packed` followed by `node scripts/npm/host/smoke.mjs /tmp/packed`; run `node --test scripts/npm/host/host.test.mjs scripts/ci/promotion.test.mjs` for the unit and workflow contract tests.

## Connect from your computer

1. Run the following command **on your computer**. Substitute your SSH alias or destination for `user@server`. Keep the tunnel open. A new profile listens only on loopback. Leave the cloud firewall closed to port 14317.

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
   ```

2. In a second terminal **on the server**, run `./ramulus-host pair` in the same directory. Open the private one-time link in your own browser on your computer. Keep the link out of chat, logs and shared terminals.
3. Reconnect using the same tunnel and browser at <http://127.0.0.1:14317>. Pair again only if the session expired, was revoked or the browser lost its data. To grant another device limited access, create a workspace invitation with the required permissions instead of sharing your own link.

## Keep it running

On a VPS with a running systemd user manager, you can place the extracted directory at `~/.local/opt/ramulus-host`. Stop the foreground Host with Ctrl+C first. To start at user login, review the included unit and run these commands from that directory.

```sh
mkdir -p ~/.config/systemd/user
cp -i ramulus-host.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ramulus-host.service
systemctl --user status ramulus-host.service
```

Use `systemctl --user disable --now ramulus-host.service` to turn it off. Running after the last logout depends on the server's user manager and linger policy. On UserLAnd or systems without systemd, use a persistent terminal such as tmux if available. Android can stop the Linux session. Restart the same command and reconnect. Do not run two supervisors for one profile.

## Inspect and upgrade

- Run `./ramulus-host status` or `./ramulus-host doctor` on the server. Use `./ramulus-host cli --help` for project commands.
- If a port is busy, pass `--port 15321` before each command and change both ports in the tunnel. By default each port has its own persistent profile at `~/.ramulus-host-preview/<port>`, separate from Desktop's data. Ports must be 1024–65535 excluding Desktop's 4317 and Nightly Desktop's 24784.
- Set `RAMULUS_HOME` consistently to a private absolute directory that does not overlap either Desktop installation or your `~/Ramulus` workspaces. A previously configured Host retains its LAN and Relay settings.
- Stop the Host, back up the profile and your workspaces, and unpack a verified update into a fresh directory. Use the same profile and port. Keep the old program and matching backup until you have verified the update. Removing the program leaves your data intact.

See [legal](legal/) for dependency and runtime notices.

## Nightly package versions

Desktop Nightly packages its matching Host, CLI and Web under the same `MAJOR.MINOR.PATCH-nightly.N` version and source commit. Nightly Host archives are not published as npm releases; the npm release train keeps its Stable and Beta version rules.

The standalone Nightly Host runs as `ramulus-host-nightly` on `127.0.0.1:24317` by default. Each port has a dedicated profile at `~/.ramulus-host-nightly/<port>`, even if both channels use the same port at different times. The portable Linux archive extracts into `ramulus-host-nightly/`. Adapt the command, tunnel port and directories above and use the separate `ramulus-host-nightly.service` unit.
