// Retry only the initial request. A different origin must supply the entire
// file, since an existing partial download may refer to a different version.
export async function openVoiceDownload(
  fetchFn: typeof fetch,
  url: string,
  officialUrl: string,
  offset = 0,
  signal?: AbortSignal,
) {
  const open = async (source: string, start: number) => {
    signal?.throwIfAborted();
    const headers = start ? { Range: `bytes=${start}-` } : {};
    const response =
      signal || start ? await fetchFn(source, { headers, signal: signal ?? null }) : await fetchFn(source);
    if (response.status === 206 && (!start || !response.headers.get("content-range")?.startsWith(`bytes ${start}-`))) {
      await response.body?.cancel();
      throw new RangeError("Unexpected voice download range");
    }
    return response;
  };
  try {
    const response = await open(url, offset);
    const restart = offset > 0 && response.status === 416;
    if (response.ok || (url === officialUrl && !restart)) return response;
    await response.body?.cancel();
  } catch (error) {
    if (signal?.aborted || (url === officialUrl && !(offset && error instanceof RangeError))) throw error;
  }
  return open(officialUrl, 0);
}
