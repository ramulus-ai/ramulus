import { expect, it, vi } from "vitest";
import type { PluginTarget } from "./connection.ts";
import { type OpenedView, openedView, ViewOwner } from "./view-owner.ts";

function view(id: string) {
  return { runId: id, release: vi.fn() };
}

it("retains the last good view until replacement and releases only on a real detach", async () => {
  const first = view("one");
  const second = view("two");
  const owner = new ViewOwner(first);
  owner.attach()();
  const close = owner.attach();
  await expect(owner.show(Promise.reject(Error("offline")))).rejects.toThrow("offline");
  expect(first.release).not.toHaveBeenCalled();
  expect(await owner.show(Promise.resolve(second))).toBe("two");
  expect(first.release).toHaveBeenCalledOnce();
  close();
  await Promise.resolve();
  expect(second.release).toHaveBeenCalledOnce();
});

it("discards late views after a newer request, collapse or unmount", async () => {
  for (const end of ["newer", "collapse", "unmount"]) {
    const owner = new ViewOwner(null);
    const close = owner.attach();
    let deliver!: (value: OpenedView) => void;
    const show = owner.show(
      new Promise<OpenedView>((resolve) => {
        deliver = resolve;
      }),
    );
    const late = view("late");
    const current = view("current");
    if (end === "newer") await owner.show(Promise.resolve(current));
    else if (end === "collapse") owner.clear();
    else close();
    deliver(late);
    await expect(show).rejects.toThrow("stale_frame");
    expect(late.release).toHaveBeenCalledOnce();
    expect(current.release).not.toHaveBeenCalled();
    close();
  }
});

it("releases once with the Host lease, with no fallback to cancellation or a new session", () => {
  const session = new AbortController();
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
  }));
  const target = {
    session: session.signal,
    workspaceId: "space",
    online: true,
    client: { command },
  } as unknown as PluginTarget;
  openedView(target, { runId: "legacy" }).release();
  const current = openedView(target, { runId: "run", viewLease: "ticket" });
  current.release();
  current.release();
  session.abort();
  openedView(target, { runId: "revoked", viewLease: "other" }).release();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.view.release",
    {
      workspaceId: "space",
      runId: "run",
      lease: "ticket",
    },
    expect.any(String),
  );
});
