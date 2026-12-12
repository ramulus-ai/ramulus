export function matchesRenderer(value: string, renderer: URL): boolean {
  const url = URL.parse(value);
  if (!url) return false;
  url.hash = renderer.hash;
  return url.href === renderer.href;
}

export function developmentRendererUrl(value: string | undefined): URL | null {
  if (!value) return null;
  const url = URL.parse(value);
  if (
    url?.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("ELECTRON_RENDERER_URL must be a loopback HTTP URL");
  }
  return url;
}

export function webLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  return url.href;
}
