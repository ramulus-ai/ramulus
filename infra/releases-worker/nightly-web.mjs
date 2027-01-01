import { githubDownloads } from "./nightly-github.mjs";
// One read-only application origin, separate from downloads. Always consult the
// current index slot before using a cached catalog, including after a withdrawal.
import { buildKey, indexKey, validateIndex } from "./nightly.mjs";
import { readManifest, verifiedBytes } from "./nightly-download.mjs";
import { hostedNightlyOrigin, webContentType } from "./nightly-web-assets.mjs";

const catalogs = new Map();
const baseHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow, nosnippet",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(self), microphone=(self), clipboard-read=(self), clipboard-write=(self)",
};

async function catalog(bucket, entry, ctx) {
  const cached = catalogs.get(entry.digest);
  if (cached && cached.version === entry.version && cached.sha === entry.sha) return cached;
  const { manifest } = await readManifest(bucket, entry, ctx, hostedNightlyOrigin);
  if (!manifest.hostedWeb) return null;
  const table = manifest.assets.find(a => a.name === "web-assets.json");
  const tar = manifest.assets.find(a => a.name === "web.tar");
  if (table.size > 1024 * 1024) throw Error("Oversize Web catalog");
  const raw = await verifiedBytes(ctx, hostedNightlyOrigin, table, 1024 * 1024,
    () => bucket.get(buildKey(entry.version, table.name)));
  const value = JSON.parse(new TextDecoder().decode(raw));
  if (value.schema !== 1 || value.version !== entry.version || value.sha !== entry.sha)
    throw Error("Web identity mismatch");
  if (catalogs.size >= 10) catalogs.delete(catalogs.keys().next().value);
  const result = { ...value, tar };
  catalogs.set(entry.digest, result);
  return result;
}

// Serve only actual application entry points. Never turn missing assets, APIs,
// OAuth provider routes or arbitrary requests into successful HTML responses.
const navigation = /^\/(?:index\.html|auth\/(?:callback|device)|s\/[\w-]+|invite|app|remote|pair|demo)?\/?$/;
const missing = () => new Response(null, { status: 404, headers: baseHeaders });
const unavailablePage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ramulus Nightly · 503</title>
<p>Ramulus Nightly is temporarily unavailable. Please try again in one minute.</p>
<p lang="zh-CN">Ramulus Nightly 暂时不可用，请一分钟后重试。</p>
</html>`;

async function serve(request, bucket, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, {status:405, headers:{...baseHeaders,allow:"GET, HEAD"}});
  const path = new URL(request.url).pathname;
  // Independent of the release archive so withdrawn and older builds share the policy.
  if (path === "/robots.txt") {
    return new Response(request.method === "HEAD" ? null : "User-agent: *\nAllow: /\n", {
      headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8" },
    });
  }
  const name = navigation.test(path) ? "index.html" : path.slice(1);
  const type = webContentType(name);
  if (!type || !/^(?:(?:assets|legal)\/)?[a-zA-Z0-9_+@.-]+$/.test(name)) return missing();
  const index = await bucket.get(indexKey);
  if (!index) throw Error("No release");
  const {history} = validateIndex(await index.json());
  if (!history.length) throw Error("No release");
  const hashed = /^assets\/.+-[\w-]{8,}\.[a-z0-9]+$/.test(name);
  // Only hashed lazy chunks may come from retained releases, for older open tabs.
  for (const entry of history.slice(0, hashed ? 10 : 1)) {
    const current = await catalog(bucket, entry, ctx);
    if (!current) {
      if (entry === history[0]) throw Error("Web unavailable");
      continue;
    }
    if (!Object.hasOwn(current.files, name)) continue;
    const file = current.files[name];
    if (!Number.isSafeInteger(file.offset) || file.offset < 512 || !Number.isSafeInteger(file.size) ||
      file.size < 1 || file.size > 32 * 1024 * 1024 || file.offset + file.size > current.tar.size)
      throw Error("Invalid Web resource bounds");
    const headers = { ...baseHeaders, "content-type": type, etag: `"${file.sha256}"`,
      "x-ramulus-version": current.version, "x-ramulus-revision": current.sha,
      ...(hashed ? { "cache-control": "public, max-age=31536000, immutable" } : {}) };
    const key = buildKey(entry.version, current.tar.name);
    const head = request.method === "HEAD";
    if (hashed && request.headers.get("if-none-match") === headers.etag)
      return new Response(null, {status:304,headers});
    // Resolve the live catalog before using any cached bytes. A rollback
    // cannot expose an entry page or chunk from a withdrawn build.
    const read = async () => {
      const object = head
        ? await bucket.head(key, {expected:current.tar})
        : await bucket.get(key, {expected:current.tar, range:{offset:file.offset,length:file.size}});
      if (object?.size !== current.tar.size) throw Error("Invalid Web archive");
      return { size: file.size, arrayBuffer: () => object.arrayBuffer() };
    };
    if (head) await read();
    const body = head ? null : await verifiedBytes(ctx, hostedNightlyOrigin, file, file.size, read);
    return new Response(body, {headers:{...headers,"content-length":String(file.size)}});
  }
  return missing();
}

const downloads = githubDownloads();

export default {
  async fetch(request, env, ctx) {
    try {
      return await serve(request, env.NIGHTLY_STORE ?? downloads, ctx);
    } catch {
      const headers = { ...baseHeaders, "retry-after": "60" };
      const page = navigation.test(new URL(request.url).pathname);
      if (page) headers["content-type"] = webContentType("index.html");
      return new Response(page && request.method === "GET" ? unavailablePage : null, { status: 503, headers });
    }
  },
};
