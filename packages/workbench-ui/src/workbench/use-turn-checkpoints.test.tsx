import { createResourceCache, type HostClient } from "@ramulus/client";
import type { Turn, TurnCheckpoint } from "@ramulus/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useTurnCheckpoints } from "./use-turn-checkpoints.ts";

const makeTurn = (index: number, status: Turn["status"] = "completed"): Turn => ({
  index,
  status,
  id: String(index),
  agentId: "a",
  startedAt: 0,
  endedAt: null,
  message: null,
});

it("reads only newly loaded settled turns and retries failed pages on reveal", async () => {
  const list = vi.fn<NonNullable<HostClient["listAgentCheckpoints"]>>().mockResolvedValue([]);
  const client = { listAgentCheckpoints: list } as unknown as HostClient;
  const turn = makeTurn;
  const latest = [turn(9), turn(10, "running")];
  const { rerender, result, unmount } = renderHook(
    ({ turns, visible }) => useTurnCheckpoints(client, "a", turns, visible, true),
    { initialProps: { turns: latest, visible: false } },
  );
  expect(list).not.toHaveBeenCalled();
  await act(async () => rerender({ turns: latest, visible: true }));
  expect(list.mock.calls.map((args) => args[2])).toEqual([{ fromTurn: 9, toTurn: 9 }]);
  const paged = [turn(7), turn(8), ...latest];
  list.mockRejectedValueOnce(new Error("offline"));
  await act(async () => rerender({ turns: paged, visible: true }));
  rerender({ turns: paged, visible: false });
  const checkpoint = {
    id: "cp",
    agentId: "a",
    turnId: "7",
    workspaceId: "w",
    createdAt: 1,
    revertedAt: null,
    files: [],
  };
  list.mockResolvedValueOnce([checkpoint]);
  await act(async () => rerender({ turns: paged, visible: true }));
  expect(list.mock.calls.slice(1).map((args) => args[2])).toEqual([
    { fromTurn: 7, toTurn: 8 },
    { fromTurn: 7, toTurn: 8 },
  ]);
  expect(result.current.checkpointsByTurn.get("7")).toEqual(checkpoint);
  act(() => result.current.markReverted(checkpoint, 12));
  expect(result.current.checkpointsByTurn.get("7")?.revertedAt).toBe(12);
  rerender({ turns: [...paged.slice(0, -1), turn(10)], visible: true });
  await waitFor(() => expect(list.mock.lastCall?.[2]).toEqual({ fromTurn: 10, toTurn: 10 }));
  expect(list).toHaveBeenCalledTimes(4);
  unmount();
});

it("does not abort in-flight checkpoint fetches when a running turn updates", async () => {
  let resolveFetch!: (rows: TurnCheckpoint[]) => void;
  let aborted = false;
  const list = vi.fn<NonNullable<HostClient["listAgentCheckpoints"]>>().mockImplementation((_id, signal) => {
    signal?.addEventListener("abort", () => {
      aborted = true;
    });
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  });
  const client = { listAgentCheckpoints: list } as unknown as HostClient;
  const initialTurns = [makeTurn(1), makeTurn(2, "running")];
  const { rerender, result, unmount } = renderHook(({ turns }) => useTurnCheckpoints(client, "a", turns, true, true), {
    initialProps: { turns: initialTurns },
  });
  expect(list).toHaveBeenCalledTimes(1);
  // Simulate turn.usage.updated producing a new array reference while settled turns are unchanged.
  rerender({
    turns: [makeTurn(1), { ...makeTurn(2, "running"), message: "streaming..." }],
  });
  expect(aborted).toBe(false);
  expect(list).toHaveBeenCalledTimes(1);
  const cp: TurnCheckpoint = {
    id: "cp-1",
    agentId: "a",
    turnId: "1",
    workspaceId: "w",
    createdAt: 10,
    revertedAt: null,
    files: [],
  };
  await act(async () => resolveFetch([cp]));
  expect(result.current.checkpointsByTurn.get("1")).toEqual(cp);
  unmount();
});

it("hydrates checkpoints synchronously from ResourceCache across remounts without refetching", async () => {
  const resources = createResourceCache();
  const cp: TurnCheckpoint = {
    id: "cp-9",
    agentId: "a",
    turnId: "9",
    workspaceId: "w",
    createdAt: 100,
    revertedAt: null,
    files: [],
  };
  const list = vi.fn<NonNullable<HostClient["listAgentCheckpoints"]>>().mockResolvedValue([cp]);
  const client = { listAgentCheckpoints: list } as unknown as HostClient;
  const turns = [makeTurn(9)];

  const first = renderHook(() => useTurnCheckpoints(client, "a", turns, true, true, resources));
  await waitFor(() => expect(first.result.current.checkpointsByTurn.get("9")).toEqual(cp));
  expect(list).toHaveBeenCalledTimes(1);
  first.unmount();

  const second = renderHook(() => useTurnCheckpoints(client, "a", turns, true, true, resources));
  expect(second.result.current.checkpointsByTurn.get("9")).toEqual(cp);
  expect(list).toHaveBeenCalledTimes(1);
  second.unmount();
});
