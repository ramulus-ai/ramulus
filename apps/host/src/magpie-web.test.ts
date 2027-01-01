import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MagpieWeb } from "./magpie-web.ts";

describe.skipIf(process.platform === "win32")("Magpie Web", () => {
  it("keeps native login, assets and authenticated calls on one loopback service and expires the session", {
    timeout: 30_000,
  }, async () => {
    const folder = mkdtempSync(join(tmpdir(), "magpie-web-"));
    const exe = join(folder, "magpie");
    const key = "temporary-secret-value";
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      const cookie = `magpie_web_${req.socket.localPort}=${key}`;
      if (req.url === `/?k=${key}`) {
        res.writeHead(303, { "Set-Cookie": `${cookie}; HttpOnly`, Location: "/" }).end();
        return;
      }
      if (req.headers.cookie !== cookie || req.headers.authorization || req.headers["accept-encoding"] !== "identity") {
        res.writeHead(403).end();
        return;
      }
      calls.push(`${req.method} ${req.url}`);
      switch (req.url) {
        case "/":
          res.end(
            '<script type="importmap">{"imports":{"./lazy.js":"./lazy.js?v=a","./i18n.js":"./i18n.js?v=all"}}</script>' +
              '<script src="boot.js"></script><script src="i18n.js?v=local&l=zh"></script>' +
              '<script src="app.js"></script><link href="app.css">' +
              '<script type="late" src="late.js?v=l"></script><link rel="late" href="late.css?v=l">',
          );
          return;
        case "/boot.js":
          res.end("window.bootPrefs={web:true}");
          return;
        case "/app.js":
          res.end('import "./lib/first.js"; sheet.href = "optional.css"');
          return;
        case "/lib/first.js":
          res.end('export { value } from "./second.js"');
          return;
        case "/i18n.js?v=local&l=zh":
          res.end("localized");
          return;
        case "/lazy.js?v=a":
          res.end('import "./nested.js"; css.href = "lazy.css"');
          return;
        case "/nested.js":
          res.end("window.nestedAsset=true");
          return;
        case "/late.js?v=l":
          res.end("window.lateAsset=true");
          return;
        case "/late.css?v=l":
          res.end("late");
          return;
        case "/api/redirect":
          res.writeHead(302, { Location: "/outside" }).end();
          return;
        case "/api/disclose":
          res.end(key);
          return;
        case "/api/settings": {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          res.setHeader("Set-Cookie", cookie);
          res.setHeader("X-Magpie-Same", "1");
          res.end(Buffer.concat(chunks));
          return;
        }
        default:
          res.end("asset");
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing listener");
    const web = new MagpieWeb();
    const signal = new AbortController().signal;
    try {
      writeFileSync(
        exe,
        `#!/bin/sh
test "$*" = 'web --addr 127.0.0.1:0 --no-open' || exit 1
echo "the magpie service serves this page: http://127.0.0.1:${address.port}/?k=${key}"
`,
      );
      chmodSync(exe, 0o700);
      const [one, two] = await Promise.all([web.open(exe, {}), web.open(exe, {})]);
      expect(one.id).toBe(two.id);
      expect(calls.filter((call) => call === "GET /")).toHaveLength(1);
      expect(JSON.stringify(one)).not.toContain(key);
      const decoded = gunzipSync(Buffer.from(one.bundle, "base64")).toString();
      const payload = JSON.parse(decoded);
      expect(payload.files).toEqual({
        "app.css": "asset",
        "app.js": 'import "./lib/first.js"; sheet.href = "optional.css"',
        "i18n.js": "localized",
        "lib/first.js": 'export { value } from "./second.js"',
        "lib/second.js": "asset",
      });
      expect(payload.assets).toEqual({
        "i18n.js": "i18n.js?v=local&l=zh",
        "lib/first.js": "lib/first.js",
        "lib/second.js": "lib/second.js",
        "optional.css": "optional.css",
        "lazy.js": "lazy.js?v=a",
        "app.js": "app.js",
        "app.css": "app.css",
        "late.js": "late.js?v=l",
        "late.css": "late.css?v=l",
      });
      expect(calls).not.toContain("GET /lazy.js?v=a");
      expect(calls).not.toContain("GET /late.js?v=l");
      expect(calls).not.toContain("GET /late.css?v=l");
      expect(calls).not.toContain("GET /i18n.js?v=all");
      expect(calls).not.toContain("GET /optional.css");
      const asset = (path: string) => web.request({ id: one.id, path, method: "GET", asset: true }, signal);
      expect((await asset("optional.css"))?.status).toBe(200);
      await expect(asset("i18n.js?v=all")).rejects.toThrow();
      await expect(asset("lazy.css")).rejects.toThrow();
      await expect(asset("lazy.js?v=other")).rejects.toThrow();
      await expect(asset("missing.js")).rejects.toThrow();
      const lazy = await asset("lazy.js?v=a");
      expect(lazy?.status).toBe(200);
      expect(Buffer.from(lazy!.base64, "base64").toString()).toBe('import "./nested.js"; css.href = "lazy.css"');
      expect(calls).not.toContain("GET /nested.js");
      const nested = await asset("nested.js");
      expect(nested?.status).toBe(200);
      expect(Buffer.from(nested!.base64, "base64").toString()).toBe("window.nestedAsset=true");
      expect((await asset("lazy.css"))?.status).toBe(200);
      const late = await asset("late.js?v=l");
      expect(late?.status).toBe(200);
      expect(Buffer.from(late!.base64, "base64").toString()).toBe("window.lateAsset=true");
      expect((await asset("late.css?v=l"))?.status).toBe(200);
      const input = { id: one.id, path: "api/settings", method: "POST" as const, body: "{}" };
      const result = await web.request(input, signal);
      expect(result?.headers).toEqual({ "x-magpie-same": "1" });
      expect(Buffer.from(result!.base64, "base64").toString()).toBe("{}");
      await expect(web.request({ ...input, path: "api/redirect" }, signal)).rejects.toThrow();
      expect(calls).not.toContain("GET /outside");
      await expect(web.request({ ...input, path: "api/disclose" }, signal)).rejects.toThrow();
      web.close();
      expect(await web.request(input, signal)).toBeNull();
      expect(calls.filter((call) => call === "POST /api/settings")).toHaveLength(1);
      const fresh = await web.open(exe, {});
      expect(fresh.id).not.toBe(one.id);
      expect(await web.request(input, signal)).toBeNull();
      // The handoff launcher has exited. The app it reported is still usable.
      expect((await web.open(exe, {})).id).toBe(fresh.id);
      web.close();
      const stop = join(folder, "stop");
      writeFileSync(
        exe,
        `#!/bin/sh
echo "magpie web on http://127.0.0.1:${address.port}/?k=${key}"
while [ ! -e "${stop}" ]; do /bin/sleep 0.05; done
`,
      );
      const owned = await web.open(exe, {});
      writeFileSync(stop, "");
      await expect
        .poll(() => web.request({ id: owned.id, path: "api/health", method: "GET" }, signal), { timeout: 5_000 })
        .toBeNull();
      rmSync(stop);
      const replacement = await web.open(exe, {});
      expect(replacement.id).not.toBe(owned.id);
      web.shutdown();
      await expect(web.open(exe, {})).rejects.toThrow("Host stopped");
    } finally {
      web.close();
      server.closeAllConnections();
      server.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
