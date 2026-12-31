// @vitest-environment happy-dom
import type { TeamChange, TeamDirectory, TeamHostEntry, TeamMember } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import { Directory, Inventory } from "./Directory.tsx";

vi.mock("../../workbench/actions.tsx", () => ({ writeClipboardText: vi.fn() }));
afterEach(cleanup);

function renderDirectory(admin: boolean, hostNames = ["Studio", "Build"], invites: TeamDirectory["invites"] = []) {
  const owner: TeamMember = { memberId: "alex", name: "Alex", role: "admin" };
  const member: TeamMember = { memberId: "robin", name: "Robin", role: "member" };
  const hosts = hostNames.map(
    (name, index) =>
      ({
        name,
        hostId: name,
        origin: `https://${name.toLowerCase()}.example`,
        enrollmentId: name,
        level: "read",
        confirmed: !index,
        revision: 2,
        applied: 1,
      }) as TeamHostEntry,
  );
  const team: TeamDirectory = {
    teamId: "team",
    name: "Team",
    protocol: "team.v1",
    revision: 2,
    me: admin ? owner : member,
    members: [owner, member],
    devices: [],
    hosts: admin ? hosts : hosts.slice(0, 1),
    access: [{ memberId: "robin", enrollmentId: "Studio", level: "read" }],
    invites,
  };
  const update = vi.fn(async (_change: TeamChange) => {});
  const confirm = vi.fn(async (_options: { title: string; body: string }) => false);
  const menu = vi.fn<(_anchor: HTMLElement, items: MenuItem[]) => void>();
  const shell = { overlays: { confirm, menu, toast: vi.fn() } } as unknown as ShellApi;
  const props = {
    team,
    account: admin ? "account-alex" : "account-robin",
    run: (f: () => Promise<unknown>) => void f(),
    update,
  };
  function Roster() {
    const [pickedHost, onPickHost] = useState("");
    return <Directory {...props} pickedHost={pickedHost} onPickHost={onPickHost} />;
  }
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={shell}>
        <Roster />
        <Inventory {...props} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const open = (name: RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
    return menu.mock.calls.at(-1)?.[1] ?? [];
  };
  return { update, confirm, open };
}

function choose(items: MenuItem[], label: string) {
  const item = items.find((i) => i.label === label);
  if (!item?.run || item.disabled) throw new Error(`Missing or disabled option ${label}`);
  act(() => item.run?.());
}

it("switches Hosts without granting access, skips unchanged grants and locks unconfirmed Hosts", () => {
  const { update, open } = renderDirectory(true);
  choose(open(/^Team Hosts/), "Build");
  const build = screen.getByRole("button", { name: /Robin · Build/ }) as HTMLButtonElement;
  expect(build.disabled).toBe(true);
  expect(build.closest("td")?.dataset.picked).toBe("true");
  choose(open(/^Team Hosts/), "Studio");
  const items = open(/Robin · Studio · Read only/);
  expect(items.find((i) => i.checked)?.label).toBe("Read only");
  choose(items, "Read only");
  expect(update).not.toHaveBeenCalled();
  choose(items, "Collaborate");
  expect(update).toHaveBeenCalledWith({
    type: "grant",
    memberId: "robin",
    enrollmentId: "Studio",
    level: "collaborate",
  });
});

it("shows personal access and requires confirmation to leave, without exposing administrator actions", async () => {
  const { update, confirm, open } = renderDirectory(false);
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByRole("button", { name: /Invite|Manage Alex/ })).toBeNull();
  expect(screen.getByText("Read only")).toBeTruthy();
  const items = open(/Manage Robin/);
  expect(items.filter((i) => i.run).map((i) => i.label)).toEqual(["Leave team"]);
  choose(items, "Leave team");
  expect(confirm.mock.calls[0]?.[0].title).toBe("Leave team");
  expect(update).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true);
  choose(items, "Leave team");
  await waitFor(() => expect(update).toHaveBeenCalledWith({ type: "remove", memberId: "robin" }));
});

it("keeps all Hosts reachable without mounting every grant editor for large teams", () => {
  const { update, open } = renderDirectory(true, ["Studio", "Build", "Preview", "Nightly"]);
  expect(screen.getByRole("button", { name: /Robin · Studio/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Robin · Nightly/ })).toBeNull();
  choose(open(/^Team Hosts/), "Nightly");
  expect(screen.getByRole("button", { name: /Robin · Nightly/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Robin · Studio/ })).toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("protects the last admin and confirms the specific role and member before changing it", async () => {
  const { update, confirm, open } = renderDirectory(true);
  const self = open(/Manage Alex/);
  expect(self.filter((i) => i.run).map((i) => !!i.disabled)).toEqual([true, true]);
  const items = open(/Manage Robin/);
  choose(items, "Make admin");
  expect(confirm.mock.calls[0]?.[0].body).toContain("Robin");
  expect(confirm.mock.calls[0]?.[0].body).toContain("Admin");
  expect(update).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true);
  choose(items, "Make admin");
  await waitFor(() => expect(update).toHaveBeenCalledWith({ type: "role", role: "admin", memberId: "robin" }));
});

it("keeps the invitation code private and avoids replacing an existing invite", async () => {
  const { update, confirm } = renderDirectory(
    true,
    [],
    [{ id: "testcode", account: "sue", expiresAt: Date.now() + 60000 }],
  );
  fireEvent.click(screen.getByRole("button", { name: "Invite member" }));
  const input = screen.getByRole("textbox", { name: "Invitee’s account ID" });
  fireEvent.change(input, { target: { value: " sue " } });
  expect((screen.getByRole("button", { name: "Create code" }) as HTMLButtonElement).disabled).toBe(true);
  expect(document.body.innerHTML).not.toContain("team.testcode");
  expect(update).not.toHaveBeenCalled();
  vi.mocked(writeClipboardText).mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: /Copy code · sue/ }));
  expect(writeClipboardText).toHaveBeenCalledWith("team.testcode");
  expect(await screen.findByText("Copied")).toBeTruthy();
  expect(document.body.innerHTML).not.toContain("team.testcode");
  const revoke = screen.getByRole("button", { name: /Revoke invite · sue/ });
  fireEvent.click(revoke);
  expect(update).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true);
  fireEvent.click(revoke);
  await waitFor(() => expect(update).toHaveBeenCalledWith({ type: "cancelInvite", id: "testcode" }));
});

it("explains why an admin cannot invite their own account", () => {
  const { update } = renderDirectory(true);
  fireEvent.click(screen.getByRole("button", { name: "Invite member" }));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: " account-alex " } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect((screen.getByRole("button", { name: "Create code" }) as HTMLButtonElement).disabled).toBe(true);
  const form = input.closest("form");
  if (!form) throw Error("Missing invitation form");
  fireEvent.submit(form);
  expect(update).not.toHaveBeenCalled();
});

it("creates an account-bound invitation even before sharing a Host", async () => {
  const { update } = renderDirectory(true, []);
  fireEvent.click(screen.getByRole("button", { name: "Invite member" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Invitee’s account ID" }), { target: { value: "  sam " } });
  fireEvent.click(screen.getByRole("button", { name: "Create code" }));
  expect(update).toHaveBeenCalledWith({ type: "invite", account: "sam" });
  expect(screen.getByRole("button", { name: "Create code" }).getAttribute("aria-busy")).toBe("true");
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
});
