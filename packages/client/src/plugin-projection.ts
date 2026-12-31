import type { PluginChanges } from "@ramulus/core";
import { HostRequestError } from "./errors.ts";
import type { PluginClient } from "./plugin-client.ts";

type Listener = (updates: PluginChanges | null, ended?: true) => void;
interface Channel {
  controller: AbortController;
  listeners: Set<Listener>;
  seq: number;
  recovering: boolean;
}
const clients = new WeakMap<AbortSignal, Map<string, Channel>>();

/** One resumable stream per authorized client and visible workspace. Snapshot readers
 * join after their own snapshot. A newer shared cursor invalidates that snapshot. */
export function observePlugins(client: PluginClient, workspaceId: string, since: number, notify: Listener) {
  const session = client.session;
  let channels = clients.get(session);
  if (!channels) {
    channels = new Map();
    clients.set(session, channels);
  }
  const existing = channels.get(workspaceId);
  const channel: Channel = existing ?? {
    controller: new AbortController(),
    listeners: new Set(),
    seq: since,
    recovering: false,
  };
  channel.listeners.add(notify);
  if (!existing) {
    channels.set(workspaceId, channel);
    void follow(client, workspaceId, channel, session);
  } else if (existing.recovering) notify(null);
  else if (existing.seq > since) notify({ seq: existing.seq, reset: true, events: [] });
  return () => {
    channel.listeners.delete(notify);
    if (!channel.listeners.size && channels.get(workspaceId) === channel) {
      channels.delete(workspaceId);
      channel.controller.abort();
    }
  };
}

async function follow(client: PluginClient, workspaceId: string, channel: Channel, session: AbortSignal) {
  const signal = AbortSignal.any([channel.controller.signal, session]);
  const end = () => {
    const channels = clients.get(session);
    if (channels?.get(workspaceId) === channel) channels.delete(workspaceId);
    channel.controller.abort();
    for (const listener of channel.listeners) listener(null, true);
    channel.listeners.clear();
  };
  let interruptions = 0;
  while (!signal.aborted) {
    const opened = Date.now();
    try {
      for await (const batch of client.events(workspaceId, channel.seq, signal)) {
        if (signal.aborted) return;
        if (batch.events.length) interruptions = 0;
        channel.seq = batch.seq;
        if (!batch.reset && !batch.events.length && !channel.recovering) continue;
        const updates = channel.recovering ? { seq: batch.seq, events: [], reset: true } : batch;
        channel.recovering = false;
        for (const listener of channel.listeners) listener(updates);
      }
    } catch (error) {
      if (signal.aborted) return;
      // Authorization and compatibility failures need a fresh authorized snapshot.
      if (error instanceof HostRequestError && [401, 403, 404, 409, 410].includes(error.status)) {
        return end();
      }
      // Revalidate from the durable cursor after an interrupted response.
    }
    if (signal.aborted) return;
    // A proxy can return a successful handshake and immediately close the
    // response. Only a useful event or a full heartbeat interval proves health.
    if (Date.now() - opened >= 15000) interruptions = 0;
    if (++interruptions >= 6) return end();
    if (!channel.recovering) {
      channel.recovering = true;
      for (const listener of channel.listeners) listener(null);
    }
    if (signal.aborted) return;
    const retry = 500 * 2 ** (interruptions - 1);
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, retry);
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}
