import { DEFAULT_CLOUD_CONTROL_PLANE_URL } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { managedTeamService } from "./cloud.ts";

const { snapshot, refresh } = vi.hoisted(() => ({ snapshot: vi.fn(), refresh: vi.fn() }));
vi.mock("../../model/use-cloud-account.ts", () => ({
  getCloudAccountSnapshot: snapshot,
  ensureFreshCloudSession: refresh,
}));
const session = { user: { id: "alex" }, sessionId: "initial", accessToken: "before" };
function setup() {
  const send = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ account: "alex", teams: [] }));
  vi.stubGlobal("fetch", send);
  snapshot.mockReturnValue({ session, hostStatus: null });
  refresh.mockResolvedValue({ ...session, accessToken: "after" });
  return { send, client: managedTeamService("alex", "initial") };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps the managed credential on the official origin and uses the refreshed session", async () => {
  const { client, send } = setup();
  await client.list();
  expect(send).toHaveBeenCalledWith(
    `${DEFAULT_CLOUD_CONTROL_PLANE_URL}/v1/teams`,
    expect.objectContaining({ redirect: "error", credentials: "omit", headers: expect.any(Headers) }),
  );
  expect(new Headers(send.mock.calls[0]?.[1].headers).get("authorization")).toBe("Bearer after");
});
it.each([
  { session: null, hostStatus: { user: session.user } },
  { session: { ...session, user: { id: "robin" } } },
  { session: { ...session, sessionId: "new" } },
])("does not send a Host identity or a different login", async (state) => {
  const { client, send } = setup();
  snapshot.mockReturnValue(state);
  await expect(client.list()).rejects.toMatchObject({ status: 401 });
  expect(send).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
it("discards a refresh if the user signed out while it was pending", async () => {
  const { client, send } = setup();
  snapshot.mockReturnValueOnce({ session }).mockReturnValue({ session: null });
  await expect(client.list()).rejects.toMatchObject({ status: 401 });
  expect(refresh).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
it.each([null, { ...session, user: { id: "robin" } }, { ...session, sessionId: "other" }])(
  "rejects a missing or mismatched refresh",
  async (value) => {
    const { client, send } = setup();
    refresh.mockResolvedValue(value);
    await expect(client.list()).rejects.toMatchObject({ status: 401 });
    expect(send).not.toHaveBeenCalled();
  },
);

it.each([{ enabled: false }, { controlPlaneUrl: "https://private.example" }])(
  "does not prompt a new sign-in for a disabled or custom control plane",
  async (hostStatus) => {
    const { client, send } = setup();
    snapshot.mockReturnValue({ session, hostStatus });
    await expect(client.list()).rejects.toMatchObject({ status: 503 });
    expect(refresh).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);
