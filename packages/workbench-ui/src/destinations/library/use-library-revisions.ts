import { cacheScopeKey, HostRequestError } from "@ramulus/client";
import type { LibraryEntry, LibraryRevisionItem } from "@ramulus/core";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";

/** Share the read-only list. Restoring, pinning and exporting still require Host verification. */
export function useLibraryRevisions(entry?: LibraryEntry) {
  const host = useHostStore();
  const denied = useHostTree((state) => {
    if (!entry) return false;
    if (!state.library.some((row) => row.id === entry.id && row.createdAt === entry.createdAt)) return true;
    const source = state.hostSources?.find((h) => entry.id.startsWith(`${h.reference}~`));
    return (source?.connection ?? state.connection) === "unauthorized" || source?.enabled === false;
  });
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
    { staleTimeMs: 15_000, gcTimeMs: 30_000, sizeOf: (data) => JSON.stringify(data).length * 2 },
  );
  const error = denied || !!result.error || (!!key && !result.loading && result.data === null);
  return { history: error ? null : result.data, loading: result.loading, error, retry: () => void result.refresh() };
}
