// @vitest-environment happy-dom
import { type CompanionMessagesPage, createHostClient, createHostStore } from "@ramulus/client";
import { CompanionPublicMessage } from "@ramulus/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { useCompanionStream } from "./use-companion.ts";

function page(matterId: string, seq: number): CompanionMessagesPage {
  const message = CompanionPublicMessage.parse({
    messageId: `message-${seq}`,
    seq,
    companionId: "c",
    hostId: "h",
    turnId: null,
    role: "user",
    intent: null,
    text: `${matterId} ${seq}`,
    sourceKind: "chat",
    sourceLabel: null,
    matterId,
    createdAt: seq,
  });
  return { messages: [message], oldestSeq: seq, newestSeq: seq, hasMore: seq > 1, hasNewer: false };
}

it("reopens a matter while its cancelled read is still pending and hides the previous window immediately", async () => {
  const client = createHostClient({ baseUrl: "http://127.0.0.1" });
  const finish: ((page: CompanionMessagesPage) => void)[] = [];
  const reads = vi.spyOn(client.companion!, "messages").mockImplementation(
    () =>
      new Promise<CompanionMessagesPage>((resolve) => {
        finish.push(resolve);
      }),
  );
  const store = createHostStore(client);
  const { result, rerender, unmount } = renderHook((matter: string) => useCompanionStream("c", matter), {
    initialProps: "A",
    wrapper: ({ children }) => <HostProvider store={store}>{children}</HostProvider>,
  });
  try {
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    rerender("B");
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await act(async () => finish[1]!(page("B", 20)));
    expect(result.current).toMatchObject({ status: "ready", messages: page("B", 20).messages, hasOlder: true });

    rerender("A");
    expect(result.current).toMatchObject({ status: "loading", messages: [], hasOlder: false });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    expect(reads.mock.calls.map(([, query]) => query?.matterId)).toEqual(["A", "B", "A"]);
    await act(async () => finish[2]!(page("A", 1)));
    await act(async () => finish[0]!(page("A", 10)));
    expect(result.current).toMatchObject({ status: "ready", messages: page("A", 1).messages, hasOlder: false });
  } finally {
    unmount();
    store.dispose?.();
  }
});
