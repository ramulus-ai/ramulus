import type { DeviceGrant } from "@ramulus/core";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { RelayRegions, relayRequestMetered } from "../connections/relay-regions.ts";
import type { HostInstance } from "../host.ts";
import { browserHttpRoutes } from "./http.ts";
import { browserLiveFrames } from "./live-frames.ts";

it("releases a paused Browser capture on a registration downgrade without waiting for another pull", async () => {
  const regions = new RelayRegions(2);
  const up = { state: "connected", connected: true, error: null, tier: "self_hosted", generation: 1 } as const;
  regions.update(0, up);
  regions.update(1, up);
  const release = vi.fn(),
    detach = vi.fn();
  const host = {
    remoteAccess: { isFreeRelayTier: relayRequestMetered },
    devices: { watch: () => release },
    browser: {
      openHttpStream: async (
        _id: string,
        _actor: unknown,
        signal: AbortSignal,
        allowed: () => boolean,
        remove: () => void,
        relay: boolean,
      ) =>
        browserLiveFrames(
          signal,
          async () => detach,
          () => remove,
          allowed,
          relay,
        ),
    },
  } as unknown as HostInstance;
  const app = new Hono<{ Variables: { access: { actorKind: "device"; authorityId: string; grant: DeviceGrant } } }>();
  app.use("*", async (c, next) => {
    c.set("access", { actorKind: "device", authorityId: "device", grant: { id: "device" } as DeviceGrant });
    await next();
  });
  app.route("/", browserHttpRoutes(host, true));
  const open = (i: number) => app.fetch(regions.bind(new Request("https://host.invalid/sessions/demo/stream-http"), i));
  const a = await open(0),
    b = await open(1);
  expect([a.status, b.status]).toEqual([200, 200]);
  try {
    regions.update(1, { ...up, quotaState: "near_limit" });
    expect(detach).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect((await open(1)).status).toBe(204);
    regions.update(1, up);
    expect((await b.body?.getReader().read())?.done).toBe(true);
    expect(detach).toHaveBeenCalledOnce();
  } finally {
    regions.close();
    await a.body?.cancel();
  }
  expect(detach).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(2);
});
