import { describe, expect, it, vi } from "vitest";
import { LiveLookahead } from "./live-lookahead.ts";

const anchor = { frameSeq: 1, geometryEpoch: 4, captureTsUs: 8, displayId: null };

describe("LiveLookahead", () => {
  it.each([true, false])(
    "cancels only the outstanding draft, including a late response.created (early=%s)",
    (early) => {
      const draft = new LiveLookahead();
      const send = vi.fn();
      draft.start("input", anchor, send);
      const response = { id: "draft", metadata: send.mock.calls[0]?.[0].response.metadata };
      if (early) draft.clear();
      expect(draft.consume({ type: "response.created", response }, "draft")).toBe(true);
      if (!early) expect(draft.take("input", anchor)).toBeUndefined();
      draft.clear();
      draft.start("next", anchor, send);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({ type: "response.cancel", response_id: "draft" });
      expect(draft.consume({ type: "error", error: { event_id: send.mock.calls[1]?.[0].event_id } }, null)).toBe(true);
      expect(draft.consume({ type: "response.done", response: { ...response, status: "cancelled" } }, "draft")).toBe(
        true,
      );
      expect(draft.consume({ type: "response.function_call_arguments.done" }, "draft")).toBe(true);
      expect(draft.consume({ type: "response.done" }, "main")).toBe(false);
      draft.start("next", anchor, send);
      expect(send).toHaveBeenCalledTimes(3);
    },
  );
  it("isolates an unsupported provider option and makes no more speculative requests", () => {
    const draft = new LiveLookahead();
    const send = vi.fn();
    draft.start("input", anchor, send);
    expect(draft.consume({ type: "error", error: { event_id: "other" } }, null)).toBe(false);
    expect(draft.consume({ type: "error", error: { event_id: send.mock.calls[0]?.[0].event_id } }, null)).toBe(true);
    draft.start("next", anchor, send);
    expect(send).toHaveBeenCalledOnce();
  });
});
