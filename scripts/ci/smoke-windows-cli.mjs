// Exercise the Host's own launcher, not a mock or a second CLI from the checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";

const windows = process.platform === "win32";

// Do not inherit the invoking Agent, provider keys, GitHub command files or Electron flags.
export function testEnv(root, base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (
      /^(HOME|USERPROFILE|USERNAME|USER|LOCALAPPDATA|APPDATA|PROGRAMDATA|PROGRAMFILES(\(X86\))?|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|PSMODULEPATH|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_ALL|SHELL)$/i.test(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  return {
    ...env,
    PATH: join(root, "CLI bin") + delimiter + (base.PATH ?? base.Path),
    NODE_COMPILE_CACHE: join(root, "node-cache"),
    TMP: root,
    TEMP: root,
    TMPDIR: root,
    RAMULUS_CLI_INSTALL_DIR: join(root, "CLI bin"),
    RAMULUS_DISABLE_LOCAL_DISCOVERY: "1",
    RAMULUS_SKIP_SHELL_ENV: "1",
    RAMULUS_VAULT_FILE_ONLY: "1",
    RAMULUS_COMPUTER_AUTOSTART: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function shellCommand(shell, name, args) {
  assert.match(name, /^ramulus(?:-nightly)?(?:\.cmd)?$/);
  if (shell === "cmd.exe") {
    // Keep quotes intact through cmd /c and the shim's %*. Reject expansion and control syntax.
    const quoted = args.map((arg) => {
      assert.doesNotMatch(arg, /["%!^&|<>\r\n]/);
      return `"${arg}"`;
    });
    return [shell, ["/d", "/v:off", "/s", "/c", [name, ...quoted].join(" ")]];
  }
  assert.ok(["powershell.exe", "pwsh.exe"].includes(shell));
  const quoted = args.map((arg) => `'${arg.replaceAll("'", "''")}'`);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    `& ${name} ${quoted.join(" ")}`,
    "exit $LASTEXITCODE",
  ].join("\n");
  return [
    shell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  ];
}

export function run(file, args, options) {
  const result = spawnSync(file, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

export function envelope(result, expectedExit = 0, code) {
  // Never include stdout/stderr, tokens or host paths in failures.
  assert.equal(result.status, expectedExit);
  let body;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    assert.fail("CLI stdout was not a single JSON document");
  }
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.ok, expectedExit === 0);
  if (expectedExit) assert.equal(body.error.code, code);
  else assert.ok(Object.hasOwn(body, "data"));
  return body.data;
}

export async function exerciseCli({ root, env, step, nightly = false, restart }) {
  const bin = join(env.RAMULUS_HOME, "host", "bin");
  const name = (nightly ? "ramulus-nightly" : "ramulus") + (windows ? ".cmd" : "");
  const installDir = env.RAMULUS_CLI_INSTALL_DIR;
  const target = join(installDir, name);
  const cli = (args, { shell = "cmd.exe", from = bin, input, vars, exit, code } = {}) => {
    const jsonArgs = [...args, "--json"];
    // Use the bare installed command to exercise each shell's real PATH and PATHEXT lookup.
    const command = from === installDir ? name.replace(/\.cmd$/, "") : name;
    const [file, argv] = windows ? shellCommand(shell, command, jsonArgs) : [join(from, name), jsonArgs];
    const result = run(file, argv, {
      env: { ...env, PATH: from + delimiter + env.PATH, ...vars },
      cwd: root,
      input,
      windowsVerbatimArguments: windows && shell === "cmd.exe",
    });
    return envelope(result, exit, code);
  };

  await step("launcher", () => {
    assert.ok(existsSync(join(bin, name)));
    const status = cli(["host", "cli", "status"]);
    assert.equal(relative(target, status.ramulus.targetPath), "");
    assert.ok(["missing", "shadowed"].includes(status.ramulus.status));
    assert.ok(!existsSync(target));
  });
  await step("exit-codes", () => {
    cli(["workspace", "read"], { exit: 2, code: "missing_argument" });
    cli(["host", "cli", "status"], {
      vars: { RAMULUS_AGENT_TOKEN: "synthetic-agent" },
      exit: 3,
      code: "operator_required",
    });
    cli(["project", "list"], {
      vars: { RAMULUS_HOST_URL: "https://example.invalid" },
      exit: 2,
      code: "non_loopback_host_url",
    });
  });
  await step("ownership", () => {
    mkdirSync(installDir, { recursive: true });
    const sentinel = "foreign shim\r\n";
    writeFileSync(target, sentinel, { flag: "wx" });
    cli(["host", "cli", "install", "--no-computer"], { exit: 5, code: "http_error" });
    assert.equal(cli(["host", "cli", "status"]).ramulus.status, "conflict");
    cli(["host", "cli", "uninstall"]);
    assert.equal(readFileSync(target, "utf8"), sentinel);
    rmSync(target);
  });
  await step("install-cli", () => {
    const installed = cli(["host", "cli", "install", "--no-computer"]);
    assert.equal(installed.ok, true);
    assert.equal(installed.status.ramulus.status, "installed");
    assert.ok(existsSync(target));
    if (windows) assert.equal(installed.status.ramulus.onPath, true);
  });
  if (windows && nightly) {
    await step("bundled-runtime", () => {
      const PATH = [installDir, join(process.env.SystemRoot, "System32")].join(delimiter);
      assert.equal(run("where.exe", ["node.exe"], { cwd: root, env: { ...env, PATH } }).status, 1);
      assert.match(readFileSync(target, "utf8"), /ELECTRON_RUN_AS_NODE=1/);
      const status = cli(["host", "cli", "status"], { from: installDir, vars: { PATH } });
      assert.equal(status.ramulus.status, "installed");
      assert.equal(relative(target, status.ramulus.resolvedPath), "");
    });
  }

  const project = "测试 项目 (CLI)";
  const workspace = join(root, "工作 区 (Git)");
  const filename = "说明 (v1).txt";
  const original = "first\r\n原文\r\n";
  const edited = "first\r\n修改后\r\n";
  const git = (...args) => {
    assert.equal(run("git", ["-c", "core.autocrlf=false", ...args], { env, cwd: workspace }).status, 0);
  };
  const { projectId, workspaceId } = await step("unicode-workspace", () => {
    mkdirSync(workspace);
    git("init", "-q");
    writeFileSync(join(workspace, filename), original);
    git("add", "--", filename);
    git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "commit", "-qm", "fixture");
    const { projectId } = cli(["project", "create", project], { from: installDir });
    assert.ok(projectId);
    const { workspaceId } = cli(["workspace", "add", workspace, "--name", project, "--project", projectId]);
    assert.ok(workspaceId);
    return { projectId, workspaceId };
  });

  const read = ["workspace", "read", workspaceId, "--path", filename];
  for (const shell of windows ? ["cmd.exe", "powershell.exe", "pwsh.exe"] : ["posix"]) {
    await step(shell, () => {
      const opts = { shell, from: installDir };
      assert.equal(cli(read, opts).text, original);
      cli(["workspace", "read"], { ...opts, exit: 2, code: "missing_argument" });
    });
  }
  await step("git-diff", () => {
    writeFileSync(join(workspace, filename), edited);
    for (const area of ["unstaged", "staged"]) {
      if (area === "staged") git("add", "--", filename);
      const { files } = cli(["workspace", "changes", workspaceId]);
      assert.ok(files.some((file) => file.path === filename && file.area === area));
      const { patch } = cli(["workspace", "diff", workspaceId, "--path", filename, "--area", area]);
      assert.match(patch, /-原文\r?\n\+修改后/);
    }
  });

  const { id } = await step("terminal-open", () => {
    const term = cli(["terminal", "open", workspaceId, "--name", "cli-proof", "--cols", "100", "--rows", "30"]);
    assert.ok(term.id && term.running);
    assert.equal(cli(["terminal", "open", workspaceId, "--name", "cli-proof", "--reuse"]).id, term.id);
    return term;
  });
  try {
    await step("terminal-resize", () => {
      cli(["terminal", "resize", id, "--cols", "111", "--rows", "33"]);
      const { info } = cli(["terminal", "read", id]);
      assert.deepEqual([info.cols, info.rows], [111, 33]);
    });
    await step("terminal-io", () => {
      // Neither the echoed input nor the prompt contains the nonce. Verify the cwd independently.
      const nonce = randomUUID();
      writeFileSync(
        join(workspace, "prove.cjs"),
        `require("node:fs").writeFileSync("proof.txt","${nonce}");console.log("${nonce}");`,
      );
      const input = "node prove.cjs 中文💡";
      const sent = cli(["terminal", "send", id, "--stdin", "--literal", "--enter"], { input });
      assert.equal(sent.bytes, Buffer.byteLength(`${input}\r`, "utf8"));
      const match = cli(["terminal", "wait", id, "--pattern", nonce, "--timeout", "20s"]);
      assert.equal(match.matched, true);
      assert.equal(readFileSync(join(workspace, "proof.txt"), "utf8"), nonce);
      assert.ok(cli(["terminal", "read", id, "--strip-ansi"]).text.includes(nonce));
    });
    await step("terminal-timeout", () => {
      cli(["terminal", "wait", id, "--pattern", randomUUID(), "--from-end", "--timeout", "1s"], {
        exit: 5,
        code: "wait_timeout",
      });
    });
    if (windows) {
      await step("terminal-signal", () => {
        const sent = cli(["terminal", "send", id, "--signal", "SIGTERM"]);
        assert.equal(sent.signal, "SIGTERM");
        assert.equal(cli(["terminal", "wait", id, "--exit", "--timeout", "20s"]).exited, true);
        assert.equal(cli(["terminal", "read", id]).info.running, false);
      });
    }
  } finally {
    await step("terminal-close", () => {
      assert.equal(cli(["terminal", "close", id]).closed, true);
      assert.ok(!cli(["terminal", "list", workspaceId, "--running"]).some((term) => term.id === id));
    });
  }
  if (restart) {
    await step("restart", async () => {
      await restart();
      const { projects } = cli(["project", "list"], { from: installDir });
      assert.ok(projects.some((p) => p.id === projectId && p.name === project));
      assert.equal(cli(read).text, edited);
    });
  }
  await step("uninstall-cli", () => {
    assert.equal(cli(["host", "cli", "uninstall"]).ok, true);
    assert.ok(!existsSync(target));
  });
}

async function sourceSmoke() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-cli-"));
  const env = testEnv(root);
  // A local POSIX rehearsal must not discover the developer's installed Agents or shell profile.
  if (!windows) {
    env.HOME = join(root, "user");
    mkdirSync(env.HOME);
    env.PATH = [env.RAMULUS_CLI_INSTALL_DIR, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter);
  }
  const accept = (action, ...args) => {
    const result = run(
      process.execPath,
      ["scripts/accept-env.ts", action, "--root", root, "--name", "cli", "--json", ...args],
      { env, timeout: windows ? 150_000 : 90_000 },
    );
    const state = JSON.parse(result.stdout);
    if (!state.ok && /Timed out/.test(state.error)) throw new Error("Isolated Host timed out");
    assert.equal(result.status, 0);
    assert.equal(state.ok, true);
    return state;
  };
  const step = async (name, fn) => {
    const start = Date.now();
    console.log(`[cli-smoke] ${name}`);
    try {
      const result = await fn();
      console.log(`[cli-smoke] ${name} passed (${Date.now() - start}ms)`);
      return result;
    } catch (error) {
      console.error(`[cli-smoke] ${name} failed`);
      throw error;
    }
  };
  try {
    const state = await step("start-host", () =>
      accept("up", "--mode", "host-only", "--seed", "empty", "--ttl", "15m"),
    );
    await exerciseCli({
      root,
      step,
      env: { ...env, RAMULUS_HOME: state.homeDir, RAMULUS_HOST_URL: state.hostUrl },
      restart: () => assert.equal(accept("restart-host").restarted, true),
    });
  } finally {
    await step("stop-host", () => accept("down"));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) await sourceSmoke();
