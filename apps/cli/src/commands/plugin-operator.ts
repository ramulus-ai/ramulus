import { CommandOutcomeUnknownError } from "@ramulus/client/errors";
import { flagStr, type ParsedArgs } from "../framework/args.ts";
import { isAgentMode, ramulusHome } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_UNKNOWN } from "../framework/envelope.ts";
import { readCliDefaultHost } from "../host-bindings.ts";
import { cliName, cliText } from "../i18n.ts";

// The general CLI parser treats most nonempty strings as true. A decision
// about installing, sharing or running code needs a single positive flag.
export function explicitPluginFlag(parsed: ParsedArgs, flag = "confirm") {
  const values = parsed.flags.get(flag);
  return values?.length === 1 && (values[0] === true || values[0] === "true");
}

// The standalone launcher resets argv before entering the shared CLI. Print
// a command runnable from that package directory, never an arbitrary env path.
export function localOperatorCli(env: NodeJS.ProcessEnv) {
  const port = env.RAMULUS_HOST_PORT;
  const standalone = env.RAMULUS_STANDALONE_CLI === "1" && port && /^[1-9]\d{3,4}$/.test(port) && Number(port) <= 65535;
  return `${standalone ? `node start.mjs --port ${port} cli` : cliName(env)} --host local`;
}

// Both a lost response and a Host-reported uncertain write must be checked
// on the original Host. Never replay the operation here.
export function checkUnknownOperatorWrite(error: unknown, env: NodeJS.ProcessEnv, machine: boolean) {
  const id =
    error instanceof CommandOutcomeUnknownError || (error instanceof CliError && error.exitCode === EXIT_UNKNOWN)
      ? error.commandId
      : null;
  if (!id) return;
  const command = `${localOperatorCli(env)} receipt get ${/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(id) ? id : "<command-id>"} --json`;
  throw new CliError({
    exitCode: EXIT_UNKNOWN,
    code: "outcome_unknown",
    commandId: id,
    message: cliText(
      "The write is unconfirmed. Check the original receipt and any GitHub changes before retrying.",
      "暂时无法确认写入结果。请先查询原回执，若涉及 GitHub，请同时核对仓库历史。",
      machine ? { RAMULUS_LOCALE: "en" } : env,
    ),
    hint: command,
    nextAction: { command },
  });
}

// A remote selection can open a connection during resolution. Check the
// saved default too, before opening even the local operator client.
export function requireLocalPluginOperator(parsed: ParsedArgs, env: NodeJS.ProcessEnv, machine: boolean) {
  if (
    isAgentMode(env) ||
    parsed.flags.has("hosts") ||
    parsed.flags.has("all-hosts") ||
    (parsed.flags.has("host") && (parsed.flags.get("host")?.length !== 1 || !flagStr(parsed, "host"))) ||
    (flagStr(parsed, "host") ?? readCliDefaultHost(ramulusHome(env)) ?? "local") !== "local"
  )
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "operator_required",
      message: cliText(
        "Run this command as the local operator with --host local.",
        "请由本机操作者使用 --host local 执行。",
        machine ? { RAMULUS_LOCALE: "en" } : env,
      ),
    });
}
