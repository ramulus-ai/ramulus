// @vitest-environment happy-dom
import {
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  type TeamDirectory,
  type TeamRegistration,
  type TeamRoute,
  type TeamSharingInput,
  type TeamSharingStatus,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { RegisterDevice } from "./Connect.tsx";
import { directRoutes, machineIdentity, machineRoutes } from "./routes.ts";
import { Sharing } from "./Sharing.tsx";

afterEach(cleanup);

const admin = { memberId: "owner-id", name: "Robin", role: "admin" } as const;
const host = { hostId: "server", dataEpoch: "epoch", name: "Studio", publicKey: "HostPublicKey" };
const team: TeamDirectory = {
  protocol: "team.v1",
  teamId: "team",
  name: "Design",
  revision: 1,
  me: admin,
  members: [admin],
  hosts: [],
  access: [],
  devices: [],
  invites: [],
};
const registration: TeamRegistration = {
  ...host,
  issuer: DEFAULT_CLOUD_CONTROL_PLANE_URL,
  teamId: team.teamId,
  teamName: team.name,
  origin: "https://studio.example",
  enrollmentId: "new",
  signer: { kty: "OKP", crv: "Ed25519", x: "a".repeat(43) },
};
function setup({
  baseUrl = "http://127.0.0.1:8080",
  bound,
  routes,
  current = team,
}: {
  baseUrl?: string;
  bound?: TeamRegistration;
  routes?: TeamRoute[];
  current?: TeamDirectory;
} = {}) {
  const status: TeamSharingStatus = {
    registration: bound ?? null,
    ...(routes && { routes }),
    host,
    revision: 2,
    applied: 0,
    expiresAt: 0,
    enabled: !!bound,
    runner: false,
    ceiling: "read",
    workspaceIds: bound ? ["workspace-id"] : [],
    workspaceOptions: [{ id: "workspace-id", name: "Docs" }],
  };
  const update = vi.fn(async (input: TeamSharingInput) => ({ ...status, ...input }));
  const enroll = vi.fn(
    async (origin: string): Promise<TeamDirectory> => ({
      ...team,
      hosts: [{ ...registration, origin, revision: 1, level: "none", confirmed: false, applied: 0 }],
    }),
  );
  const onShared = vi.fn(),
    refresh = vi.fn(async () => {}),
    menu = vi.fn<(_a: HTMLElement, items: MenuItem[]) => void>();
  const shell = { overlays: { menu } } as unknown as ShellApi;
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={shell}>
        <Sharing
          status={status}
          issuer={DEFAULT_CLOUD_CONTROL_PLANE_URL}
          team={current}
          request={current.requests?.[0]}
          busy={false}
          routes={machineRoutes(status, baseUrl)}
          onShared={onShared}
          run={(fn) => void fn()}
          setStatus={vi.fn()}
          enroll={enroll}
          refresh={refresh}
          api={{ status: async () => status, update }}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  return { update, enroll, refresh, onShared, menu };
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

it("keeps the member identity separate from the device label at registration", () => {
  const register = vi.fn();
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{} as ShellApi}>
        <RegisterDevice register={register} member={admin} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  expect(screen.getByText("Connect as Robin")).toBeTruthy();
  const device = screen.getByRole("button", { name: /Rename device/ });
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("Register this device"));
  expect(register).toHaveBeenCalledWith(device.textContent);
  expect(device.textContent).not.toContain(admin.name);
});

it("registers and opens only the explicitly chosen, authorized Host", () => {
  const register = vi.fn();
  const host = { ...registration, level: "read" as const, confirmed: true, applied: 1, revision: 1 };
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{} as ShellApi}>
        <RegisterDevice
          name="Orbit"
          register={register}
          member={admin}
          hosts={[host, { ...host, level: "none", name: "Other" }, { ...host, confirmed: false, name: "Pending" }]}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  expect(screen.getByText("studio.example").closest("[title]")?.getAttribute("title")).toBe(registration.origin);
  expect(screen.queryByText("Other")).toBeNull();
  expect(screen.queryByText("Pending")).toBeNull();
  expect(register).not.toHaveBeenCalled();
  fireEvent.click(button("Register and connect"));
  expect(register).toHaveBeenCalledWith("Orbit", host);
});

it("imports identity alone, filters private credentials and uses the Host's current routes", () => {
  const primary = { kind: "tailscale" as const, origin: "https://studio.example" };
  const relay = {
    kind: "relay" as const,
    origin: "wss://relay.example",
    accessToken: "private",
    hostPublicKey: "test",
  };
  const entry = {
    hostId: host.hostId,
    hostPublicKey: host.publicKey,
    name: host.name,
    dataEpoch: host.dataEpoch,
    online: true,
    platform: null,
    version: null,
    relayEdge: null,
    lastSeenAt: 1,
    boundAt: 1,
    routes: [primary, relay],
  };
  expect(machineIdentity(entry)).toEqual(host);
  expect(
    directRoutes([
      relay,
      { kind: "lan", origin: "http://192.168.0.1" },
      { kind: "lan", origin: "https://localhost" },
      primary,
      primary,
    ]),
  ).toEqual([primary]);
  const status = { host } as TeamSharingStatus;
  expect(machineRoutes(status, undefined, entry)).toEqual([primary]);
  expect(machineRoutes({ ...status, routes: [] }, undefined, entry)).toEqual([]);
  expect(machineRoutes(status, undefined, { ...entry, dataEpoch: "new" })).toEqual([]);
  expect(machineRoutes(status, undefined, { ...entry, hostPublicKey: "wrong" })).toEqual([]);
});

it("keeps the active member visible through review and enrolls only the selected Host and workspaces", async () => {
  const { update, enroll, onShared, refresh } = setup();
  fireEvent.click(button("Add Host"));
  expect(screen.getByText("Robin (you)")).toBeTruthy();
  expect(screen.getByText("Share this Host with Design")).toBeTruthy();
  const input = screen.getByRole("textbox") as HTMLInputElement;
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "https://studio.example/private" } });
  fireEvent.blur(input);
  expect(button("Confirm sharing").disabled).toBe(true);
  expect(screen.getByRole("alert")).toBeTruthy();
  fireEvent.change(input, { target: { value: `${registration.origin}/` } });
  expect(button("Confirm sharing").disabled).toBe(true);
  expect(screen.queryByText("workspace-id")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Docs" }));
  expect(button("Confirm sharing").disabled).toBe(false);
  expect(screen.getByText("Robin (you)")).toBeTruthy();
  expect(screen.queryByRole("radio", { name: /Collaborate/ })).toBeNull();
  expect(screen.getByText("Read only")).toBeTruthy();
  expect(enroll).not.toHaveBeenCalled();
  fireEvent.click(button("Confirm sharing"));
  await waitFor(() => expect(onShared).toHaveBeenCalledWith(registration.enrollmentId));
  expect(enroll).toHaveBeenCalledWith(registration.origin, undefined);
  expect(update).toHaveBeenCalledWith({
    revision: 2,
    registration,
    ceiling: "read",
    workspaceIds: ["workspace-id"],
    confirmRoots: {},
    enabled: true,
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("confirms a pending Host once with just the routes reviewed on this machine", async () => {
  const { origin, ...identity } = registration;
  const current = { ...team, requests: [{ ...identity, expiresAt: Date.now() + 60000 }] };
  const route = { kind: "lan" as const, origin: "https://studio.local" };
  const { update, enroll, onShared } = setup({ current, routes: [{ kind: "tailscale", origin }, route] });
  fireEvent.click(button("Review sharing"));
  const patches = screen.getByRole("checkbox", { name: /Share Git patches/ });
  expect(patches.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(patches);
  expect(patches.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Docs" }));
  fireEvent.click(screen.getByText("Automatic").closest("summary")!);
  fireEvent.click(screen.getByRole("checkbox", { name: /Tailscale/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Direct/ }));
  expect(button("Confirm sharing").disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /Direct/ }));
  fireEvent.click(button("Confirm sharing"));
  await waitFor(() => expect(onShared).toHaveBeenCalledWith(registration.enrollmentId));
  expect(enroll).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({
      registration: { ...registration, origin: route.origin, routes: [route] },
      gitDiff: true,
      workspaceIds: ["workspace-id"],
      ceiling: "read",
    }),
  );
});

it("suggests only a direct HTTPS origin, with no enrollment on cancel", () => {
  const { enroll, update } = setup({ baseUrl: `${registration.origin}/` });
  fireEvent.click(button("Add Host"));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getAllByText(registration.origin).length).toBeGreaterThan(0);
  fireEvent.click(button("Cancel"));
  expect(document.activeElement).toBe(button("Add Host"));
  expect(enroll).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("offers no new Host enrollment to a regular member", () => {
  setup({ current: { ...team, me: { ...admin, role: "member" } } });
  expect(screen.queryByRole("button", { name: "Add Host" })).toBeNull();
});

it("does not attribute an existing local binding to a different service or team", () => {
  const { menu } = setup({ bound: { ...registration, teamName: "Research", issuer: "https://elsewhere.example" } });
  const summary = screen.getByText("Local Host settings");
  expect(summary.closest("details")?.open).toBe(false);
  fireEvent.click(summary);
  fireEvent.click(button("Local sharing"));
  const edit = menu.mock.calls[0]?.[1].find((item) => item.label === "Edit");
  if (!edit?.run) throw Error("Missing edit action");
  act(() => edit.run?.());
  expect(screen.getByText(/Research.*elsewhere/)).toBeTruthy();
  expect(screen.queryByText("Robin (you)")).toBeNull();
});
