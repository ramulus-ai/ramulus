import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { envelope, shellCommand, testEnv } from "./smoke-windows-cli.mjs";

const { parse } = createRequire(new URL("../../apps/desktop/package.json", import.meta.url))("yaml");
const yaml = (path) => parse(readFileSync(new URL(`../../.github/${path}.yml`, import.meta.url), "utf8"));

test("cmd.exe uses a single verbatim command and PowerShell receives literal UTF-16 arguments", () => {
  const args = ["workspace", "read", "--path", "中文 (1)'s.txt", "--json"];
  const name = "ramulus-nightly.cmd";
  const [, cmd] = shellCommand("cmd.exe", name, args);
  assert.deepEqual(cmd.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.equal(cmd[4], `ramulus-nightly.cmd "workspace" "read" "--path" "中文 (1)'s.txt" "--json"`);
  for (const arg of ['"', "%USERPROFILE%", "a&b", "!\n", "a|b"]) {
    assert.throws(() => shellCommand("cmd.exe", name, [arg]));
  }
  for (const shell of ["powershell.exe", "pwsh.exe"]) {
    const [, argv] = shellCommand(shell, name, args);
    const script = Buffer.from(argv.at(-1), "base64").toString("utf16le");
    assert.ok(script.includes("'中文 (1)''s.txt'") && script.endsWith("exit $LASTEXITCODE"));
  }
  assert.throws(() => shellCommand("cmd.exe", "untrusted.cmd", []));
  for (const bare of ["ramulus", "ramulus-nightly"]) {
    assert.equal(shellCommand("cmd.exe", bare, args)[1][4].split(" ")[0], bare);
    const ps = shellCommand("powershell.exe", bare, args)[1].at(-1);
    assert.ok(Buffer.from(ps, "base64").toString("utf16le").includes(`& ${bare} `));
  }
  assert.throws(() => shellCommand("cmd.exe", "ramulus.exe", []));
});

test("test children drop Agent, Electron, CI and provider credentials even with mixed-case keys", () => {
  const env = testEnv("sandbox", {
    Path: "bin",
    SystemRoot: "system",
    Ramulus_Agent_Token: "private",
    ELECTRON_RUN_AS_NODE: "1",
    ACTIONS_RUNTIME_TOKEN: "private",
    GITHUB_ENV: "private",
    OPENAI_API_KEY: "private",
    NODE_OPTIONS: "private",
  });
  assert.ok(!JSON.stringify(env).includes("private"));
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.SystemRoot, "system");
  assert.ok(env.PATH.endsWith("bin"));
});

test("CLI status, complete JSON and error code must agree, including an unknown outcome", () => {
  const stdout = JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "outcome_unknown" } });
  assert.throws(() => envelope({ status: 6, stdout }));
  assert.throws(() => envelope({ status: 0, stdout }));
  assert.throws(() => envelope({ status: 3, stdout }, 3, "operator_required"));
  assert.throws(() => envelope({ status: 0, stdout: "log\n{}" }), /single JSON/);
  assert.throws(() => envelope({ status: 0, stdout: '{"schemaVersion":2,"ok":true,"data":{}}' }));
  assert.deepEqual(envelope({ status: 0, stdout: '{"schemaVersion":1,"ok":true,"data":{"id":1}}' }), { id: 1 });
});

test("Windows CI runs the source Host and CLI smoke", () => {
  assert.ok(
    yaml("workflows/ci-platform").jobs.windows.steps.some((s) => s.run === "node scripts/ci/smoke-windows-cli.mjs"),
  );
});

test("bug reports distinguish OS, build, CPU and installation while feature context stays optional", () => {
  const { body } = yaml("ISSUE_TEMPLATE/bug_report");
  const fields = new Map(body.map((field) => [field.id, field]));
  assert.equal(body.length, fields.size);
  for (const id of ["surface", "version", "channel", "installation", "os", "os_version", "architecture"]) {
    assert.equal(fields.get(id).validations.required, true, id);
  }
  assert.equal(fields.get("surface").attributes.multiple, true);
  assert.ok(fields.get("surface").attributes.options.includes("CLI"));
  for (const os of ["Windows", "Windows Server", "WSL"]) assert.ok(fields.get("os").attributes.options.includes(os));
  assert.ok(fields.has("remote") && fields.has("cli"));
  const feature = yaml("ISSUE_TEMPLATE/feature_request").body.find((field) => field.id === "environment");
  assert.ok(feature && !feature.validations?.required);
});
