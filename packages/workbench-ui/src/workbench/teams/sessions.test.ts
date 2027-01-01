import { HostRequestError, type TeamConnection } from "@ramulus/client";
import type { TeamHostEntry, TeamSnapshot } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalTeam } from "./device.ts";
import { createTeamDirectory, defaultTab, teamTab } from "./sessions.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
function setup() {
  const local = {
    id: "issuer/team/member",
    name: "Team",
    deviceId: "device",
    memberId: "me",
    memberName: "Alex",
    key: { publicKey: { x: "key" } },
    hosts: [
      {
        hostId: "studio",
        name: "Studio",
        level: "collaborate",
        signer: { x: "issuer" },
        origin: "https://studio.example",
        enrollmentId: "1",
        dataEpoch: "epoch",
      } as TeamHostEntry,
    ],
  } as LocalTeam;
  const view: TeamSnapshot = {
    protocol: "team.v1",
    memberId: "me",
    level: "collaborate",
    authorityId: "a",
    sharingRevision: 1,
    expiresAt: Date.now() + 60000,
    version: "1",
    workspaces: [{ id: "w", name: "Shared" }],
    members: [],
    threads: [],
  };
  const snapshot = vi.fn<TeamConnection["snapshot"]>().mockResolvedValue(view);
  const close = vi.fn();
  const connect = vi.fn(() => ({ snapshot, close }) as unknown as TeamConnection);
  const directory = createTeamDirectory(connect);
  const row = () => directory.store.getState()[0]!;
  return { directory, local, view, snapshot, connect, close, row };
}
it("shares one stream across tabs, keeps drafts during a reconnect and clears them on access changes", async () => {
  const { directory, local, view, snapshot, connect, close, row } = setup();
  await directory.sync([local]);
  expect(connect).not.toHaveBeenCalled();
  directory.open(row().id);
  directory.open(row().id);
  await vi.advanceTimersByTimeAsync(0);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(defaultTab(row())).toBe(teamTab(row().id, "w"));
  const first = row().session!;
  first.drafts.setState({ draft: { text: "private" } });
  first.paths.set("ref", "private.md");
  first.refs.set("private.md", "ref");
  first.lastDraft.set("w", "draft");
  first.selections.setState({ w: { model: "example" } });
  snapshot.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(100);
  expect(row().offline).toBe(true);
  expect(row().session).toBe(first);
  await vi.advanceTimersByTimeAsync(3000);
  expect(snapshot).toHaveBeenLastCalledWith("1");
  expect(row().session?.drafts).toBe(first.drafts);
  expect(first.drafts.getState().draft?.text).toBe("private");
  snapshot.mockResolvedValueOnce({ ...view, level: "read" });
  await vi.advanceTimersByTimeAsync(100);
  expect(row().session?.drafts.getState()).toEqual({});
  expect(row().session?.paths.size).toBe(0);
  expect(first.lifetime.signal.aborted).toBe(true);
  expect(first.drafts.getState()).toEqual({});
  expect(first.selections.getState()).toEqual({});
  expect(first.lastDraft.size).toBe(0);
  expect(first.paths.size).toBe(0);
  expect(first.refs.size).toBe(0);
  snapshot.mockRejectedValueOnce(new HostRequestError(403, "team_denied", "denied"));
  await vi.advanceTimersByTimeAsync(100);
  expect(row().session).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
  directory.dispose();
});
it("isolates re-enrollments and ignores a late snapshot when a device changes", async () => {
  const { directory, local, view, snapshot, close, row } = setup();
  await directory.sync([local]);
  const id = row().id;
  let finish!: (value: TeamSnapshot) => void;
  snapshot.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  directory.open(id);
  await directory.sync([{ ...local, deviceId: "other" }]);
  expect(row().id).not.toBe(id);
  expect(close).toHaveBeenCalledTimes(1);
  finish(view);
  await vi.advanceTimersByTimeAsync(0);
  expect(row().session).toBeUndefined();
  await directory.sync([{ ...local, hosts: local.hosts.map((host) => ({ ...host, enrollmentId: "2" })) }]);
  expect(row().id).not.toBe(id);
  directory.dispose();
});
it("clears the last view at the policy deadline, even during a hanging long poll", async () => {
  const { directory, local, view, snapshot, row, close } = setup();
  await directory.sync([local]);
  snapshot.mockResolvedValueOnce({ ...view, expiresAt: Date.now() + 250 }).mockReturnValueOnce(new Promise(() => {}));
  directory.open(row().id);
  await vi.advanceTimersByTimeAsync(249);
  expect(row().session).toBeDefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(row().session).toBeUndefined();
  expect(row().error).toMatchObject({ code: "team_policy_expired" });
  expect(close).toHaveBeenCalledTimes(1);
  directory.dispose();
});
it("never publishes a snapshot belonging to another member", async () => {
  const { directory, local, view, snapshot, row } = setup();
  await directory.sync([local]);
  snapshot.mockResolvedValueOnce({ ...view, memberId: "other" });
  directory.open(row().id);
  await vi.advanceTimersByTimeAsync(0);
  expect(row().session).toBeUndefined();
  expect(row().error).toMatchObject({ code: "team_denied" });
  directory.dispose();
});
