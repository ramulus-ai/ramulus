export interface AdbDeviceInfo {
  serial: string;
  state: string;
  model: string;
  manufacturer: string;
  product: string;
  transportId?: string;
  width?: number;
  height?: number;
  brightness?: number;
  autoRotate?: boolean;
  userRotation?: number;
}

export interface AdbDevicesResponse {
  adbAvailable: boolean;
  devices: AdbDeviceInfo[];
}

export type AdbDeviceAction =
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: "key"; keycode: number }
  | { type: "text"; text: string }
  | { type: "rotate" }
  | { type: "brightness"; value: number };

export type AdbDeviceActionResult = { ok: true; device?: AdbDeviceInfo } | { ok: false; error: string };

export interface AdbClient {
  list(signal?: AbortSignal): Promise<AdbDevicesResponse>;
  frame(serial: string, signal?: AbortSignal): Promise<Blob>;
  stream(serial: string, maxLongSide: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  action(serial: string, action: AdbDeviceAction): Promise<AdbDeviceActionResult>;
}

export function createAdbClient(request: (path: string, init: RequestInit) => Promise<Response>): AdbClient {
  const path = (serial: string) => `/api/adb/${encodeURIComponent(serial)}`;
  return {
    async list(signal) {
      const response = await request("/api/adb", { signal: signal ?? null, cache: "no-store" });
      const data = (await response.json()) as AdbDevicesResponse;
      if (typeof data?.adbAvailable !== "boolean" || !Array.isArray(data.devices))
        throw new Error("Invalid ADB device list");
      return data;
    },
    async frame(serial, signal) {
      const response = await request(`${path(serial)}/frame`, {
        signal: signal ?? null,
        cache: "no-store",
        headers: { accept: "image/png" },
      });
      return response.blob();
    },
    async stream(serial, maxLongSide, signal) {
      const response = await request(`${path(serial)}/h264?max=${maxLongSide}`, {
        signal,
        cache: "no-store",
        headers: { accept: "video/h264" },
      });
      if (!response.body) throw new Error("Missing Android screen stream");
      return response.body;
    },
    async action(serial, action) {
      const response = await request(`${path(serial)}/action`, { method: "POST", body: JSON.stringify(action) });
      const result = (await response.json()) as AdbDeviceActionResult;
      if (typeof result?.ok !== "boolean") throw new Error("Missing ADB action result");
      return result;
    },
  };
}
