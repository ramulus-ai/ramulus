import { type BrowserStreamCallbacks, createBrowserClient, createHostStore, HostRequestError } from "@ramulus/client";
import { type BrowserInputLease, type BrowserRawInputAction, BrowserRoutes } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import { ShellContext } from "../../shell/context.ts";
import { BrowserRemoteCanvas } from "./BrowserRemoteCanvas.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const point = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 100, clientY: 50 };
const advance = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

async function setup() {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const session = await fixture.browser!.openSession({ url: "https://example.com" });
  const store = createHostStore(fixture);
  const shot = { base64: "AA==", mime: "image/jpeg", width: 400, height: 200 };
  const screenshot = vi.fn(async () => shot);
  const actions: BrowserRawInputAction[] = [];
  const browser = createBrowserClient({
    getRouteKind: () => "relay",
    request: async (path, init) => {
      if (path.startsWith(BrowserRoutes.screenshot(session.id))) return Response.json(await screenshot());
      if (path === BrowserRoutes.input(session.id) && init?.method === "POST" && typeof init.body === "string") {
        actions.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected browser request ${path}`);
    },
  });
  let stream!: BrowserStreamCallbacks;
  const connect = browser.connectStream!;
  browser.connectStream = (id, callbacks, options) => {
    stream = callbacks;
    return connect(id, callbacks, options);
  };
  const lease: BrowserInputLease = {
    id: "test-lease",
    sessionId: session.id,
    holderKind: "human",
    holderId: "user",
    expiresAt: Date.now() + 120_000,
  };
  const take = vi.spyOn(browser, "takeControl").mockResolvedValue(lease);
  const release = vi.spyOn(browser, "releaseControl").mockResolvedValue(undefined);
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const decode = vi.fn().mockImplementation(async () => ({ width: 400, height: 200, close: vi.fn() }));
  vi.useFakeTimers();
  vi.stubGlobal("createImageBitmap", decode);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const paint = () =>
    act(() => {
      for (const [key, cb] of [...frames]) {
        if (frames.delete(key)) cb(performance.now());
      }
    });
  const shell = { host: { client: { browser } }, platform: webPlatform(), overlays: { toast: vi.fn() } };
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={store}>
        <ShellContext.Provider value={shell as never}>
          <BrowserRemoteCanvas session={session} />
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  const stage = view.container.querySelector<HTMLElement>(".wbb-remote-stage")!;
  const canvas = stage.querySelector("canvas")!;
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 200));
  await advance();
  paint();
  expect(drawImage).toHaveBeenCalledOnce();
  const click = (button = 0) => {
    fireEvent.pointerDown(stage, { ...point, button });
    fireEvent.pointerUp(stage, { ...point, button });
  };
  const dispose = () => {
    view.unmount();
    store.stop();
    fixture.dispose();
  };
  return {
    actions,
    stage,
    canvas,
    paint,
    click,
    drawImage,
    decode,
    screenshot,
    shot,
    take,
    lease,
    release,
    stream,
    dispose,
  };
}

it("freezes after repeated poll failures, discards a late lease and waits for recovery paint", async () => {
  const { actions, stage, canvas, paint, click, screenshot, shot, take, lease, release, dispose } = await setup();
  try {
    let grant!: (value: BrowserInputLease) => void;
    take.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const unavailable = new HostRequestError(503, "unavailable", "Unavailable");
    screenshot.mockRejectedValue(unavailable);
    await advance(2_500);
    expect(stage.tabIndex).toBe(0);
    click();
    expect(take).toHaveBeenCalledOnce();
    await advance(2_500);
    expect(stage.tabIndex).toBe(-1);
    expect(screen.getByText("Last frame · Input paused")).toBeTruthy();
    expect(canvas.dataset.ready).toBe("true");
    grant(lease);
    await advance(55_000);
    expect(screenshot).toHaveBeenCalledTimes(25);
    expect(release).toHaveBeenCalledExactlyOnceWith(lease.sessionId, lease.id);
    click();
    fireEvent.keyDown(stage, { key: "x" });
    screenshot.mockResolvedValue(shot);
    await advance(2_500);
    click();
    expect(stage.tabIndex).toBe(-1);
    expect(take).toHaveBeenCalledOnce();
    paint();
    expect(actions).toEqual([]);
    expect(stage.tabIndex).toBe(0);
    click();
    await advance();
    expect(actions.map((action) => action.kind)).toEqual(["pointer_down", "pointer_up"]);
  } finally {
    dispose();
  }
});

it("expires a painted screenshot despite successful polls and ignores the decoder it retired", async () => {
  const { actions, stage, paint, click, drawImage, decode, dispose } = await setup();
  try {
    const old = { width: 400, height: 200, close: vi.fn() };
    let resolve!: (value: typeof old) => void;
    decode.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await advance(6_000);
    expect(stage.tabIndex).toBe(-1);
    click();
    resolve(old);
    await advance(1_500);
    expect(old.close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledOnce();
    expect(stage.tabIndex).toBe(-1);
    paint();
    expect(stage.tabIndex).toBe(0);
    expect(actions).toEqual([]);
    expect(drawImage).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

it("checks expiry again when a grant arrives before a throttled deadline timer runs", async () => {
  const { actions, stage, click, take, lease, release, dispose } = await setup();
  try {
    let grant!: (value: BrowserInputLease) => void;
    take.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    click();
    vi.setSystemTime(Date.now() + 6_001);
    grant(lease);
    await advance();
    expect(stage.tabIndex).toBe(-1);
    expect(release).toHaveBeenCalledExactlyOnceWith(lease.sessionId, lease.id);
    expect(actions).toEqual([]);
  } finally {
    dispose();
  }
});

it("lets a static push frame replace a stalled poll decoder without inheriting its deadline", async () => {
  const { stage, stream, screenshot, paint, drawImage, decode, dispose } = await setup();
  try {
    const old = { width: 400, height: 200, close: vi.fn() };
    let finish!: (value: typeof old) => void;
    decode.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await advance(2_500);
    screenshot.mockReturnValue(new Promise(() => {}));
    act(() =>
      stream.onFrame({ dataBase64: "AQ==", mime: "image/jpeg", width: 400, height: 200, timestamp: Date.now() }),
    );
    await advance();
    paint();
    finish(old);
    await advance(10_000);
    expect(old.close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(stage.tabIndex).toBe(0);
  } finally {
    dispose();
  }
});

it("sends a single press and release for each click with the count on both edges", async () => {
  const { actions, click, stage, dispose } = await setup();
  try {
    click();
    await advance(100);
    expect(actions).toHaveLength(2);
    click();
    fireEvent.doubleClick(stage, { ...point, detail: 2 });
    await advance();
    expect(actions).toEqual(
      [1, 2].flatMap((clicks) => [
        { kind: "pointer_down", nx: 0.25, ny: 0.25, button: "left", clicks },
        { kind: "pointer_up", nx: 0.25, ny: 0.25, button: "left", clicks },
      ]),
    );
    await advance(500);
    click();
    await advance();
    expect(actions.at(-1)).toMatchObject({ kind: "pointer_up", clicks: 1 });
  } finally {
    dispose();
  }
});

it("keeps drag motion ordered and excludes drags from click counting", async () => {
  const { actions, stage, click, dispose } = await setup();
  try {
    fireEvent.pointerDown(stage, point);
    fireEvent.pointerMove(stage, { ...point, clientX: 220 });
    fireEvent.pointerUp(stage, point);
    click();
    await advance();
    expect(actions.map((action) => action.kind)).toEqual([
      "pointer_down",
      "pointer_move",
      "pointer_up",
      "pointer_down",
      "pointer_up",
    ]);
    expect(actions[1]).toMatchObject({ nx: 0.55 });
    expect(actions.at(-1)).toMatchObject({ clicks: 1 });
  } finally {
    dispose();
  }
});

it("synthesizes touch taps once and keeps the menu from also tapping the page", async () => {
  const { actions, stage, dispose } = await setup();
  try {
    const finger = { identifier: 7, clientX: 100, clientY: 50 };
    const touch = { ...point, pointerType: "touch" };
    for (let i = 0; i < 3; i++) {
      fireEvent.pointerDown(stage, touch);
      fireEvent.touchStart(stage, { touches: [finger] });
      if (i === 2) fireEvent.contextMenu(stage, touch);
      fireEvent.pointerUp(stage, touch);
      fireEvent.touchEnd(stage, { touches: [], changedTouches: [finger] });
      if (i === 1) fireEvent.doubleClick(stage, touch);
      await advance(100);
    }
    expect(actions).toMatchObject([
      { kind: "click", button: "left", clicks: 1 },
      { kind: "pointer_down", button: "left", clicks: 2 },
      { kind: "pointer_up", button: "left", clicks: 2 },
      { kind: "click", button: "right", clicks: 1 },
    ]);
  } finally {
    dispose();
  }
});

it.each(["before", "after"])(
  "handles a context menu %s pointerup and a separate keyboard menu once each",
  async (order) => {
    const { actions, stage, dispose } = await setup();
    try {
      const right = { ...point, button: 2 };
      fireEvent.pointerDown(stage, right);
      if (order === "before") fireEvent.contextMenu(stage, right);
      fireEvent.pointerUp(stage, right);
      if (order === "after") fireEvent.contextMenu(stage, right);
      fireEvent.keyDown(stage, { key: "ContextMenu" });
      fireEvent.contextMenu(stage);
      await advance();
      expect(actions).toEqual([
        { kind: "pointer_down", nx: 0.25, ny: 0.25, button: "right", clicks: 1 },
        { kind: "pointer_up", nx: 0.25, ny: 0.25, button: "right", clicks: 1 },
        { kind: "click", nx: 0.5, ny: 0.5, button: "right", clicks: 1 },
      ]);
    } finally {
      dispose();
    }
  },
);
