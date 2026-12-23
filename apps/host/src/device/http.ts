// HTTP routes for self-contained ADB device discovery, streaming, and control.
// Mounted at `/api/adb` in `apps/host/src/server.ts`.

import { type Context, Hono } from "hono";
import { z } from "zod";
import { isValidSerial } from "./adb.ts";
import { DeviceError, DeviceService } from "./service.ts";

const ActionBodySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tap"),
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
  }),
  z.object({
    type: z.literal("swipe"),
    x1: z.number().finite().min(0).max(1),
    y1: z.number().finite().min(0).max(1),
    x2: z.number().finite().min(0).max(1),
    y2: z.number().finite().min(0).max(1),
    durationMs: z.number().finite().optional(),
  }),
  z.object({
    type: z.literal("key"),
    keycode: z.number().int().min(0).max(1000),
  }),
  z.object({
    type: z.literal("text"),
    text: z.string().max(4096),
  }),
  z.object({
    type: z.literal("rotate"),
  }),
  z.object({
    type: z.literal("brightness"),
    value: z.number().finite(),
  }),
]);

export interface DeviceRouteHelpers {
  fail: (c: Context, status: 400 | 401 | 403 | 404 | 409 | 500 | 502 | 503, code: string, message: string) => Response;
}

function clampFps(raw: string | undefined): number {
  const n = raw ? Number.parseInt(raw, 10) : 6;
  if (!Number.isFinite(n)) return 6;
  return Math.max(1, Math.min(15, n));
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function deviceHttpRoutes(helpers: DeviceRouteHelpers, service = new DeviceService()): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    try {
      const payload = await service.listDevices();
      return c.json(payload, 200, { "cache-control": "no-store" });
    } catch (err) {
      if (err instanceof DeviceError) {
        return helpers.fail(c, err.status, err.code, err.message);
      }
      return helpers.fail(c, 500, "device_error", err instanceof Error ? err.message : "Failed to list devices");
    }
  });

  app.get("/:serial/frame", async (c) => {
    const serial = c.req.param("serial");
    try {
      const png = await service.captureFrame(serial, c.req.raw.signal);
      const body = new Uint8Array(png.byteLength);
      body.set(png);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof DeviceError) {
        return helpers.fail(c, err.status, err.code, err.message);
      }
      return helpers.fail(c, 500, "device_error", err instanceof Error ? err.message : "Failed to capture frame");
    }
  });

  app.get("/:serial/stream", async (c) => {
    const serial = c.req.param("serial");
    if (!isValidSerial(serial)) {
      return helpers.fail(c, 400, "invalid_serial", "Invalid device serial format");
    }
    const fps = clampFps(c.req.query("fps"));
    const intervalMs = Math.round(1000 / fps);
    const boundary = "frame";
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, c.req.raw.signal]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal.aborted) return controller.close();
        const started = Date.now();
        const png = await service.captureFrame(serial, signal);
        if (signal.aborted) return controller.close();
        controller.enqueue(
          encoder.encode(`--${boundary}\r\nContent-Type: image/png\r\nContent-Length: ${png.byteLength}\r\n\r\n`),
        );
        controller.enqueue(new Uint8Array(png.buffer, png.byteOffset, png.byteLength));
        controller.enqueue(encoder.encode("\r\n"));
        await delay(Math.max(0, intervalMs - (Date.now() - started)), signal);
      },
      cancel() {
        stop.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "cache-control": "no-store",
        connection: "keep-alive",
      },
    });
  });

  app.get("/:serial/h264", async (c) => {
    const serial = c.req.param("serial");
    if (!isValidSerial(serial)) {
      return helpers.fail(c, 400, "invalid_serial", "Invalid device serial format");
    }
    const maxRaw = c.req.query("max");
    const bitRaw = c.req.query("bitrate");
    const maxLongSide = maxRaw ? Number.parseInt(maxRaw, 10) : 1280;
    const bitRate = bitRaw ? Number.parseInt(bitRaw, 10) : 6_000_000;
    // One bounded screenrecord process per response. A new stream rechecks access.
    // Pull on demand so a slow receiver cannot queue unbounded frames on the Host.
    let opened: Awaited<ReturnType<DeviceService["openH264Stream"]>>;
    try {
      opened = await service.openH264Stream(serial, {
        ...(Number.isFinite(maxLongSide) ? { maxLongSide } : {}),
        ...(Number.isFinite(bitRate) ? { bitRate } : {}),
      });
    } catch (err) {
      if (err instanceof DeviceError) return helpers.fail(c, err.status, err.code, err.message);
      return helpers.fail(c, 502, "adb_error", "Failed to open Android screen stream");
    }
    const { proc } = opened;
    const signal = c.req.raw.signal;
    const stop = () => {
      signal.removeEventListener("abort", stop);
      if (proc.exitCode === null && !proc.killed) proc.kill();
    };
    proc.once("error", (error) => proc.stdout.destroy(error));
    proc.once("close", () => signal.removeEventListener("abort", stop));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const chunks = proc.stdout[Symbol.asyncIterator]();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await chunks.next();
          if (chunk.done || signal.aborted) {
            stop();
            controller.close();
          } else {
            controller.enqueue(new Uint8Array(chunk.value));
          }
        } catch (error) {
          stop();
          controller.error(error);
        }
      },
      cancel: stop,
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "video/h264",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      },
    });
  });

  app.post("/:serial/action", async (c) => {
    const serial = c.req.param("serial");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const parsed = ActionBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid action payload" }, 400);
    }

    try {
      const action =
        parsed.data.type === "swipe"
          ? {
              type: "swipe" as const,
              x1: parsed.data.x1,
              y1: parsed.data.y1,
              x2: parsed.data.x2,
              y2: parsed.data.y2,
              ...(parsed.data.durationMs !== undefined ? { durationMs: parsed.data.durationMs } : {}),
            }
          : parsed.data;
      const result = await service.performAction(serial, action);
      if (!result.ok) return helpers.fail(c, 502, "adb_action_failed", result.error);
      return c.json(result, 200, { "cache-control": "no-store" });
    } catch (err) {
      if (err instanceof DeviceError) {
        return helpers.fail(c, err.status, err.code, err.message);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : "Action failed" }, 500);
    }
  });

  return app;
}
