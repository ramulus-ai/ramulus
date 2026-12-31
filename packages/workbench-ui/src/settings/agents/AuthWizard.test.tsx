import {
  type AgentAuthClient,
  createClientCacheStorage,
  createHostStore,
  type HostClient,
  HostRequestError,
} from "@ramulus/client";
import type { AuthSessionEvent, AuthSessionView, ExecutorInfo } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import type { DestDef } from "../../shell/types.ts";
import { createUiStore, type DestId, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { openAuthWizard } from "./AuthWizard.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeHarness(opts: {
  agentAuth: AgentAuthClient;
  client?: (base: HostClient) => Partial<HostClient>;
  platform?: WorkbenchPlatform;
  getStepUpStatus?: () => Promise<{ elevated: boolean; expiresAt: number | null; loopback: boolean }>;
  startStepUp?: () => Promise<{ challengeId: string; expiresAt: number; code?: string }>;
  verifyStepUp?: (input: {
    code: string;
  }) => Promise<{ elevated: boolean; expiresAt: number | null; loopback: boolean }>;
}) {
  const base = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(
    {
      ...base,
      ...opts.client?.(base),
      agentAuth: opts.agentAuth,
      ...(opts.getStepUpStatus ? { getStepUpStatus: opts.getStepUpStatus } : {}),
      ...(opts.startStepUp ? { startStepUp: opts.startStepUp } : {}),
      ...(opts.verifyStepUp ? { verifyStepUp: opts.verifyStepUp } : {}),
    },
    opts.client ? { cache: createClientCacheStorage({ disableIdb: true }) } : undefined,
  );
  const ui = createUiStore(null);
  const i18n = createI18n("zh-CN");
  const platform: WorkbenchPlatform = opts.platform ?? { kind: "desktop", openExternal: vi.fn() };
  let apiRef!: ShellApi;

  function Trigger({ onReady }: { onReady: (api: ShellApi) => void }) {
    const overlays = useOverlays();
    useEffect(() => {
      const api = createShellApi({
        host: store,
        ui,
        overlays,
        platform,
        t: (key, values) => translate(i18n, key, values),
        dests: { workbench: workbenchDest() } as unknown as Record<DestId, DestDef>,
        actions: (shellApi) => createWorkbenchActions(shellApi),
      });
      apiRef = api;
      onReady(api);
    }, [onReady, overlays]);
    return null;
  }

  return {
    base,
    store,
    renderWithTrigger(onReady: (api: ShellApi) => void) {
      return render(
        <I18nProvider i18n={i18n}>
          <UiContext.Provider value={ui}>
            <HostProvider store={store}>
              <OverlayProvider>
                <Trigger onReady={onReady} />
                <OverlayLayer />
              </OverlayProvider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );
    },
    getApi: () => apiRef,
  };
}

const seededCred = {
  id: "cred-magpie",
  provider: "magpie",
  kind: "custom_gateway" as const,
  label: "Magpie Local Gateway",
  hint: "mp-***",
  baseUrl: "http://127.0.0.1:3425/v1",
  region: null,
  headerNames: [],
  verifyStatus: "ok" as const,
  lastVerifiedAt: 1,
  usedBy: [],
  createdAt: 1,
  updatedAt: 1,
};

const piExecutor: ExecutorInfo = {
  id: "pi",
  name: "Pi",
  kind: "external",
  protocol: "RPC",
  readiness: {
    status: "needs-login",
    version: "1.6.0",
    binary: "/usr/local/bin/pi",
    message: null,
    loginCommand: "pi auth login <provider>",
    models: [],
  },
  auth: {
    topology: "multi-provider",
    state: "unauthenticated",
    accounts: [],
    activeAccountId: null,
    canSwitchAccount: false,
    canLogout: false,
    supportsIsolatedProfiles: true,
    manualCommand: "pi auth login <provider>",
    lastCheckedAt: 0,
    methods: [
      {
        id: "auth_pty",
        channel: "auth_pty",
        label: "Pi Provider Interactive Login",
        description: "Sign in per provider",
        provider: "anthropic",
        remoteCompatible: true,
        recommendedForLocal: true,
        recommendedForRemote: false,
        fields: [
          {
            key: "provider",
            label: "Provider",
            kind: "select",
            required: true,
            defaultValue: "anthropic",
            options: [
              { value: "anthropic", label: "Anthropic" },
              { value: "openai", label: "OpenAI" },
            ],
          },
        ],
      },
      {
        id: "pi_device_code",
        channel: "cli_device_code",
        label: "Pi Headless Sign-In",
        description: "Headless device sign-in",
        provider: "anthropic",
        remoteCompatible: true,
        recommendedForLocal: false,
        recommendedForRemote: false,
        fields: [
          {
            key: "provider",
            label: "Provider",
            kind: "select",
            required: true,
            defaultValue: "anthropic",
            options: [
              { value: "anthropic", label: "Anthropic" },
              { value: "openai", label: "OpenAI" },
            ],
          },
        ],
      },
      {
        id: "api_key",
        channel: "api_key",
        label: "Provider API Key",
        description: "Store in Vault",
        provider: "anthropic",
        remoteCompatible: true,
        recommendedForLocal: false,
        recommendedForRemote: true,
        fields: [
          {
            key: "provider",
            label: "Provider",
            kind: "select",
            required: true,
            defaultValue: "anthropic",
            options: [
              { value: "anthropic", label: "Anthropic" },
              { value: "openai", label: "OpenAI" },
            ],
          },
          { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-..." },
          { key: "baseUrl", label: "Base URL", kind: "url", required: false, placeholder: "https://..." },
        ],
      },
    ],
  },
  capabilities: {
    permissionRequests: true,
    permissionModes: ["auto"],
    questions: true,
    plans: false,
    cancel: true,
    steer: true,
    resume: true,
    fork: true,
    modelCatalog: true,
  },
};

function authView(overrides: Partial<AuthSessionView>): AuthSessionView {
  return {
    id: "test-session",
    executor: "pi",
    profileId: null,
    methodId: "pi_device_code",
    channel: "cli_device_code",
    state: "awaiting_device_code",
    browserUrl: null,
    deviceCode: null,
    detectedAssist: null,
    account: null,
    modelCount: null,
    warning: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function mockAuthClient(start: AgentAuthClient["start"]): AgentAuthClient {
  return {
    start,
    get: vi.fn(),
    events: async function* (_id, signal) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    input: vi.fn(),
    resize: vi.fn(),
    callbackRelay: vi.fn(),
    cancel: vi.fn().mockResolvedValue(authView({ state: "cancelled" })),
    switchAccount: vi.fn(),
    logout: vi.fn(),
  };
}

describe("AuthWizard", () => {
  it.each(["device", "key"])(
    "keeps the reviewed login when submitting a %s method and reports drift",
    async (method) => {
      const choice = piExecutor.auth!.methods[method === "key" ? 2 : 1]!;
      const executor = { ...piExecutor, auth: { ...piExecutor.auth!, methods: [choice] } };
      const start = vi
        .fn<AgentAuthClient["start"]>()
        .mockRejectedValue(new HostRequestError(409, "account_changed", "Conflict"));
      const h = makeHarness({ agentAuth: mockAuthClient(start) });
      const expectedLogin = { bindingRevision: 123, profileRevision: null };
      const view = h.renderWithTrigger((api) =>
        openAuthWizard(api, { executor, settingsLogin: { expectedLogin, replacesCredential: true } }),
      );
      try {
        const dlg = within(await screen.findByRole("dialog"));
        expect(await dlg.findByText(/可能替换默认凭据/)).toBeTruthy();
        expect(start).not.toHaveBeenCalled();
        fireEvent.click(dlg.getByRole("button", { name: "继续" }));
        if (method === "key") {
          fireEvent.change(await dlg.findByLabelText("API Key / 令牌"), { target: { value: "example-value" } });
          fireEvent.click(dlg.getByRole("button", { name: "验证并保存" }));
        }
        expect(await dlg.findByText("所选登录已变化，请先核对当前账号再重试。")).toBeTruthy();
        expect(start).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ methodId: choice.id, expectedLogin }));
      } finally {
        view.unmount();
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("waits for deferred methods, offers retry and never starts a fallback sign-in", async () => {
    const start = vi.fn();
    const h = makeHarness({ agentAuth: mockAuthClient(start) });
    const executor = { ...piExecutor, deferredSetup: "setup-v1", auth: { ...piExecutor.auth!, methods: [] } };
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    h.store.ensureExecutorSetup = load;
    const state = h.store.getState();
    vi.spyOn(h.store, "getState").mockReturnValue({ ...state, executors: [piExecutor] });
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor }));
    try {
      const retry = await screen.findByRole("button", { name: "重试" });
      expect(screen.queryAllByRole("radio")).toHaveLength(0);
      fireEvent.click(retry);
      expect((await screen.findAllByRole("radio")).length).toBeGreaterThan(0);
      expect(load).toHaveBeenCalledTimes(2);
      expect(start).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each([
    { error: null, requiresLogin: false, hint: "agy acp --login" },
    { error: "Sign-in required", requiresLogin: true, hint: "agy acp --login" },
    { error: "Could not verify the Antigravity sign-in.", requiresLogin: false, hint: "刷新账号状态" },
  ])(
    "explains a failed native Antigravity login ($error) without falling back to its label",
    async ({ error, requiresLogin, hint }) => {
      const method = {
        ...piExecutor.auth!.methods[0]!,
        id: "oauth-personal",
        channel: "acp_authenticate" as const,
        fields: [],
      };
      const executor = {
        ...piExecutor,
        id: "agy",
        name: "Antigravity",
        auth: {
          ...piExecutor.auth!,
          methods: [
            method,
            piExecutor.auth!.methods[2]!,
            { ...piExecutor.auth!.methods[0]!, recommendedForLocal: false, fields: [] },
          ],
        },
      };
      const start = vi.fn<AgentAuthClient["start"]>().mockResolvedValue(
        authView({
          executor: "agy",
          methodId: method.id,
          channel: method.channel,
          state: "failed",
          error,
          requiresLogin,
        }),
      );
      const h = makeHarness({ agentAuth: mockAuthClient(start) });
      const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor }));
      try {
        const dlg = within(await screen.findByRole("dialog", { name: "登录 Antigravity" }));
        fireEvent.click(dlg.getByRole("button", { name: "继续" }));
        expect((await dlg.findByRole("alert")).textContent).toContain(hint);
        const fallback = !error;
        fireEvent.click(dlg.getByRole("button", { name: fallback ? "使用 Google 账号登录" : "重试" }));
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
        expect(start.mock.calls[1]?.[0].methodId).toBe(fallback ? "auth_pty" : "oauth-personal");
      } finally {
        view.unmount();
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("keeps Antigravity sign-in and recovery scoped to the selected profile", async () => {
    const executor = {
      ...piExecutor,
      id: "agy",
      name: "Antigravity",
      auth: {
        ...piExecutor.auth!,
        methods: [{ ...piExecutor.auth!.methods[0]!, fields: [] }, piExecutor.auth!.methods[2]!],
      },
    };
    const start = vi.fn<AgentAuthClient["start"]>().mockResolvedValue(
      authView({
        executor: "agy",
        methodId: "auth_pty",
        channel: "auth_pty",
        profileId: "prof-work",
        state: "failed",
        requiresLogin: true,
      }),
    );
    const h = makeHarness({ agentAuth: mockAuthClient(start) });
    const onSuccess = vi.fn();
    const view = h.renderWithTrigger((api) =>
      openAuthWizard(api, {
        executor,
        profileId: "prof-work",
        profileName: "Work",
        profileMode: "external",
        onSuccess,
      }),
    );
    try {
      const dlg = within(await screen.findByRole("dialog", { name: "登录 Antigravity" }));
      expect(dlg.getByText("独立档案：Work")).toBeTruthy();
      expect(dlg.getAllByRole("radio")).toHaveLength(1);
      expect(dlg.queryByText("导入已有凭据")).toBeNull();
      fireEvent.click(dlg.getByRole("button", { name: "继续" }));
      expect(await dlg.findByText("登录未能完成")).toBeTruthy();
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ executor: "agy", profileId: "prof-work", methodId: "auth_pty" }),
      );
      expect(onSuccess).not.toHaveBeenCalled();
      expect(dlg.getByRole("button", { name: "检测状态" })).toBeTruthy();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("keeps import out of keyboard method selection and returns to the selected method", async () => {
    const start = vi.fn();
    const h = makeHarness({ agentAuth: mockAuthClient(start) });
    const executor = { ...piExecutor, id: "codex", name: "Codex" };
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor }));
    try {
      const dlg = within(await screen.findByRole("dialog", { name: "登录 Codex" }));
      const methods = dlg.getAllByRole("radio");
      expect(methods).toHaveLength(3);
      methods.at(-1)?.focus();
      fireEvent.keyDown(methods.at(-1)!, { key: "ArrowDown" });
      expect(methods[0]?.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(dlg.getByRole("radio", { name: /API Key/ }));
      fireEvent.click(dlg.getByRole("button", { name: "导入已有凭据" }));
      fireEvent.click(dlg.getByRole("button", { name: "上一步" }));
      expect(dlg.getByRole("radio", { name: /API Key/ }).getAttribute("aria-checked")).toBe("true");
      expect(start).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("goes straight to credentials for a single API key", async () => {
    const executor = { ...piExecutor, auth: { ...piExecutor.auth!, methods: [piExecutor.auth!.methods[2]!] } };
    const start = vi.fn();
    const h = makeHarness({ agentAuth: mockAuthClient(start) });
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor }));
    try {
      const dlg = within(await screen.findByRole("dialog"));
      expect(dlg.getByLabelText("API Key / 令牌").getAttribute("type")).toBe("password");
      expect(dlg.queryByRole("radio")).toBeNull();
      expect(start).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("recovers a failed auto-start and resumes the same session after the verification stream breaks", async () => {
    const method = { ...piExecutor.auth!.methods[0]!, fields: [] };
    const executor = { ...piExecutor, auth: { ...piExecutor.auth!, methods: [method] } };
    const base = authView({ channel: "auth_pty", methodId: method.id, state: "verifying" });
    const start = vi
      .fn<AgentAuthClient["start"]>()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue(base);
    const authClient = mockAuthClient(start);
    let attempts = 0;
    authClient.events = async function* (id) {
      expect(id).toBe(base.id);
      if (++attempts === 1) throw new Error("Disconnected");
      yield { type: "auth.state", session: { ...base, state: "succeeded" } };
    };
    const h = makeHarness({ agentAuth: authClient });
    const onSuccess = vi.fn();
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor, onSuccess }));
    try {
      const dlg = within(await screen.findByRole("dialog"));
      expect(await dlg.findByText("登录未能完成")).toBeTruthy();
      fireEvent.click(dlg.getByRole("button", { name: "重试" }));
      expect(await dlg.findByText("登录状态更新中断")).toBeTruthy();
      fireEvent.click(dlg.getByRole("button", { name: "重试" }));
      expect(await dlg.findByText("Pi 已就绪")).toBeTruthy();
      expect(start).toHaveBeenCalledTimes(2);
      expect(attempts).toBe(2);
      expect(authClient.cancel).not.toHaveBeenCalled();
      expect(onSuccess).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("retries only with the profile revision issued by this sign-in", async () => {
    const method = { ...piExecutor.auth!.methods[1]!, channel: "protocol_device_code" as const, fields: [] };
    const executor = { ...piExecutor, auth: { ...piExecutor.auth!, methods: [method] } };
    const expectedLogin = { bindingRevision: 8, profileRevision: "initial" };
    const loginUpdate = { bindingRevision: 8, profileRevision: "pending" };
    const failed = authView({
      channel: method.channel,
      profileId: "reviewed",
      state: "expired",
      error: "Please retry",
      loginUpdate,
    });
    const start = vi
      .fn<AgentAuthClient["start"]>()
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ ...failed, id: "retry" });
    const h = makeHarness({ agentAuth: mockAuthClient(start) });
    const view = h.renderWithTrigger((api) =>
      openAuthWizard(api, {
        executor,
        profileId: "reviewed",
        profileName: "Review",
        settingsLogin: { expectedLogin, replacesCredential: false },
      }),
    );
    try {
      const dlg = within(await screen.findByRole("dialog"));
      fireEvent.click(await dlg.findByRole("button", { name: "继续" }));
      fireEvent.click(await dlg.findByRole("button", { name: "重试" }));
      await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ profileId: "reviewed", expectedLogin }));
      expect(start).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ profileId: "reviewed", expectedLogin: loginUpdate }),
      );
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("retires expired device codes and lets people copy a fresh code without launching a browser", async () => {
    const method = { ...piExecutor.auth!.methods[1]!, channel: "protocol_device_code" as const, fields: [] };
    const executor = { ...piExecutor, auth: { ...piExecutor.auth!, methods: [method] } };
    const deviceCode = {
      verificationUrl: "https://example.org/device",
      userCode: "ABCD1234",
      expiresAt: Date.now() - 1,
    };
    const expired = authView({ deviceCode, channel: method.channel });
    const fresh = { ...expired, id: "new-session", deviceCode: { ...deviceCode, expiresAt: Date.now() + 90_000 } };
    const start = vi.fn<AgentAuthClient["start"]>().mockResolvedValueOnce(expired).mockResolvedValueOnce(fresh);
    const agentAuth = mockAuthClient(start);
    const openExternal = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    const h = makeHarness({ agentAuth, platform: { kind: "desktop", openExternal } });
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor }));
    try {
      const dlg = within(await screen.findByRole("dialog"));
      expect(await dlg.findByText("设备码已过期")).toBeTruthy();
      expect(dlg.queryByText(deviceCode.userCode)).toBeNull();
      fireEvent.click(dlg.getByRole("button", { name: "重试" }));
      expect(await dlg.findByText(deviceCode.userCode)).toBeTruthy();
      expect(agentAuth.cancel).toHaveBeenCalledWith(expired.id);
      fireEvent.click(dlg.getByRole("button", { name: "复制" }));
      expect(await dlg.findByText("已复制验证码")).toBeTruthy();
      expect(clipboard).toHaveBeenCalledWith(deviceCode.userCode);
      expect(openExternal).not.toHaveBeenCalled();
      fireEvent.click(dlg.getByRole("button", { name: "复制验证码并打开浏览器" }));
      expect(openExternal).toHaveBeenCalledWith(deviceCode.verificationUrl);
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("localizes methods, shows at most one Recommended badge, renders dynamic provider fields, and supports API key verify retry + save anyway", async () => {
    const startMock = vi
      .fn<AgentAuthClient["start"]>()
      .mockRejectedValueOnce(new Error("HTTP 401: invalid_api_key"))
      .mockResolvedValueOnce({
        id: "auth-ok",
        executor: "pi",
        profileId: null,
        methodId: "api_key",
        channel: "api_key",
        state: "succeeded",
        browserUrl: null,
        deviceCode: null,
        detectedAssist: null,
        account: {
          id: "pi:openai",
          provider: "openai",
          source: "host_vault",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "Pi (openai)",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        },
        modelCount: 4,
        warning: null,
        error: null,
        createdAt: 1,
        updatedAt: 2,
      });

    const agentAuth: AgentAuthClient = {
      start: startMock,
      get: vi.fn(),
      events: async function* () {},
      input: vi.fn(),
      resize: vi.fn(),
      callbackRelay: vi.fn(),
      cancel: vi.fn(),
      switchAccount: vi.fn(),
      logout: vi.fn(),
    };

    const h = makeHarness({ agentAuth });
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor: piExecutor }));
    try {
      const dlg = await screen.findByRole("dialog", { name: "登录 Pi" });

      // Localized Chinese method titles and exactly ONE "推荐" badge
      expect(within(dlg).getAllByText("推荐")).toHaveLength(1);
      expect(within(dlg).getByText("API Key / 自定义网关")).toBeTruthy();

      // Select API Key method and click Continue
      fireEvent.click(within(dlg).getByRole("radio", { name: /API Key \/ 自定义网关/ }));
      fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));

      // Dynamic provider pills rendered; saveToVault toggle hidden because Pi requires Vault
      fireEvent.click(within(dlg).getByRole("button", { name: "OpenAI" }));
      expect(within(dlg).queryByText("同时存入 Host 凭据保险库供其它 Agent 复用")).toBeNull();

      fireEvent.change(within(dlg).getByLabelText("API Key / 令牌"), { target: { value: "sk-test-123" } });

      // First submit calls verify: true and on failure offers "仍要保存（跳过在线校验）"
      await act(async () => {
        fireEvent.click(within(dlg).getByRole("button", { name: "验证并保存" }));
      });
      expect(startMock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          executor: "pi",
          methodId: "api_key",
          provider: "openai",
          verify: true,
          saveToVault: true,
          inputs: expect.objectContaining({ provider: "openai", apiKey: "sk-test-123" }),
        }),
      );

      const saveAnywayBtn = await within(dlg).findByRole("button", { name: "仍要保存（跳过在线校验）" });
      await act(async () => {
        fireEvent.click(saveAnywayBtn);
      });
      expect(startMock).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          provider: "openai",
          verify: false,
        }),
      );

      // Step 3 done shows refreshed account & model count
      expect(await within(dlg).findByText("Pi 已就绪")).toBeTruthy();
      expect(within(dlg).getByText(/Pi \(openai\).*4/)).toBeTruthy();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it.each(["save", "bind", "recover"])(
    "passes the confirmed Magpie binding revision to Factory sign-in after %s",
    async (mode) => {
      const baseUrl = "http://127.0.0.1:3425/v1";
      const executor: ExecutorInfo = {
        ...piExecutor,
        id: "factory-droid",
        name: "Factory Droid",
        protocol: "ACP",
        accountRoutingVersion: 1,
        accountLifecycle: { reviewedBindings: true },
        auth: {
          ...piExecutor.auth!,
          manualCommand: "droid",
          methods: [
            { ...piExecutor.auth!.methods[0]!, fields: [], provider: "factory" },
            {
              id: "magpie_gateway",
              label: "Magpie",
              description: "Local gateway",
              channel: "api_key",
              provider: "magpie",
              recommendedForLocal: false,
              recommendedForRemote: false,
              remoteCompatible: true,
              fields: [
                { key: "baseUrl", label: "URL", kind: "url", required: true, defaultValue: baseUrl },
                { key: "factoryApiKey", label: "Factory", kind: "secret", required: false },
              ],
            },
          ],
        },
      };
      const start = vi.fn().mockResolvedValue({
        id: "auth-gw",
        executor: executor.id,
        methodId: "magpie_gateway",
        channel: "api_key",
        state: "succeeded",
        requiresLogin: true,
        loginUpdate: { bindingRevision: 902, profileRevision: null },
        modelCount: 79,
      });
      const preview = {
        status: "preview",
        executor: executor.id,
        action: "bind",
        version: "b".repeat(64),
        reviewProtocol: 1,
      };
      const receipt = { ...preview, status: "applied", binding: { id: "factory-default", updatedAt: 903 } };
      const review = vi.fn().mockResolvedValueOnce(preview);
      if (mode === "recover") review.mockRejectedValueOnce(new Error("Lost response"));
      else review.mockResolvedValueOnce(receipt);
      const recoverReview = vi.fn().mockResolvedValue(receipt);
      const h = makeHarness({
        client: (base) => ({
          snapshot: async () => {
            const snap = await base.snapshot();
            return {
              ...snap,
              host: { ...snap.host, dataEpoch: `factory-${mode}` },
              executors: [executor],
              executorBindings: [],
              vaultCredentials: mode === "save" ? [] : [seededCred],
            };
          },
          bindings: { ...base.bindings!, review, recoverReview },
          vault: { ...base.vault!, verify: vi.fn().mockResolvedValue({ ok: true, models: ["one"] }) },
        }),
        agentAuth: {
          start,
          get: vi.fn(),
          events: async function* () {},
          input: vi.fn(),
          resize: vi.fn(),
          callbackRelay: vi.fn(),
          cancel: vi.fn(),
          switchAccount: vi.fn(),
          logout: vi.fn(),
        },
      });
      h.store.start();
      await vi.waitFor(() => expect(h.store.getState().connection).toBe("live"));
      const view = h.renderWithTrigger((api) =>
        openAuthWizard(api, {
          executor,
          settingsLogin: { expectedLogin: { bindingRevision: null, profileRevision: null }, replacesCredential: false },
        }),
      );
      try {
        const dlg = await screen.findByRole("dialog", { name: "登录 Factory Droid" });
        fireEvent.click(within(dlg).getByRole("radio", { name: /Magpie/ }));
        fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));
        expect(await within(dlg).findByLabelText(/Factory API Key/)).toBeTruthy();
        if (mode === "save") {
          fireEvent.click(within(dlg).getByRole("button", { name: "验证并保存" }));
        } else {
          fireEvent.click(await within(dlg).findByRole("button", { name: /Magpie Local Gateway/ }));
          fireEvent.click(await screen.findByRole("button", { name: "保存" }));
          if (mode === "recover") {
            fireEvent.click(await within(dlg).findByRole("button", { name: "核对结果" }));
            await waitFor(() =>
              expect(recoverReview).toHaveBeenCalledWith(review.mock.calls[1]![2], review.mock.calls[1]![0]),
            );
          }
          await waitFor(() => expect(review).toHaveBeenCalledTimes(2));
        }
        expect(await within(dlg).findByText("已保存 Magpie 设置")).toBeTruthy();
        expect(within(dlg).getByText(mode === "save" ? /模型目录（79）/ : /模型目录（1）/)).toBeTruthy();
        expect(within(dlg).getByText(/也需登录 Factory/)).toBeTruthy();
        if (mode === "save")
          expect(start).toHaveBeenCalledWith(
            expect.objectContaining({ verify: true, methodId: "magpie_gateway", inputs: { baseUrl } }),
          );
        fireEvent.click(within(dlg).getByRole("button", { name: "登录" }));
        expect((await within(dlg).findByRole("radio", { name: /官方交互终端登录/ })).getAttribute("aria-checked")).toBe(
          "true",
        );
        const priorStarts = mode === "save" ? 1 : 0;
        expect(start).toHaveBeenCalledTimes(priorStarts);
        fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));
        await waitFor(() => expect(start).toHaveBeenCalledTimes(priorStarts + 1));
        expect(start).toHaveBeenNthCalledWith(
          priorStarts + 1,
          expect.objectContaining({
            methodId: "auth_pty",
            expectedLogin: { bindingRevision: mode === "save" ? 902 : 903, profileRevision: null },
          }),
        );
      } finally {
        view.unmount();
        h.store.stop();
        h.base.dispose();
      }
    },
  );

  it("handles cli_device_code fetching -> code hero -> failed retry & switch method cleanly", async () => {
    let pushEvent!: (ev: AuthSessionEvent) => void;
    const baseSession = authView({});

    const startMock = vi.fn<AgentAuthClient["start"]>().mockResolvedValue(baseSession);
    const cancelMock = vi.fn<AgentAuthClient["cancel"]>().mockResolvedValue({ ...baseSession, state: "cancelled" });
    const agentAuth: AgentAuthClient = {
      start: startMock,
      get: vi.fn(),
      events: async function* (_id, signal) {
        while (!signal.aborted) {
          const ev = await new Promise<AuthSessionEvent | null>((resolve) => {
            pushEvent = resolve;
            signal.addEventListener("abort", () => resolve(null), { once: true });
          });
          if (!ev) break;
          yield ev;
        }
      },
      input: vi.fn(),
      resize: vi.fn(),
      callbackRelay: vi.fn(),
      cancel: cancelMock,
      switchAccount: vi.fn(),
      logout: vi.fn(),
    };

    const h = makeHarness({ agentAuth });
    const view = h.renderWithTrigger((api) => openAuthWizard(api, { executor: piExecutor }));
    try {
      const dlg = await screen.findByRole("dialog", { name: "登录 Pi" });
      fireEvent.click(within(dlg).getByRole("radio", { name: /Pi 无浏览器远程登录/ }));
      await act(async () => {
        fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));
      });

      // Initially shows fetching device code state + expandable terminal toggle
      expect(await within(dlg).findByText("正在获取一次性验证码")).toBeTruthy();
      expect(within(dlg).getByRole("button", { name: "展开登录终端" })).toBeTruthy();

      // SSE delivers parsed device code -> switches to Device Code Hero
      await act(async () => {
        pushEvent({
          type: "auth.state",
          session: {
            ...baseSession,
            deviceCode: {
              verificationUrl: "https://auth.pi.example/device",
              userCode: "PIDE-4421",
              expiresAt: Date.now() + 120_000,
            },
          },
        });
      });
      expect(await within(dlg).findByText("PIDE-4421")).toBeTruthy();

      // SSE delivers expired/failed -> stops spinner and shows Retry & Switch Method
      await act(async () => {
        pushEvent({
          type: "auth.state",
          session: {
            ...baseSession,
            state: "failed",
            error: "Sign-in command exited (exit code 1)",
          },
        });
      });
      expect(await within(dlg).findByText("登录未能完成")).toBeTruthy();
      expect(within(dlg).getByRole("button", { name: "重试" })).toBeTruthy();
      expect(within(dlg).getByRole("button", { name: "换一种方式" })).toBeTruthy();

      // Clicking "换一种方式" returns to Step 0
      await act(async () => {
        fireEvent.click(within(dlg).getByRole("button", { name: "换一种方式" }));
      });
      expect(await within(dlg).findByText("选择登录方式")).toBeTruthy();
    } finally {
      view.unmount();
      h.store.stop();
      h.base.dispose();
    }
  });

  it("folds secondary methods beyond top 3 into a Disclosure, reviews a saved Vault gateway binding, and supports enlarged PTY expand toggle", async () => {
    const upsertBinding = vi.fn();
    const preview = { status: "preview", executor: "omp", action: "bind", version: "a".repeat(64), reviewProtocol: 1 };
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, status: "applied" });
    const startMock = vi.fn<AgentAuthClient["start"]>().mockResolvedValue({
      id: "auth-pty-1",
      executor: "omp",
      profileId: null,
      methodId: "auth_pty",
      channel: "auth_pty",
      state: "awaiting_terminal",
      browserUrl: null,
      deviceCode: null,
      detectedAssist: null,
      account: null,
      modelCount: null,
      warning: null,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    });
    const agentAuth: AgentAuthClient = {
      start: startMock,
      get: vi.fn(),
      events: async function* () {
        await new Promise(() => {});
      },
      input: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      callbackRelay: vi.fn(),
      cancel: vi.fn().mockResolvedValue({} as AuthSessionView),
      switchAccount: vi.fn(),
      logout: vi.fn(),
    };

    const manyMethodExec: ExecutorInfo = {
      ...piExecutor,
      id: "omp",
      name: "Oh My Pi",
      accountRoutingVersion: 1,
      accountLifecycle: { reviewedBindings: true },
      auth: {
        ...piExecutor.auth!,
        manualCommand: "omp login",
        methods: [
          {
            id: "oauth-personal",
            channel: "acp_authenticate",
            label: "Personal OAuth",
            description: null,
            provider: null,
            remoteCompatible: true,
            recommendedForLocal: true,
            recommendedForRemote: false,
            fields: [],
          },
          {
            id: "api_key",
            channel: "api_key",
            label: "API Key / Gateway",
            description: null,
            provider: "openai",
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: true,
            fields: [
              { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-..." },
              {
                key: "baseUrl",
                label: "Base URL",
                kind: "url",
                required: false,
                placeholder: "http://127.0.0.1:3425/v1",
              },
            ],
          },
          {
            id: "auth_pty",
            channel: "auth_pty",
            label: "Interactive Terminal",
            description: null,
            provider: null,
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: false,
            fields: [],
          },
          {
            id: "oauth-business",
            channel: "acp_authenticate",
            label: "Business OAuth",
            description: null,
            provider: null,
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: false,
            fields: [],
          },
          {
            id: "vertex-ai",
            channel: "acp_authenticate",
            label: "Vertex AI",
            description: null,
            provider: null,
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: false,
            fields: [],
          },
        ],
      },
    };

    const base = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(
      {
        ...base,
        snapshot: async () => {
          const snap = await base.snapshot();
          return {
            ...snap,
            host: { ...snap.host, dataEpoch: "wizard-binding" },
            executors: [manyMethodExec],
            executorBindings: [],
            vaultCredentials: [seededCred],
          };
        },
        agentAuth,
        bindings: {
          list: vi.fn().mockResolvedValue([]),
          upsert: upsertBinding,
          review,
          recoverReview: vi.fn(),
          remove: vi.fn().mockResolvedValue(undefined),
        },
        vault: {
          status: vi.fn().mockResolvedValue({
            securityLevel: "keychain",
            credentialCount: 1,
            localServices: [
              {
                id: "local-ollama",
                kind: "ollama",
                name: "Ollama Local Models",
                baseUrl: "http://127.0.0.1:11434/v1",
                models: ["qwen2.5"],
                healthy: true,
                requiresAuth: false,
                detail: "Running locally",
              },
            ],
          }),
          list: vi.fn().mockResolvedValue([seededCred]),
          create: vi.fn(),
          update: vi.fn(),
          remove: vi.fn(),
          verify: vi.fn(),
        },
      },
      { cache: createClientCacheStorage({ disableIdb: true }) },
    );
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");
    const platform: WorkbenchPlatform = { kind: "desktop", openExternal: vi.fn() };
    let openedOnce = false;
    function ShellHost({ onReady }: { onReady: (api: ShellApi) => void }) {
      const overlays = useOverlays();
      const api = createShellApi({
        host: store,
        ui,
        overlays,
        platform,
        t: (key, values) => translate(i18n, key, values),
        dests: { workbench: workbenchDest() } as unknown as Record<DestId, DestDef>,
        actions: (shellApi) => createWorkbenchActions(shellApi),
      });
      useEffect(() => {
        if (openedOnce) return;
        openedOnce = true;
        onReady(api);
      }, [api, onReady]);
      return (
        <ShellContext.Provider value={api}>
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const view = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <HostProvider store={store}>
            <OverlayProvider>
              <ShellHost onReady={(api) => openAuthWizard(api, { executor: manyMethodExec })} />
            </OverlayProvider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    try {
      const dlg = await screen.findByRole("dialog", { name: "登录 Oh My Pi" });
      expect(dlg.classList.contains("auth-wiz")).toBe(true);
      // Exactly 1 Recommended badge; 2 extra methods folded in Disclosure
      expect(within(dlg).getAllByText("推荐")).toHaveLength(1);
      const moreDisc = dlg.querySelector("details.rm-disc.auth-more-methods");
      expect(moreDisc).toBeTruthy();
      expect(moreDisc?.textContent).toContain("更多方式（2）");

      // Test PTY frame + Expand/Restore toggle
      fireEvent.click(within(dlg).getByRole("radio", { name: /官方交互终端登录/ }));
      await act(async () => {
        fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));
      });
      const expandBtn = await within(dlg).findByRole("button", { name: "放大视窗" });
      const ptyWrap = dlg.querySelector(".auth-pty-wrap");
      expect(ptyWrap?.getAttribute("data-expanded")).toBeNull();
      fireEvent.click(expandBtn);
      expect(ptyWrap?.getAttribute("data-expanded")).toBe("true");
      expect(within(dlg).getByRole("button", { name: "恢复大小" })).toBeTruthy();

      // Return to Step 0, pick API Key / Custom Gateway, and review the saved gateway before binding.
      await act(async () => {
        fireEvent.click(within(dlg).getByRole("button", { name: "上一步" }));
      });
      fireEvent.click(within(dlg).getByRole("radio", { name: /API Key \/ 自定义网关/ }));
      fireEvent.click(within(dlg).getByRole("button", { name: "继续" }));

      const magpieChip = await within(dlg).findByRole("button", { name: /Magpie Local Gateway/ });
      await act(async () => {
        fireEvent.click(magpieChip);
      });
      const edit = {
        action: "bind",
        input: {
          executor: "omp",
          expectedRevision: null,
          scope: { kind: "executor_default" },
          target: { kind: "host_credential", credentialId: "cred-magpie" },
        },
      };
      const approve = await screen.findByRole("button", { name: "保存" });
      expect(review.mock.calls).toEqual([[edit]]);
      expect(upsertBinding).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(approve));
      await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2));
      expect(review.mock.calls[1]?.[0]).toEqual({ ...edit, version: preview.version });
      expect(review.mock.calls[1]?.[2]).toMatch(/^account-c-/);
      expect(upsertBinding).not.toHaveBeenCalled();
      expect(await within(dlg).findByText("Oh My Pi 已就绪")).toBeTruthy();
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });
});
