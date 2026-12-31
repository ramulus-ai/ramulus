import { parseArgs } from "node:util";
import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client/errors";
import {
  type AccountActionResult,
  type HostClient,
  type LoginActionOptions,
  newAccountCommandId,
} from "@ramulus/client/host-client";
import {
  type AccountSummary,
  type AuthSessionView,
  displayedLogin,
  ExecutorId,
  HostCredentialKind,
  type LoginReview,
  supportsTargetedLogin,
  uniqueActiveAccount,
} from "@ramulus/core";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_ERROR, EXIT_UNKNOWN, EXIT_USAGE } from "./framework/envelope.ts";
import { cliList, cliText } from "./i18n.ts";
import {
  loginAccessDenied,
  loginAccessRequired,
  loginCommandId,
  loginRecheck,
  loginRecovery,
  unsupportedLoginReceipt,
} from "./login-receipt.ts";
import { terminalText } from "./terminal-text.ts";

export interface CliIo {
  host?: string | undefined;
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
  error: (line: string) => void;
  readStdin: () => Promise<string>;
  setExitCode: (code: number) => void;
}

export async function readStdinText(maxBytes = 16_384): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.length;
    if (bytes > maxBytes) throw new Error(cliText("Standard input exceeds size limit", "标准输入内容过长"));
    parts.push(part);
  }
  return Buffer.concat(parts)
    .toString("utf8")
    .replace(/[\r\n]+$/, "");
}

export async function runAgentsAccountsCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });
  const filterExecutor = positionals[0];
  if (positionals.length > 1) {
    throw new Error(
      cliText(
        "Usage: ramulus agents accounts [executor] [--json]",
        "用法：ramulus agents accounts [executor] [--json]",
      ),
    );
  }
  const snap = await client.snapshot(AbortSignal.timeout(20_000));
  const list = filterExecutor ? snap.executors.filter((e) => e.id === filterExecutor) : snap.executors;
  if (filterExecutor && list.length === 0) {
    throw new Error(cliText(`Executor not found: ${filterExecutor}`, `找不到执行器：${filterExecutor}`));
  }
  if (values.json) {
    const payload = list.map((e) => ({
      executor: e.id,
      name: e.name,
      readinessStatus: e.readiness.status,
      authState: e.auth?.state ?? "unknown",
      activeAccountId: uniqueActiveAccount(e.auth)?.id ?? null,
      accounts: e.auth?.accounts ?? [],
    }));
    io.log(JSON.stringify(payload, null, 2));
    return;
  }
  for (const e of list) {
    const accounts = e.auth?.accounts ?? [];
    const active = uniqueActiveAccount(e.auth);
    const acctDesc = active
      ? `${active.displayName ?? active.email ?? active.provider}${active.plan ? ` (${active.plan})` : ""}`
      : accounts.length
        ? cliText("Active account unconfirmed", "活动账号尚未确认")
        : cliText("Not signed in", "未登录");
    const windows = active?.rateLimits?.windows ?? [];
    const rlText = windows.length
      ? ` · ${cliText("Quota", "配额")} ${windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(" / ")}`
      : "";
    io.log(
      terminalText(
        `${e.id.padEnd(16)} · ${e.name.padEnd(16)} · ${e.auth?.state ?? e.readiness.status} · ${acctDesc}${rlText}`,
      ),
    );
    if (accounts.length > 1 || !active) {
      for (const extra of accounts) {
        if (extra === active) continue;
        io.log(
          terminalText(
            `  ${active ? cliText("Alternate account: ", "备选账号：") : cliText("Account · ", "账号 · ")}${extra.displayName ?? extra.email ?? extra.provider}${extra.plan ? ` (${extra.plan})` : ""}`,
          ),
        );
      }
    }
  }
}

export async function runAgentsLoginCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      method: { type: "string" },
      resume: { type: "string" },
      profile: { type: "string" },
      provider: { type: "string" },
      email: { type: "string" },
      host: { type: "string" },
      region: { type: "string" },
      "base-url": { type: "string" },
      label: { type: "string" },
      "secret-stdin": { type: "boolean" },
    },
  });
  const rawExecutor = positionals[0];
  if (!rawExecutor || positionals.length > 1) {
    throw new Error(
      cliText(
        "Usage: ramulus agents login <executor> [--resume <sessionId> | --method <id>] [--profile <id>] [--provider <p>] [--email <e>] [--host <h>] [--region <r>] [--base-url <url>] [--secret-stdin]",
        "用法：ramulus agents login <executor> [--resume <sessionId> | --method <id>] [--profile <id>] [--provider <p>] [--email <e>] [--host <h>] [--region <r>] [--base-url <url>] [--secret-stdin]",
      ),
    );
  }
  const execParsed = ExecutorId.safeParse(rawExecutor);
  if (!execParsed.success) throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
  const executor = execParsed.data;
  if (!client.agentAuth) {
    throw new Error(
      cliText(
        "Account sign-in requires the local Host or a device grant with admin access",
        "账号登录需要本机 Host 或具备 admin 权限的设备授权",
      ),
    );
  }

  if (values.resume !== undefined) {
    if (!values.resume || Object.keys(values).some((key) => key !== "resume"))
      throw new Error(cliText("Resume with only an executor and a session ID.", "继续登录时只能提供执行器与会话 ID。"));
    const previous = await client.agentAuth.get(values.resume, AbortSignal.timeout(15000));
    if (previous.executor !== executor || previous.id !== values.resume)
      throw new Error(cliText("This sign-in belongs to another executor.", "该登录请求属于其他执行器。"));
    return followLogin(executor, previous, client.agentAuth, io);
  }
  const snap = await client.snapshot(AbortSignal.timeout(20_000));
  const execInfo = snap.executors.find((e) => e.id === executor);
  const methods = execInfo?.auth?.methods ?? [];
  const remote = snap.host.kind === "remote";
  const chosenMethod = values.method
    ? methods.find((m) => m.id === values.method)
    : (methods.find((m) => (remote ? m.recommendedForRemote : m.recommendedForLocal)) ?? methods[0]);
  const methodId = values.method ?? chosenMethod?.id;
  if (!methodId) {
    throw new Error(
      cliText(`Executor ${executor} declares no sign-in methods`, `执行器 ${executor} 未声明可用的登录方式`),
    );
  }

  const inputs: Record<string, string> = {};
  const localMagpie = chosenMethod?.id === "magpie_gateway" && chosenMethod.provider === "magpie";
  if (localMagpie) {
    const baseUrl = values["base-url"] ?? chosenMethod.fields.find((f) => f.key === "baseUrl")?.defaultValue;
    if (baseUrl) inputs.baseUrl = baseUrl;
  }
  if ((chosenMethod?.channel === "api_key" && !localMagpie) || values["secret-stdin"]) {
    if (!values["secret-stdin"]) {
      throw new Error(
        cliText(
          "This method requires passing the secret via --secret-stdin (never as a plaintext CLI flag)",
          "该方式需要通过 --secret-stdin 从标准输入提供密钥（不能在命令行参数中传递明文）",
        ),
      );
    }
    const secret = (await io.readStdin()).trim();
    if (!secret) throw new Error(cliText("No secret was read from stdin", "从标准输入未读取到有效密钥"));
    const firstSecretField = chosenMethod?.fields.find((f) => f.kind === "secret")?.key ?? "apiKey";
    inputs[firstSecretField] = secret;
  }
  if (values["base-url"]) inputs.baseUrl = values["base-url"];
  if (values.provider) inputs.provider = values.provider;
  if (values.email) inputs.email = values.email;
  if (values.host) inputs.host = values.host;
  if (values.region) inputs.region = values.region;

  const session = await client.agentAuth.start({
    executor,
    methodId,
    ...(localMagpie ? { verify: true } : {}),
    ...(values.profile ? { profileId: values.profile } : {}),
    ...(values.provider ? { provider: values.provider } : {}),
    ...(Object.keys(inputs).length ? { inputs } : {}),
    ...(values.label ? { vaultLabel: values.label } : {}),
    clientContext: { platform: "desktop", remoteHost: remote },
  });

  await followLogin(executor, session, client.agentAuth, io);
}

async function followLogin(
  executor: string,
  session: AuthSessionView,
  auth: NonNullable<HostClient["agentAuth"]>,
  io: CliIo,
) {
  const terminal = (s: AuthSessionView) => ["succeeded", "failed", "cancelled", "expired"].includes(s.state);
  const printState = (s: AuthSessionView, printed: Set<string>) => {
    if (terminal(s)) return;
    if (s.browserUrl && !printed.has(`url:${s.browserUrl}`)) {
      printed.add(`url:${s.browserUrl}`);
      io.log(
        terminalText(
          cliText(
            `Open the authorization link in your browser:\n  ${s.browserUrl}`,
            `请在浏览器打开授权链接：\n  ${s.browserUrl}`,
          ),
        ),
      );
    }
    if (s.deviceCode && !printed.has(`dc:${s.deviceCode.userCode}`)) {
      printed.add(`dc:${s.deviceCode.userCode}`);
      io.log(
        terminalText(
          cliText(
            `Open ${s.deviceCode.verificationUrl} in your browser and enter device code: ${s.deviceCode.userCode}`,
            `请在浏览器打开 ${s.deviceCode.verificationUrl} 并输入设备码：${s.deviceCode.userCode}`,
          ),
        ),
      );
    }
    if (s.detectedAssist?.url && !printed.has(`assist:${s.detectedAssist.url}`)) {
      printed.add(`assist:${s.detectedAssist.url}`);
      io.log(terminalText(`${cliText("Detected sign-in link: ", "检测到登录链接：")}${s.detectedAssist.url}`));
    }
    if (s.detectedAssist?.code && !printed.has(`assistCode:${s.detectedAssist.code}`)) {
      printed.add(`assistCode:${s.detectedAssist.code}`);
      io.log(terminalText(`${cliText("Detected device code: ", "检测到设备码：")}${s.detectedAssist.code}`));
    }
  };

  const printed = new Set<string>();
  printState(session, printed);
  if (terminal(session)) {
    finishLoginReport(executor, session, io);
    return;
  }

  io.log(
    terminalText(
      cliText(
        `Sign-in session ${session.id}. Check with executors login-status or cancel with executors login-cancel.`,
        `登录会话 ${session.id}。使用 executors login-status 查询，或用 executors login-cancel 取消。`,
      ),
    ),
  );
  const controller = new AbortController();
  const onSigint = () => {
    void auth.cancel(session.id).catch(() => {});
    controller.abort();
  };
  process.once("SIGINT", onSigint);
  let finalSession = session;
  try {
    for await (const ev of auth.events(session.id, controller.signal)) {
      if (ev.type === "auth.state") {
        finalSession = ev.session;
        printState(ev.session, printed);
        if (terminal(ev.session)) break;
      } else if (ev.type === "auth.pty.data" && ev.data) {
        const line = terminalText(ev.data).trim();
        if (line) io.log(line);
      }
    }
  } catch {
    // An interrupted observer does not determine the outcome of the native login.
  } finally {
    process.off("SIGINT", onSigint);
  }
  if (!terminal(finalSession)) {
    const latest = await auth.get(session.id, AbortSignal.timeout(10000)).catch(() => null);
    if (!latest || !terminal(latest)) {
      io.error(
        terminalText(
          cliText(
            `Sign-in outcome unconfirmed. Check executors login-status ${session.id} or continue with executors login ${executor} --resume ${session.id}.`,
            `登录结果尚未确认。请用 executors login-status ${session.id} 核对，或用 executors login ${executor} --resume ${session.id} 继续。`,
          ),
        ),
      );
      io.setExitCode(1);
      return;
    }
    finalSession = latest;
  }
  finishLoginReport(executor, finalSession, io);
}

function finishLoginReport(executor: string, session: AuthSessionView, io: CliIo): void {
  if (session.state === "succeeded") {
    if (executor === "factory-droid" && session.requiresLogin) {
      io.log(
        terminalText(
          cliText(
            `Factory Droid requires sign-in. Configured models: ${session.modelCount ?? 0}.`,
            `Factory Droid 仍需登录，已配置 ${session.modelCount ?? 0} 个模型。`,
          ),
        ),
      );
      return;
    }
    if (session.methodId === "magpie_gateway") {
      io.log(
        terminalText(
          cliText(
            `Magpie connected for ${executor}. Configured models: ${session.modelCount ?? 0}.`,
            `${executor} 已连接 Magpie，已配置 ${session.modelCount ?? 0} 个模型。`,
          ),
        ),
      );
      return;
    }
    const acct = session.account?.displayName ?? session.account?.email ?? session.account?.provider ?? "";
    const models =
      session.modelCount != null
        ? cliText(
            ` · ${session.modelCount} ${session.modelCount === 1 ? "model" : "models"} available`,
            ` · ${session.modelCount} 个模型可用`,
          )
        : "";
    io.log(
      terminalText(
        cliText(
          `✓ ${executor} signed in${acct ? ` (${acct})` : ""}${models}`,
          `✓ ${executor} 登录成功${acct ? `（${acct}）` : ""}${models}`,
        ),
      ),
    );
    return;
  }
  io.error(
    terminalText(
      cliText(
        `✗ ${executor} sign-in did not complete (${session.state})${session.error ? `: ${session.error}` : ""}`,
        `✗ ${executor} 登录未完成（${session.state}）${session.error ? `：${session.error}` : ""}`,
      ),
    ),
  );
  io.setExitCode(1);
}

type LoginAction = "logout" | "switch";
type LoginTarget = Pick<AccountSummary, "provider" | "id" | "organizationId" | "workspaceAccountId">;
type ReviewedLogin = {
  target: LoginTarget;
  profileId: string | null;
  localOnly: boolean;
  review: LoginReview;
};

function changedLogin(io: CliIo, executor: string, profileId?: string | null): never {
  const check = loginRecheck(executor, profileId, io.host);
  throw new CliError({
    exitCode: EXIT_CONFLICT,
    code: "account_changed",
    nextAction: check,
    message: terminalText(
      cliText(
        `Cannot confirm this login. Run ${check} and review the account and provider again.`,
        `无法确认此登录。请运行 ${check} 并重新核对账号和服务商。`,
        io.env,
      ),
    ),
  });
}

async function reviewLogin(
  client: HostClient,
  io: CliIo,
  action: LoginAction,
  executor: string,
  selection: {
    profileId: string | undefined;
    accountId: string | undefined;
    provider: string | undefined;
    organizationId: string | undefined;
    workspaceAccountId: string | undefined;
  },
): Promise<ReviewedLogin> {
  const snapshot = await client.snapshot(AbortSignal.timeout(20_000));
  const exec = snapshot.executors.find((item) => item.id === executor);
  if (!exec || !supportsTargetedLogin(exec)) {
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "unsupported",
      message: cliText(
        "Update the selected Host before changing this login.",
        "请升级所选 Host 后再更改登录。",
        io.env,
      ),
    });
  }
  const bindings = snapshot.executorBindings?.filter(
    (b) => b.executor === executor && b.scope.kind === "executor_default",
  );
  if (!bindings || bindings.length > 1) changedLogin(io, executor, selection.profileId);
  const binding = bindings[0];
  const bound = binding?.target;
  const profiles = (snapshot.agentProfiles ?? []).filter((p) => p.executor === executor);
  const credentials = snapshot.vaultCredentials ?? [];
  const profileId = selection.profileId ?? (bound?.kind === "isolated_profile" ? bound.profileId : null);
  const profile = profiles.find((p) => p.id === profileId);
  if (profileId && !profile) changedLogin(io, executor, profileId);

  // A gateway can be connected while the executor itself still needs a native sign-in.
  if (action === "logout" && selection.provider === "magpie") {
    if (profile || !binding || bound?.kind !== "host_credential") changedLogin(io, executor, profileId);
    const credential = credentials.find((c) => c.id === bound.credentialId);
    if (
      credential?.provider !== "magpie" ||
      exec.auth?.accounts.some((item) => item.provider === "magpie" && item.isActive && item.id !== credential.id) ||
      credential.kind !== "custom_gateway" ||
      !credential.configRevision ||
      (selection.accountId && selection.accountId !== credential.id) ||
      selection.organizationId ||
      selection.workspaceAccountId
    )
      changedLogin(io, executor);
    return {
      profileId: null,
      localOnly: true,
      target: { provider: "magpie", id: credential.id },
      review: {
        activeAccountId: credential.id,
        activeProvider: "magpie",
        expectedCredentialRevision: credential.configRevision,
        expectedBindingRevision: binding.updatedAt,
        expectedProfileRevision: null,
        organizationId: null,
        workspaceAccountId: null,
      },
    };
  }

  // The executor's connection list describes only its default location.
  const separate = profile && (bound?.kind !== "isolated_profile" || bound.profileId !== profile.id);
  const auth = separate ? undefined : exec.auth;
  const active = separate ? profile.lastAccountSummary : uniqueActiveAccount(auth);
  const login = active && displayedLogin(active, binding, profiles, credentials, profile);
  if (!login || !active || (auth && !(action === "switch" ? auth.canSwitchAccount : auth.canLogout)))
    changedLogin(io, executor, profileId);

  let target: LoginTarget;
  if (separate && action === "switch") {
    // For a non-default profile the Host must resolve the exact supplied tuple in that store.
    if (!selection.accountId || !selection.provider) changedLogin(io, executor, profileId);
    target = {
      id: selection.accountId,
      provider: selection.provider,
      ...(selection.organizationId ? { organizationId: selection.organizationId } : {}),
      ...(selection.workspaceAccountId ? { workspaceAccountId: selection.workspaceAccountId } : {}),
    };
  } else {
    const candidates = (auth?.accounts ?? [active]).filter(
      (item) =>
        item.id === (selection.accountId ?? active.id) && (!selection.provider || selection.provider === item.provider),
    );
    const match = candidates.length === 1 ? candidates[0] : null;
    if (
      !match?.stableIdentity ||
      (selection.organizationId && selection.organizationId !== match.organizationId) ||
      (selection.workspaceAccountId && selection.workspaceAccountId !== match.workspaceAccountId) ||
      (action === "logout" &&
        !match.isActive &&
        !(
          executor === "opencode" &&
          auth?.topology === "multi-provider" &&
          selection.provider &&
          selection.accountId
        )) ||
      (action === "switch" &&
        (match.status === "expired" ||
          match.status === "invalid" ||
          (match.expiresAt != null && match.expiresAt <= Date.now()))) ||
      (!login.localOnly && match.source !== "native_store" && !(profile && match.source === "isolated_profile"))
    )
      changedLogin(io, executor, profileId);
    target = match;
  }
  if (login.localOnly && (action !== "logout" || !login.review.expectedCredentialRevision || target.id !== active.id))
    changedLogin(io, executor);
  if (action === "logout" && target.provider === "magpie" && !login.localOnly) changedLogin(io, executor, profileId);
  return { profileId, target, review: login.review, localOnly: login.localOnly };
}

function accountLabel(account: LoginTarget) {
  return [account.provider, account.id, account.organizationId, account.workspaceAccountId].filter(Boolean).join(" · ");
}

async function runLoginAction(action: LoginAction, args: string[], client: HostClient, io: CliIo) {
  const env = io.env ?? process.env;
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      "command-id": { type: "string" },
      provider: { type: "string" },
      "account-id": { type: "string" },
      "workspace-account": { type: "string" },
      organization: { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const [executor, second] = positionals;
  const options = tokens.filter((token) => token.kind === "option");
  if (
    !executor?.trim() ||
    positionals.length > 2 ||
    (second !== undefined && !second.trim()) ||
    (action === "switch" ? !second || values["account-id"] !== undefined : second && values.provider !== undefined) ||
    new Set(options.map((token) => token.name)).size !== options.length ||
    options.some((token) => token.value !== undefined && !token.value.trim())
  ) {
    const usage =
      action === "switch"
        ? "executors switch-account <executor> <accountId> [--provider <p>]"
        : "executors logout <executor> [provider | --provider <p>] [--account-id <id>]";
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_argument",
      message: `${cliText("Usage", "用法", env)} · ramulus ${usage} [--profile <id>] [--organization <id>] [--workspace-account <id>] [--command-id account-c-<uuid>]`,
    });
  }
  const commandId = loginCommandId(values["command-id"], env) ?? newAccountCommandId();
  if (!client.agentAuth) loginAccessRequired(env);
  if (!client.agentAuth.confirmLogin) unsupportedLoginReceipt(env);
  const { target, profileId, review, localOnly } = await reviewLogin(client, io, action, executor, {
    profileId: values.profile,
    accountId: action === "switch" ? second : values["account-id"],
    provider: action === "logout" ? (values.provider ?? second) : values.provider,
    organizationId: values.organization,
    workspaceAccountId: values["workspace-account"],
  });
  if (!profileId && !localOnly) {
    const warning = cliText(
      `Changing the shared ${executor} login also affects external CLI sessions using it.`,
      `更改 ${executor} 的共享登录也会影响使用此登录的外部 CLI 会话。`,
      env,
    );
    if (values.json) io.error(terminalText(warning));
    else io.log(terminalText(warning));
  }

  let res: AccountActionResult;
  let recovery: ReturnType<typeof loginRecovery> | undefined;
  const write: LoginActionOptions = {
    commandId,
    register: async (reference) => {
      recovery = loginRecovery(reference, commandId, executor, io.host, env);
    },
  };
  try {
    res =
      action === "switch"
        ? await client.agentAuth.switchAccount(
            executor,
            {
              profileId,
              provider: target.provider,
              accountId: target.id,
              organizationId: target.organizationId ?? null,
              workspaceAccountId: target.workspaceAccountId ?? null,
              expectedActiveAccountId: review.activeAccountId,
              expectedActiveProvider: review.activeProvider,
              expectedActiveOrganizationId: review.organizationId,
              expectedActiveWorkspaceAccountId: review.workspaceAccountId,
              review,
            },
            write,
          )
        : await client.agentAuth.logout(
            executor,
            target.provider,
            target.id,
            profileId,
            {
              ...review,
              targetOrganizationId: target.organizationId ?? null,
              targetWorkspaceAccountId: target.workspaceAccountId ?? null,
            },
            write,
          );
  } catch (error) {
    if (error instanceof HostRequestError && error.code === "account_changed") changedLogin(io, executor, profileId);
    if (error instanceof HostRequestError && error.code === "unsupported") unsupportedLoginReceipt(env);
    if (loginAccessDenied(error)) {
      if (!recovery) loginAccessRequired(env);
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: "forbidden",
        commandId,
        message: cliText("Check with the original Host authorization.", "请使用原 Host 授权核对。", env),
        hint: recovery.nextAction,
        nextAction: recovery.nextAction,
        detail: { readback: "unknown", loginReference: recovery.loginReference },
      });
    }
    // Transport loss after registration leaves the original command pending, even without an HTTP response.
    if (error instanceof CliError) throw error;
    if (error instanceof HostRequestError && error.code !== "outcome_unknown") throw error;
    if (!recovery && !(error instanceof CommandOutcomeUnknownError || error instanceof HostRequestError)) throw error;
    res = { ok: false, readback: "unknown" };
  }

  const ok = Boolean(recovery) && res.ok && res.readback === "observed" && Boolean(res.localOnly) === localOnly;
  const readback = ok ? "observed" : res.readback === "mismatch" ? "mismatch" : "unknown";
  const check = readback === "unknown" ? recovery?.nextAction : loginRecheck(executor, profileId, io.host);
  const visible: AccountActionResult =
    readback === "unknown" ? { ok: false, ...(res.localOnly ? { localOnly: true } : {}) } : res;
  const result = {
    ...visible,
    ok,
    readback,
    commandId,
    ...(readback === "unknown" && recovery ? { loginReference: recovery.loginReference } : {}),
    ...(!ok && check ? { nextAction: check } : {}),
  };
  const label = accountLabel(target);
  const location = profileId ? `${executor} · ${profileId}` : executor;
  if (values.json) io.log(JSON.stringify(result, null, 2));
  else if (ok) {
    io.log(
      terminalText(
        localOnly
          ? cliText(
              `Disconnected Magpie for ${executor} on this Host only. The native login and Vault credential are unchanged.`,
              `仅在此 Host 上断开了 ${executor} 的 Magpie 连接。原生登录和凭据库记录保持不变。`,
              env,
            )
          : action === "switch"
            ? cliText(`Switched ${location} to ${label}.`, `已将 ${location} 切换至 ${label}。`, env)
            : cliText(`Signed out of ${label} (${location}).`, `已退出 ${label}（${location}）。`, env),
      ),
    );
  } else {
    const message = localOnly
      ? cliText(
          "The Magpie disconnection on this Host is unconfirmed.",
          "尚未确认此 Host 上的 Magpie 连接是否已断开。",
          env,
        )
      : readback === "mismatch"
        ? cliText("The native login differs from the requested change.", "原生登录与请求结果不符。", env)
        : cliText("The change is unconfirmed.", "更改结果尚未确认。", env);
    const actual =
      readback === "mismatch" && res.actual
        ? cliText(` Current account · ${accountLabel(res.actual)}.`, ` 当前账号 · ${accountLabel(res.actual)}。`, env)
        : "";
    const guidance = check
      ? cliText(" Check the result before continuing.", " 请先核对结果。", env)
      : cliText(" No original reference is available. Do not resubmit.", " 缺少原操作引用，请勿重新提交。", env);
    io.error(terminalText(message + actual + guidance) + (check ? `\n${check}` : ""));
  }
  if (!ok) io.setExitCode(readback === "mismatch" ? EXIT_ERROR : EXIT_UNKNOWN);
  return result;
}

export function runAgentsLogoutCommand(args: string[], client: HostClient, io: CliIo) {
  return runLoginAction("logout", args, client, io);
}

export function runAgentsSwitchAccountCommand(args: string[], client: HostClient, io: CliIo) {
  return runLoginAction("switch", args, client, io);
}

function parseProfileEnvPairs(pairs: readonly string[] | undefined): Record<string, string> | undefined {
  if (!pairs?.length) return undefined;
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) {
      throw new Error(
        cliText(`Invalid --env argument (expected KEY=VALUE): ${pair}`, `无效的 --env 参数（应为 KEY=VALUE）：${pair}`),
      );
    }
    const key = pair.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(cliText(`Invalid environment variable name: ${key}`, `无效的环境变量名：${key}`));
    }
    out[key] = pair.slice(idx + 1);
  }
  return out;
}

export async function runAgentsProfilesCommand(args: string[], client: HostClient, io: CliIo): Promise<void> {
  if (!client.profiles) {
    throw new Error(
      cliText(
        "Isolated profile management requires the local Host or a device grant with admin access",
        "隔离档案管理需要本机 Host 或具备 admin 权限的设备授权",
      ),
    );
  }
  const first = args[0];
  const isKnownSub =
    first === "list" || first === "create" || first === "probe" || first === "delete" || first === "remove";
  const action = isKnownSub ? first : "list";
  const rest = isKnownSub ? args.slice(1) : args;

  if (action === "list") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    if (positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles [list] [executor] [--json]",
          "用法：ramulus agents profiles [list] [executor] [--json]",
        ),
      );
    }
    const filterExecutor = positionals[0];
    const list = await client.profiles.list(filterExecutor);
    if (values.json) {
      io.log(JSON.stringify(list, null, 2));
      return;
    }
    if (!list.length) {
      io.log(cliText("No isolated account profiles yet", "尚未创建任何隔离账号档案"));
      return;
    }
    for (const p of list) {
      io.log(
        terminalText(
          `${p.id} · ${p.executor} · ${p.name} · ${p.mode === "managed" ? cliText("managed", "托管目录") : cliText("external", "外部挂载")} · ${p.directory}`,
        ),
      );
    }
    return;
  }

  if (action === "create") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        executor: { type: "string" },
        name: { type: "string" },
        mode: { type: "string" },
        directory: { type: "string" },
        "no-clone": { type: "boolean" },
        env: { type: "string", multiple: true },
        json: { type: "boolean" },
      },
    });
    const rawExecutor = values.executor ?? positionals[0];
    const name = (values.name ?? (values.executor ? positionals[0] : positionals[1]))?.trim();
    if (!rawExecutor || !name) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles create <executor> <name> [--mode managed|external] [--directory <dir>] [--no-clone] [--env KEY=VALUE]",
          "用法：ramulus agents profiles create <executor> <name> [--mode managed|external] [--directory <dir>] [--no-clone] [--env KEY=VALUE]",
        ),
      );
    }
    const execParsed = ExecutorId.safeParse(rawExecutor);
    if (!execParsed.success)
      throw new Error(cliText(`Unknown executor: ${rawExecutor}`, `未知的执行器：${rawExecutor}`));
    const mode = values.mode ?? (values.directory ? "external" : "managed");
    if (mode !== "managed" && mode !== "external") {
      throw new Error(
        cliText(
          `Invalid profile mode: ${mode} (expected managed | external)`,
          `无效的档案模式：${mode}（支持 managed | external）`,
        ),
      );
    }
    const envOverrides = parseProfileEnvPairs(values.env);
    const created =
      mode === "external"
        ? (() => {
            if (!values.directory?.trim()) {
              throw new Error(
                cliText("External profiles require --directory <dir>", "外部挂载档案必须提供 --directory <dir>"),
              );
            }
            return client.profiles.create({
              mode: "external",
              executor: execParsed.data,
              name,
              directory: values.directory.trim(),
              ...(envOverrides ? { envOverrides } : {}),
            });
          })()
        : client.profiles.create({
            mode: "managed",
            executor: execParsed.data,
            name,
            cloneBaseConfig: !values["no-clone"],
            ...(envOverrides ? { envOverrides } : {}),
          });
    const profile = await created;
    if (values.json) {
      io.log(JSON.stringify(profile, null, 2));
      return;
    }
    io.log(
      terminalText(
        `${cliText("✓ Created isolated profile ", "✓ 已创建隔离档案 ")}${profile.id} · ${profile.executor} · ${profile.name} · ${profile.directory}`,
      ),
    );
    return;
  }

  if (action === "probe") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const profileId = positionals[0]?.trim();
    if (!profileId || positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles probe <profileId> [--json]",
          "用法：ramulus agents profiles probe <profileId> [--json]",
        ),
      );
    }
    const res = await client.profiles.probe(profileId);
    if (values.json) {
      io.log(JSON.stringify(res, null, 2));
      return;
    }
    const acct = res.account
      ? (res.account.displayName ?? res.account.email ?? res.account.provider)
      : cliText("Not signed in", "未登录");
    io.log(terminalText(`${profileId} · ${res.state} · ${acct}`));
    return;
  }

  if (action === "delete" || action === "remove") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const profileId = positionals[0]?.trim();
    if (!profileId || positionals.length > 1) {
      throw new Error(
        cliText(
          "Usage: ramulus agents profiles delete <profileId>",
          "用法：ramulus agents profiles delete <profileId>",
        ),
      );
    }
    await client.profiles.remove(profileId);
    if (values.json) {
      io.log(JSON.stringify({ deleted: true, id: profileId }, null, 2));
      return;
    }
    io.log(terminalText(`${cliText("Deleted isolated profile ", "已删除隔离档案 ")}${profileId}`));
    return;
  }
}

export async function runVaultCommand(args: string[], client: HostClient, io: CliIo): Promise<unknown> {
  const vault = client.vault;
  if (!vault) {
    throw new Error(
      cliText(
        "Credential Vault requires the local Host or a device grant with admin access",
        "凭据保险库需要本机 Host 或具备 admin 权限的设备授权",
      ),
    );
  }
  const [action, ...rest] = args;
  if (!action || action === "list") {
    if (rest.length) throw new Error(cliText("Expected vault list", "请使用 vault list"));
    const list = await vault.list();
    if (!list.length) {
      io.log(cliText("No credentials stored in Vault", "凭据保险库中暂无凭据"));
      return list;
    }
    for (const c of list) {
      io.log(
        terminalText(
          `${c.id} · ${c.label} · ${c.provider} (${c.kind}) · ${c.hint} · ${c.verifyStatus}${c.baseUrl ? ` · ${c.baseUrl}` : ""}`,
        ),
      );
      if (c.usedBy.length) io.log(terminalText(cliList(c.usedBy.map((ref) => ref.label))));
      if (c.referenceVersion) io.log(terminalText(`  --review-version ${c.referenceVersion}`));
    }
    return list;
  }
  if (action === "status" || action === "recheck" || action === "restore") {
    if (rest.length) throw new Error(cliText("Unexpected vault arguments", "凭据库参数有误"));
    const st = action === "status" ? await vault.status() : await vault.recover?.(action);
    if (!st) throw new Error(cliText("Update the Host to recover the vault.", "请升级主机后再恢复凭据库。"));
    if (st.state) io.log(cliText(`Vault state · ${st.state}`, `凭据库状态 · ${st.state}`));
    if (st.canRestore)
      io.log(
        cliText(
          "Use vault restore for the verified backup of this version.",
          "可用 vault restore 恢复与当前版本一致的备份。",
        ),
      );
    if (action !== "status" && st.state !== "ready" && st.state !== "empty") io.setExitCode(1);
    io.log(
      cliText(
        `Vault security: ${st.securityLevel} · Stored credentials: ${st.credentialCount}`,
        `保险库安全等级：${st.securityLevel} · 已存储凭据：${st.credentialCount} 项`,
      ),
    );
    for (const svc of st.localServices) {
      io.log(terminalText(`  ${cliText("Local service: ", "本机服务：")}${svc.name} · ${svc.baseUrl} · ${svc.detail}`));
    }
    return st;
  }
  if (action === "add") {
    if (
      rest.some(
        (arg) =>
          arg === "--secret" || arg === "--api-key" || arg.startsWith("--secret=") || arg.startsWith("--api-key="),
      )
    ) {
      throw new Error(
        cliText(
          "For security, secrets must be passed via --secret-stdin rather than CLI arguments",
          "出于安全原因，密钥只能通过 --secret-stdin 从标准输入读取，不能放在命令行参数中",
        ),
      );
    }
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        label: { type: "string" },
        provider: { type: "string" },
        kind: { type: "string" },
        "base-url": { type: "string" },
        region: { type: "string" },
        "secret-stdin": { type: "boolean" },
      },
    });
    if (positionals.length || !values.label?.trim() || !values.provider?.trim() || !values["secret-stdin"]) {
      throw new Error(
        cliText(
          "Usage: ramulus vault add --label <name> --provider <provider> [--kind api_key|custom_gateway|cloud_iam|mcp_secret] [--base-url <url>] [--region <region>] --secret-stdin",
          "用法：ramulus vault add --label <名称> --provider <服务商> [--kind api_key|custom_gateway|cloud_iam|mcp_secret] [--base-url <地址>] [--region <区域>] --secret-stdin",
        ),
      );
    }
    const kindParsed = HostCredentialKind.safeParse(values.kind ?? "api_key");
    if (!kindParsed.success) {
      throw new Error(cliText(`Invalid credential kind: ${values.kind}`, `无效的凭据类型：${values.kind}`));
    }
    const secret = (await io.readStdin()).trim();
    if (!secret) throw new Error(cliText("No secret was read from stdin", "从标准输入未读取到有效密钥"));
    const created = await vault.create({
      label: values.label.trim(),
      provider: values.provider.trim(),
      kind: kindParsed.data,
      secrets: { apiKey: secret },
      ...(values["base-url"] ? { baseUrl: values["base-url"].trim() } : {}),
      ...(values.region ? { region: values.region.trim() } : {}),
    });
    io.log(
      terminalText(
        `${cliText("✓ Saved credential ", "✓ 已保存凭据 ")}${created.id} · ${created.label} · ${created.provider} · ${created.hint}`,
      ),
    );
    return created;
  }
  if (action === "verify" && rest.length === 1 && rest[0]) {
    const res = await vault.verify(rest[0]);
    const modelSuffix = res.models.length
      ? cliText(
          ` (${res.models.length} ${res.models.length === 1 ? "model" : "models"})`,
          ` (${res.models.length} 个模型)`,
        )
      : "";
    io.log(terminalText(`${res.ok ? "✓" : "✗"} ${res.message}${modelSuffix}`));
    if (!res.ok) io.setExitCode(1);
    return { ok: res.ok, modelCount: res.models.length };
  }
  if (action === "remove" && rest[0]) {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { force: { type: "boolean" }, "review-version": { type: "string" } },
    });
    const id = positionals[0];
    if (!id || positionals.length !== 1)
      throw new Error(
        cliText(
          "Usage: ramulus vault remove <id> [--force --review-version <version>]",
          "用法：ramulus vault remove <id> [--force --review-version <version>]",
        ),
      );
    try {
      const referenceVersion = values["review-version"];
      if (values.force && !referenceVersion)
        throw new Error(
          cliText(
            "Review vault list and supply --review-version before unbinding.",
            "请先查看 vault list，并提供 --review-version 再解绑。",
          ),
        );
      if (referenceVersion && !/^[a-f0-9]{64}$/.test(referenceVersion))
        throw new Error(cliText("Invalid review version.", "复核版本无效。"));
      if (values.force && !(await vault.status()).state)
        throw new Error(cliText("Update the Host before unbinding.", "请升级主机后再解绑。"));
      await vault.remove(id, referenceVersion ? { force: !!values.force, referenceVersion } : undefined);
      io.log(terminalText(`${cliText("Deleted credential ", "已删除凭据 ")}${id}`));
      return { id, deleted: true };
    } catch (err) {
      if (err instanceof HostRequestError && err.code === "credential_in_use") {
        const refs = cliList(err.usedBy?.map((r) => r.label) ?? []) || cliText("existing bindings", "已有绑定");
        io.error(
          terminalText(
            cliText(
              `Credential ${id} is still in use (${refs}). Unbind references first or review vault list before using --force --review-version.`,
              `凭据 ${id} 仍被使用（${refs}）。请先解除引用，或核对 vault list 后用 --force --review-version 解绑并删除。`,
            ),
          ),
        );
        io.setExitCode(1);
        return;
      }
      throw err;
    }
  }
  io.error(
    cliText(
      "Usage: ramulus vault status | recheck | restore | list | add ... --secret-stdin | verify <id> | remove <id> [--force --review-version <version>]",
      "用法：ramulus vault status | recheck | restore | list | add ... --secret-stdin | verify <id> | remove <id> [--force --review-version <version>]",
    ),
  );
  io.setExitCode(2);
}
