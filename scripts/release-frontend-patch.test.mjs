import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { authenticate, digest, unpack, validName } from "../apps/desktop/src/main/frontend-archive.ts";
import worker from "../infra/releases-worker/worker.mjs";
import { RELEASE_POLICY_PUBLIC_KEY } from "../packages/core/src/release-policy.ts";
import { packFrontend, signFrontend, uploadFrontend } from "./frontend-patch.mjs";

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const identity = { target: "desktop", shell: "1.0.2", channel: "stable" };
const meta = {
  ...identity,
  sequence: 1,
  issued: 1000,
  expires: 2000,
  protocol: 1,
  percent: 100,
  commit: "a".repeat(40),
};
function files(t) {
  const dir = mkdtempSync(join(tmpdir(), "ui-patch-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const v of ["old", "new"]) {
    mkdirSync(join(dir, v, "assets"), { recursive: true });
    writeFileSync(join(dir, v, "index.html"), v);
    writeFileSync(join(dir, v, "assets/main.js"), "import './chunk.js'");
    writeFileSync(join(dir, v, "assets/chunk.js"), v);
  }
  return { dir, base: join(dir, "old"), next: join(dir, "new") };
}

test("enabled frontend channels pin distinct P-256 public keys independently of the settings policy", () => {
  const keys = JSON.parse(
    readFileSync(new URL("../infra/releases-worker/frontend-keys.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(Object.keys(keys).sort(), ["beta", "nightly", "stable"]);
  const used = new Set();
  for (const pin of [RELEASE_POLICY_PUBLIC_KEY, ...Object.values(keys)]) {
    if (pin === "") continue;
    assert.equal(typeof pin, "string");
    const pub = createPublicKey({ key: Buffer.from(pin, "base64"), format: "der", type: "spki" });
    assert.equal(pub.asymmetricKeyDetails?.namedCurve, "prime256v1");
    assert.equal(pub.export({ format: "der", type: "spki" }).toString("base64"), pin);
    const { x, y } = pub.export({ format: "jwk" });
    const point = JSON.stringify([x, y]);
    assert(!used.has(point), "Use a different signing key for each channel and the release policy");
    used.add(point);
  }
});

test("full and cumulative patches reproduce the renderer from the immutable shell", (t) => {
  const { base, next } = files(t);
  for (const delta of [false, true]) {
    const { data, artifact, stats } = packFrontend(next, delta ? base : undefined);
    assert.equal(stats.reused, delta ? "import './chunk.js'".length : 0);
    const receipt = signFrontend({ ...meta, ...artifact }, pair.privateKey, key);
    const pointer = authenticate(receipt, key, identity);
    const result = unpack(pointer, data, (path) => readFileSync(join(base, path)));
    for (const [path, bytes] of result) assert.deepEqual(bytes, readFileSync(join(next, path)));
    assert.equal(result.size, 3);
    if (delta) assert.throws(() => unpack(pointer, data, () => Buffer.from("wrong base")));
    assert.throws(() => authenticate({ ...receipt, payload: `${receipt.payload} ` }, key, identity));
    for (const change of [{ target: "android" }, { shell: "1.0.1" }, { channel: "beta", shell: "1.0.2-beta.1" }])
      assert.throws(() => authenticate(receipt, key, { ...identity, ...change }));
    data[10] ^= 1;
    assert.throws(() => unpack(pointer, data, () => null));
  }
});

test("rejects links, native artifacts, duplicate names, unlisted bytes and noncanonical entries", (t) => {
  const { dir, next } = files(t);
  for (const path of [
    "../index.html",
    "/index.html",
    "assets/../x.js",
    "app.asar",
    "assets/host.node",
    "assets/foo.dex",
    "assets/a.html",
    "a/b/c.js",
    "C:/file.js",
    "assets/CON.js",
  ])
    assert.equal(validName(path), false);
  if (process.platform !== "win32") {
    symlinkSync(join(dir, "old", "index.html"), join(next, "assets", "link.js"));
    assert.throws(() => packFrontend(next));
  }
  const b = Buffer.from("x");
  const row = ["index.html", 1, digest(b), false];
  for (const rows of [[row, row], [row, ["INDEX.HTML", ...row.slice(1)]], [["../root.js", ...row.slice(1)]], [row]]) {
    const header = Buffer.from(JSON.stringify(rows));
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(header.length);
    const data = gzipSync(Buffer.concat([bytes, header, b, b]));
    assert.throws(() =>
      unpack({ ...meta, index: digest(header), bytes: data.length, digest: digest(data) }, data, () => null),
    );
  }
});

test("serves only exact pointers and content-addressed gzip files without automatic decoding", async () => {
  const env = { RELEASES_KV: { get: async (name) => new TextEncoder().encode(name).buffer } };
  const response = async (path, method = "GET") =>
    worker.fetch(new Request(`https://releases.ramulus.dev/frontend/v1/${path}`, { method }), env);
  const ptr = await response("desktop/stable/1.0.2/index.json");
  assert.equal(ptr.headers.get("cache-control"), "no-store");
  assert.equal(await ptr.text(), "frontend/v1/desktop/stable/1.0.2/index.json");
  const path = `assets/${"a".repeat(64)}.gz`;
  const blob = await response(path);
  assert.equal(blob.headers.get("content-type"), "application/octet-stream");
  assert.equal(blob.headers.get("content-encoding"), null);
  assert.equal((await response(path, "HEAD")).body, null);
  assert.equal((await response(path, "POST")).status, 405);
  assert.equal((await response("assets/test.gz")).status, 404);
});

test("publishes the exact reviewed bytes before the pointer, refuses replay and checks withdrawal", async (t) => {
  const { next } = files(t);
  const { data, artifact } = packFrontend(next);
  const receipt = signFrontend({ ...meta, ...artifact }, pair.privateKey, key);
  const restore = signFrontend({ ...meta, sequence: 2, bytes: 0, digest: null, index: null }, pair.privateKey, key);
  const cfg = { token: "test", accountId: "local", namespaceId: "local" };
  const kv = new Map();
  let corruptAsset = true;
  let replacePointer = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    if (options.method === "PUT") {
      assert.ok(options.body instanceof FormData);
      const value = Buffer.from(await options.body.get("value").arrayBuffer());
      assert.deepEqual(JSON.parse(options.body.get("metadata")), { size: value.length, sha256: digest(value) });
      kv.set(path, path.endsWith(".json") ? value.toString() : value);
      return new Response();
    }
    if (!kv.has(path)) return new Response(null, { status: 404 });
    if (path.endsWith(".gz") && corruptAsset) return new Response("incomplete");
    if (path.endsWith(".json") && replacePointer && kv.get(path) === JSON.stringify(restore))
      return Response.json(
        signFrontend({ ...JSON.parse(restore.payload), commit: "b".repeat(40) }, pair.privateKey, key),
      );
    return new Response(kv.get(path));
  });
  const send = () => uploadFrontend(receipt, key, identity, data, cfg);
  const withdraw = () => uploadFrontend(restore, key, identity, null, cfg);
  await assert.rejects(withdraw, /previous frontend revision/);
  await assert.rejects(send, /readback/);
  assert.deepEqual([...kv.keys()], [`frontend/v1/assets/${artifact.digest}.gz`]);
  corruptAsset = false;
  await send();
  const path = "frontend/v1/desktop/stable/1.0.2/index.json";
  assert.equal(kv.get(path), JSON.stringify(receipt));
  await assert.rejects(send, /sequence/);
  replacePointer = true;
  await assert.rejects(withdraw, /Check publication/);
  assert.equal(kv.get(path), JSON.stringify(restore));
  await assert.rejects(send, /sequence/);
});

test("update archive and pointer HEAD read only exact KV metadata and match streaming GET", async () => {
  for (const archive of [true, false]) {
    const bytes = Buffer.from(archive ? "gzip bytes" : '{"signed":"metadata"}');
    const metadata = { sha256: digest(bytes), size: bytes.length };
    const key = archive ? `frontend/v1/assets/${metadata.sha256}.gz` : "frontend/v1/desktop/stable/1.0.2/index.json";
    const etag = `"${metadata.sha256}"`;
    let reads = 0;
    let legacy = false;
    const kv = {
      async list({ prefix, limit }) {
        assert.equal(limit, 1);
        return { keys: [{ name: prefix === key ? key : `${prefix}.bak`, metadata: legacy ? {} : metadata }] };
      },
      async getWithMetadata(name, type) {
        assert.equal(type, "stream");
        if (name !== key) return { value: null, metadata: null };
        reads++;
        return { value: new Response(bytes).body, metadata: legacy ? null : metadata };
      },
    };
    const request = (method, condition, name = key) =>
      worker.fetch(
        new Request(`https://releases.ramulus.dev/${name}`, {
          method,
          headers: condition ? { "if-none-match": condition } : {},
        }),
        { RELEASES_KV: kv },
      );
    const head = await request("HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get("etag"), etag);
    assert.equal(head.headers.get("content-length"), String(bytes.length));
    assert.equal(head.headers.get("cache-control"), archive ? "public, max-age=31536000, immutable" : "no-store");
    assert.equal((await request("HEAD", `W/${etag}`)).status, 304);
    assert.equal(reads, 0);
    const get = await request("GET", '"old"');
    assert.deepEqual([...get.headers], [...head.headers]);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
    assert.equal((await request("GET", `"old", ${etag}`)).status, 304);
    assert.equal(reads, archive ? 1 : 2);
    const other = key.replace(metadata.sha256, "b".repeat(64)).replace("1.0.2", "1.0.3");
    for (const method of ["HEAD", "GET"]) {
      const missing = await request(method, "*", other);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get("cache-control"), "no-store");
    }
    legacy = true;
    const before = reads;
    assert.deepEqual([...(await request("HEAD")).headers], [...head.headers]);
    assert.equal(reads, before + 1);
    assert.deepEqual(Buffer.from(await (await request("GET")).arrayBuffer()), bytes);
  }
});

test("versioned R2 HEAD and matching validators avoid opening bodies, missing versions still redirect", async () => {
  const key = "v1.2.3/desktop.zip";
  const payload = "versioned";
  let reads = 0;
  const meta = {
    size: payload.length,
    httpEtag: '"r2-object"',
    writeHttpMetadata: (headers) => headers.set("content-type", "application/zip"),
  };
  const bucket = {
    async head(name) {
      return name === key ? meta : null;
    },
    async get(name) {
      if (name !== key) return null;
      reads++;
      return { ...meta, body: new Response(payload).body };
    },
  };
  const request = (method, condition, name = key) =>
    worker.fetch(
      new Request(`https://releases.ramulus.dev/${name}`, {
        method,
        headers: condition ? { "if-none-match": condition } : {},
      }),
      { RELEASES_R2: bucket },
    );
  const head = await request("HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get("content-length"), String(payload.length));
  assert.equal(head.headers.get("etag"), meta.httpEtag);
  assert.equal(head.headers.get("cache-control"), "public, max-age=31536000, immutable");
  for (const method of ["HEAD", "GET"]) {
    const unchanged = await request(method, meta.httpEtag);
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body, null);
    const missing = await request(method, undefined, "v1.2.3/missing.zip");
    assert.equal(missing.status, 302);
    assert.ok(missing.headers.get("location").endsWith("/v1.2.3/missing.zip"));
  }
  assert.equal(reads, 0);
  const get = await request("GET", '"old"');
  assert.deepEqual([...get.headers], [...head.headers]);
  assert.equal(await get.text(), payload);
  assert.equal(reads, 1);
  bucket.head = async () => ({ size: payload.length });
  assert.deepEqual([...(await request("HEAD")).headers], [...head.headers]);
  assert.equal(reads, 2);
  delete bucket.head;
  assert.deepEqual([...(await request("HEAD")).headers], [...head.headers]);
  assert.equal(reads, 3);
});
