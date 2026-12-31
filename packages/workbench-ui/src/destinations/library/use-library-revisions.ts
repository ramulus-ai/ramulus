import { cacheScopeKey, HostRequestError } from "@ramulus/client";
import type { LibraryEntry, LibraryRevisionItem } from "@ramulus/core";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";

/** Share the read-only list. Restoring, pinning and exporting still require Host verification. */
export function useLibraryRevisions(entry?: LibraryEntry, submitting = false) {
  const host = useHostStore();
  const current = useHostTree((state) => {
    if (!entry) return null;
    const source = state.hostSources?.find((h) => entry.id.startsWith(`${h.reference}~`));
    if ((source?.connection ?? state.connection) === "unauthorized" || source?.enabled === false) return null;
    return state.library.find((row) => row.id === entry.id && row.createdAt === entry.createdAt) ?? null;
  });
  const denied = !!entry && current === null;
  const changed = current !== null && current.revision !== entry?.revision;
  const scope = entry && host.scopeForResource?.(entry.id);
  const read = host.client.libraryRevisions;
  const key =
    entry && read && !denied
      ? `library:revisions:${JSON.stringify([scope ? cacheScopeKey(scope) : null, entry.id, entry.createdAt, entry.revision])}`
      : null;
  const result = useHostResource<LibraryRevisionItem[] | null>(
    host,
    key,
    async (signal) => {
      if (!entry || !read) return null;
      try {
        const rows = await read(entry.id, signal);
        return [...rows].sort((a, b) => b.revision - a.revision);
      } catch (error) {
        // Replace any warm copy on authoritative denial or removal.
        if (error instanceof HostRequestError && [401, 403, 404, 410].includes(error.status)) return null;
        throw error;
      }
    },
    {
      // Keep the reviewed list visible during a write without refreshing the outgoing revision.
      enabled: !submitting && !changed,
      staleTimeMs: 15_000,
      gcTimeMs: 30_000,
      sizeOf: (data) => JSON.stringify(data).length * 2,
    },
  );
  const error = denied || !!result.error || (!!key && !result.loading && result.data === null);
  return {
    history: error ? null : result.data,
    loading: result.loading,
    replacement: changed ? current : null,
    error,
    retry: () => void result.refresh(),
  };
}
