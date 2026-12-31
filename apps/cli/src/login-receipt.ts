import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client/errors";
import type { AccountActionResult, HostClient, LoginActionReference } from "@ramulus/client/host-client";
import { z } from "zod";
import type { ParsedArgs } from "./framework/args.ts";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_ERROR, EXIT_UNKNOWN, EXIT_USAGE } from "./framework/envelope.ts";
import type { CommandOutcome } from "./framework/registry.ts";
import { cliName, cliText } from "./i18n.ts";

// These identifiers can appear in a copyable command. Never interpolate arbitrary Host text.
const selector = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/);
const accountCommandId = z.string().regex(/^account-c-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
const referenceSchema = z.strictObject({
  hostId: selector,
  dataEpoch: selector,
  grantId: selector.nullable().default(null),
  executor: selector,
  commandId: accountCommandId,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export function loginHost(parsed: ParsedArgs, env: NodeJS.ProcessEnv): string | undefined {
  const values = parsed.flags.get("host");
  if (!values) return;
  const host = selector.safeParse(values[0]);
  if (values.length !== 1 || !host.success)
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_argument",
      message: cliText("Provide one Host ID or alias with --host.", "请用 --host 指定一个主机 ID 或别名。", env),
    });
  return host.data;
}

export function loginCommandId(value: string | undefined, env: NodeJS.ProcessEnv) {
  if (value !== undefined && !accountCommandId.safeParse(value).success)
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_argument",
      message: cliText("Use --command-id account-c-<uuid>.", "请使用 --command-id account-c-<uuid>。", env),
    });
  return value;
}

export function loginRecheck(executor: string, profileId: string | null | undefined, host: string | undefined) {
  const id = profileId ?? executor;
  const command = selector.safeParse(id).success
    ? profileId
      ? `executors profiles probe ${id}`
      : `executors refresh ${id}`
    : "executors accounts";
  return host && selector.safeParse(host).success ? `${command} --host ${host}` : command;
}

export function loginAccessRequired(env: NodeJS.ProcessEnv): never {
  throw new CliError({
    exitCode: EXIT_AUTH,
    code: "forbidden",
    message: cliText(
      "Account management requires the local Host or a device grant with admin access",
      "账号管理需要本机 Host 或具备 admin 权限的设备授权",
      env,
    ),
  });
}

export function unsupportedLoginReceipt(env: NodeJS.ProcessEnv): never {
  throw new CliError({
    exitCode: EXIT_CONFLICT,
    code: "unsupported",
    message: cliText(
      "Update the selected Host and CLI to support original login receipts.",
      "请升级所选 Host 和 CLI，以支持核对原始登录回执。",
      env,
    ),
  });
}

// The SDK binds this digest to the serialized request before dispatch. Keep only its redacted reference.
export function loginRecovery(
  value: LoginActionReference,
  commandId: string,
  executor: string,
  host: string | undefined,
  env: NodeJS.ProcessEnv,
) {
  const parsed = referenceSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.commandId !== commandId ||
    parsed.data.executor !== executor ||
    (host !== undefined && !selector.safeParse(host).success)
  )
    unsupportedLoginReceipt(env);
  const reference = parsed.data;
  const loginReference = Buffer.from(JSON.stringify(reference)).toString("base64url");
  const target = host ?? (reference.grantId ? reference.hostId : "local");
  const nextAction = `${cliName(env)} receipt get ${reference.commandId} --login-reference ${loginReference} --host ${target} --json`;
  return { loginReference, nextAction };
}

export function readLoginReference(args: string[], parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  const values = parsed.flags.get("login-reference");
  if (!values) return;
  const ids = [...args, ...(parsed.flags.get("command-id") ?? []), ...(parsed.flags.get("id") ?? [])];
  const token = values[0];
  if (ids.length === 1 && values.length === 1 && typeof token === "string" && /^[A-Za-z0-9_-]{1,2048}$/.test(token)) {
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    } catch {
      // Never include a malformed reference or decoder error in diagnostics.
    }
    const result = referenceSchema.safeParse(raw);
    if (
      result.success &&
      result.data.commandId === ids[0] &&
      Buffer.from(JSON.stringify(raw)).toString("base64url") === token
    )
      return result.data;
  }
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "invalid_argument",
    message: cliText(
      "Provide one original command ID and its matching --login-reference.",
      "请提供一个原命令编号和与其匹配的 --login-reference。",
      env,
    ),
  });
}

export function loginAccessDenied(error: unknown) {
  const cause = error instanceof CommandOutcomeUnknownError ? error.cause : error;
  return cause instanceof HostRequestError && (cause.status === 401 || cause.status === 403);
}

export async function confirmLoginReceipt(
  client: HostClient,
  reference: LoginActionReference,
  host: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<CommandOutcome> {
  const auth = client.agentAuth;
  if (!auth) loginAccessRequired(env);
  if (!auth.confirmLogin) unsupportedLoginReceipt(env);
  const { executor, commandId } = reference;
  const recovery = loginRecovery(reference, commandId, executor, host, env);
  let result: AccountActionResult;
  let denied = false;
  try {
    result = await auth.confirmLogin(reference);
  } catch (error) {
    const { LoginNotAppliedError } = await import("@ramulus/client/host-client");
    if (error instanceof LoginNotAppliedError && error.commandId === commandId) {
      throw new CliError({
        commandId,
        exitCode: EXIT_CONFLICT,
        code: error.code,
        message: cliText(
          `The Host confirmed the original login change was not applied (${error.reason}). Review the account before making a new request.`,
          `Host 已确认原登录变更未执行（${error.reason}）。如需继续，请重新核对账号。`,
          env,
        ),
        detail: { executor, reason: error.reason },
      });
    }
    denied = loginAccessDenied(error);
    result = { ok: false, readback: "unknown" };
  }
  const localOnly = result.localOnly === true;
  if (result.ok === true && result.readback === "observed") {
    return {
      hostId: reference.hostId,
      dataEpoch: reference.dataEpoch,
      data: { commandId, executor, ok: true, readback: result.readback, localOnly },
      renderText: () =>
        `${commandId} · ${executor} · ${cliText("Original result confirmed", "已核对原始结果", env)}` +
        (localOnly ? cliText(" (this Host only)", "（仅限此 Host）", env) : ""),
    };
  }
  const mismatch = result.readback === "mismatch";
  throw new CliError({
    commandId,
    exitCode: denied ? EXIT_AUTH : mismatch ? EXIT_ERROR : EXIT_UNKNOWN,
    code: denied ? "forbidden" : mismatch ? "account_mismatch" : "outcome_unknown",
    message: denied
      ? cliText("Check with the original Host authorization.", "请使用原 Host 授权核对。", env)
      : mismatch
        ? cliText("The recorded login differed from the request.", "原回执记录的登录状态与请求不符。", env)
        : cliText("The original result is still unconfirmed. Do not resubmit.", "原结果仍未确认，请勿重新提交。", env),
    detail: { executor, readback: mismatch ? "mismatch" : "unknown", localOnly },
    ...(!mismatch ? { hint: recovery.nextAction, nextAction: recovery.nextAction } : {}),
  });
}
