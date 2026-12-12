import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchSandboxFrameAdapter } from "../../platform.ts";
import { useSandboxedFrameSrc } from "./use-sandbox-frame.ts";

function Probe({
  html,
  useProtocol,
  adapter,
}: {
  html: string | null;
  useProtocol?: boolean;
  adapter?: WorkbenchSandboxFrameAdapter | null;
}) {
  const frame = useSandboxedFrameSrc(html, {
    ...(useProtocol !== undefined ? { useProtocol } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
  });
  return (
    <div
      data-testid="probe"
      data-pending={String(frame.pending)}
      data-src={frame.src ?? ""}
      data-srcdoc={frame.srcDoc ?? ""}
    />
  );
}

describe("useSandboxedFrameSrc", () => {
  afterEach(() => {
    cleanup();
  });

  it("returns srcDoc synchronously when no native sandboxFrame adapter is present", () => {
    const { getByTestId } = render(<Probe html="<p>hello</p>" adapter={null} />);
    const el = getByTestId("probe");
    expect(el.dataset.pending).toBe("false");
    expect(el.dataset.src).toBe("");
    expect(el.dataset.srcdoc).toBe("<p>hello</p>");
  });

  it("registers protocol URLs via sandboxFrame, replaces cleanly on HTML update, and releases on unmount", async () => {
    let seq = 0;
    const register = vi.fn(async (_html: string) => {
      const id = `tok_${++seq}`;
      return { id, url: `ramulus-sandbox://frame/${id}` };
    });
    const release = vi.fn(async (_id: string) => {});
    const adapter: WorkbenchSandboxFrameAdapter = { register, release };

    const { getByTestId, rerender, unmount } = render(<Probe html="<p>v1</p>" adapter={adapter} />);
    expect(getByTestId("probe").dataset.pending).toBe("true");
    expect(getByTestId("probe").dataset.srcdoc).toBe("");

    await waitFor(() => {
      expect(getByTestId("probe").dataset.src).toBe("ramulus-sandbox://frame/tok_1");
    });
    expect(getByTestId("probe").dataset.pending).toBe("false");
    expect(register).toHaveBeenCalledWith("<p>v1</p>");

    rerender(<Probe html="<p>v2</p>" adapter={adapter} />);
    await waitFor(() => {
      expect(getByTestId("probe").dataset.src).toBe("ramulus-sandbox://frame/tok_2");
    });
    expect(release).toHaveBeenCalledWith("tok_1");

    unmount();
    expect(release).toHaveBeenCalledWith("tok_2");
  });

  it("falls back to srcDoc when protocol registration fails and respects useProtocol=false", async () => {
    const adapter: WorkbenchSandboxFrameAdapter = {
      register: vi.fn(async () => {
        throw new Error("too large");
      }),
      release: vi.fn(async () => {}),
    };

    const { getByTestId, rerender } = render(<Probe html="<p>big</p>" adapter={adapter} />);
    await waitFor(() => {
      expect(getByTestId("probe").dataset.srcdoc).toBe("<p>big</p>");
    });
    expect(getByTestId("probe").dataset.pending).toBe("false");

    rerender(<Probe html="<p>static</p>" useProtocol={false} adapter={adapter} />);
    expect(getByTestId("probe").dataset.srcdoc).toBe("<p>static</p>");
    expect(adapter.register).toHaveBeenCalledTimes(1);
  });
});
