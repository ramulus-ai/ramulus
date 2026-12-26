import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { decodeQrFromVideoFrame } from "../../ui/qr-decode.ts";
import { useBrowserQrScanner } from "./use-browser-qr-scanner.ts";

vi.mock("../../ui/qr-decode.ts", () => ({ decodeQrFromVideoFrame: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Scanner({ enabled, accept }: { enabled: boolean; accept: (value: string) => void }) {
  const { videoRef, open, start, stop } = useBrowserQrScanner(enabled, accept, (error) => {
    throw error;
  });
  return (
    <>
      <button type="button" onClick={start}>
        Start
      </button>
      <button type="button" onClick={stop}>
        Cancel
      </button>
      {open && <video muted ref={videoRef} />}
    </>
  );
}

it("releases pending and active capture, ignores late frames and only accepts a code once", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  let grant!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grant = resolve;
  });
  const getUserMedia = vi.fn(async () => stream).mockReturnValueOnce(permission);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(3);
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "set").mockImplementation(() => {});
  let decode!: (code: string) => void;
  const stale = new Promise<string>((resolve) => {
    decode = resolve;
  });
  vi.mocked(decodeQrFromVideoFrame).mockReturnValueOnce(stale).mockResolvedValue("current");
  const accept = vi.fn();
  const view = render(<Scanner enabled accept={accept} />);
  const start = () => fireEvent.click(screen.getByText("Start"));
  const cancel = () => fireEvent.click(screen.getByText("Cancel"));
  start();
  start();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  cancel();
  await act(async () => grant(stream));
  expect(stop).toHaveBeenCalledTimes(1);

  start();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(600);
  });
  expect(decodeQrFromVideoFrame).toHaveBeenCalledTimes(1);
  view.rerender(<Scanner enabled={false} accept={accept} />);
  expect(stop).toHaveBeenCalledTimes(2);
  await act(async () => decode("stale"));
  expect(accept).not.toHaveBeenCalled();

  view.rerender(<Scanner enabled accept={accept} />);
  start();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(accept).toHaveBeenCalledExactlyOnceWith("current");
  expect(stop).toHaveBeenCalledTimes(3);
  start();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  view.unmount();
  expect(stop).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});
