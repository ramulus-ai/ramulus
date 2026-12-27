import { once } from "node:events";
import type { ServerType } from "@hono/node-server";

interface LanListenerOptions {
  port: number;
  enabled: () => boolean;
  listIps: () => string[];
  listen: (ip: string) => ServerType;
  attach: (server: ServerType, ip: string) => () => void;
  publish: (ips?: string[]) => void;
}

interface Listener {
  server: ServerType;
  detach: () => void;
}

async function closeListener({ server, detach }: Listener) {
  detach();
  if (!server.listening) {
    if ("closeAllConnections" in server) server.closeAllConnections();
    return;
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    if ("closeAllConnections" in server) server.closeAllConnections();
  });
}

/** Secondary listeners share one retry timer and never restart the primary HTTP server. */
export function createLanListeners(options: LanListenerOptions) {
  const active = new Map<string, Listener>();
  let chain = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function retry(attempt: number) {
    if (stopped || timer) return;
    // The interface fingerprint can stay unchanged after a port becomes available.
    const delay = [2_000, 10_000][attempt] ?? 60_000;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped && options.enabled()) void sync(true, attempt + 1);
    }, delay).unref();
  }

  async function clear() {
    const entries = [...active.values()];
    active.clear();
    await Promise.allSettled(entries.map(closeListener));
  }

  async function reconcile(enabled: boolean, attempt: number) {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    if (!enabled || options.port <= 0) {
      await clear();
      options.publish();
      return;
    }
    let targets: Set<string>;
    try {
      targets = new Set(options.listIps());
    } catch (error) {
      if (attempt <= 3) console.warn("[host] Could not enumerate LAN interfaces:", error);
      options.publish([...active.keys()]);
      retry(attempt);
      return;
    }
    for (const [ip, entry] of active) {
      if (!targets.has(ip) || !entry.server.listening) {
        active.delete(ip);
        await closeListener(entry);
      }
    }
    for (const ip of targets) {
      if (stopped || active.has(ip)) continue;
      let pending: ServerType | undefined;
      try {
        const server = options.listen(ip);
        pending = server;
        await once(server, "listening");
        if (stopped) {
          server.close();
          break;
        }
        const detach = options.attach(server, ip);
        active.set(ip, { server, detach });
        const lost = () => {
          // Deliberate removals drop ownership before closing the socket.
          if (stopped || active.get(ip)?.server !== server) return;
          active.delete(ip);
          void closeListener({ server, detach });
          options.publish([...active.keys()]);
          retry(0);
        };
        server.once("close", lost);
        server.on("error", (error: NodeJS.ErrnoException) => {
          // An invalid accept socket may still report listening. Leave transient
          // errors such as per-connection aborts to the HTTP server.
          if (error.syscall === "accept" && (error.code === "EINVAL" || error.code === "EBADF")) lost();
        });
      } catch (error) {
        if (attempt <= 3) console.warn(`[host] Could not bind LAN listener on ${ip}:${options.port}:`, error);
        pending?.close();
      }
    }
    if (stopped) return;
    const bound = [...targets].filter((ip) => active.has(ip));
    options.publish(bound);
    if (bound.length < targets.size) retry(attempt);
  }

  function sync(enabled: boolean, attempt = 0) {
    chain = chain.catch(() => {}).then(() => reconcile(enabled, attempt));
    return chain;
  }

  async function close() {
    stopped = true;
    clearTimeout(timer);
    await chain.catch(() => {});
    await clear();
  }

  return { sync, close };
}
