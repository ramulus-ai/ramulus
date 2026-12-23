import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenuiDirective, type GenuiSurfaceDocument } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { EXIT_OK } from "../framework/envelope.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("ramulus genui CLI", () => {
  it("publishes from stdin and file, lists, and fetches GenUI surfaces in Pinned Agent Mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cli-genui-"));
    const surfaces = new Map<string, GenuiSurfaceDocument>();
    let seq = 1;

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization;
      if (auth !== "Ramulus-Agent tok-genui-test-12345678901234567890") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "unauthorized", message: "bad token" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/agents/a_test/genui") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            title: string;
            html: string;
            summary?: string | null;
            kind?: GenuiSurfaceDocument["kind"];
            libs?: GenuiSurfaceDocument["libs"];
            heightHint?: number | null;
          };
          const id = `gen_cli_${seq++}`;
          const warnings = body.html.includes("missing-rel.png")
            ? ['[relative_media_path] Relative media path ("./missing-rel.png") is fragile']
            : undefined;
          const doc: GenuiSurfaceDocument = {
            id,
            ownerKind: "agent",
            ownerId: "a_test",
            workspaceId: "w_test",
            turnId: null,
            title: body.title,
            summary: body.summary ?? null,
            kind: body.kind ?? "custom",
            libs: body.libs ?? [],
            heightHint: body.heightHint ?? null,
            sha256: "a".repeat(64),
            sizeBytes: Buffer.byteLength(body.html, "utf8"),
            createdAt: 1000 + seq,
            ref: formatGenuiDirective(id, body.title),
            ...(warnings ? { warnings } : {}),
            html: body.html,
          };
          surfaces.set(id, doc);
          const { html: _h, ...meta } = doc;
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify(meta));
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/agents/a_test/genui") {
        const items = [...surfaces.values()].map(({ html: _h, ...meta }) => meta);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items }));
        return;
      }

      const getMatch = /^\/api\/genui\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && getMatch?.[1]) {
        const found = surfaces.get(decodeURIComponent(getMatch[1]));
        if (!found) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "not_found", message: "missing" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json", etag: `"genui-${found.sha256}"` });
        res.end(JSON.stringify(found));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "not_found", message: url.pathname }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const agentEnv = {
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_AGENT_TOKEN: "tok-genui-test-12345678901234567890",
      RAMULUS_AGENT_ID: "a_test",
      HOME: dir,
    };
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
      () => rmSync(dir, { recursive: true, force: true }),
    );

    // 1. Help & schema introspection
    const helpRes = await runCli(["genui", "--help"], agentEnv);
    expect(helpRes.exitCode).toBe(EXIT_OK);
    expect(helpRes.stdout).toContain("publish");

    // 2. Publish via inline --html
    const pubInline = await runCli(
      [
        "genui",
        "publish",
        "--title",
        "Throughput Chart",
        "--kind",
        "chart",
        "--libs",
        "chart",
        "--summary",
        "Peak 1200 req/s",
        "--html",
        '<div class="rm-card"><canvas id="c"></canvas></div>',
        "--json",
      ],
      agentEnv,
    );
    expect(pubInline.exitCode).toBe(EXIT_OK);
    const envJson = JSON.parse(pubInline.stdout) as { ok: boolean; data: { id: string; ref: string; libs: string[] } };
    expect(envJson.ok).toBe(true);
    expect(envJson.data.ref).toBe(`::genui{id="${envJson.data.id}" title="Throughput Chart"}`);
    expect(envJson.data.libs).toEqual(["chart"]);

    // 3. Publish via --file with --delete-source
    const htmlFile = join(dir, "tmp-card.html");
    writeFileSync(htmlFile, '<div class="rm-card">From file</div>', "utf8");
    const pubFile = await runCli(
      ["genui", "publish", "--title", "File Card", "--file", htmlFile, "--delete-source"],
      agentEnv,
    );
    expect(pubFile.exitCode).toBe(EXIT_OK);
    expect(pubFile.stdout.trim()).toMatch(/^::genui\{id="gen_cli_\d+" title="File Card"\}$/);

    // 3b. Publish without --title infers from HTML .rm-title cleanly
    const pubInferred = await runCli(
      [
        "genui",
        "publish",
        "--kind",
        "card",
        "--html",
        '<div class="rm-card"><div class="rm-title">Inferred KPI</div></div>',
      ],
      agentEnv,
    );
    expect(pubInferred.exitCode).toBe(EXIT_OK);
    expect(pubInferred.stdout.trim()).toMatch(/^::genui\{id="gen_cli_\d+" title="Inferred KPI"\}$/);

    // 4. List & get
    const listRes = await runCli(["genui", "list", "--json"], agentEnv);
    expect(listRes.exitCode).toBe(EXIT_OK);
    const listJson = JSON.parse(listRes.stdout) as { data: Array<{ id: string }> };
    expect(listJson.data).toHaveLength(3);

    const getRes = await runCli(["genui", "get", envJson.data.id, "--html-only"], agentEnv);
    expect(getRes.exitCode).toBe(EXIT_OK);
    expect(getRes.stdout).toContain('<canvas id="c"></canvas>');

    // 5. Offline static validation (`ramulus genui validate`) catches external CDNs (error) & Tailwind/details/missing assets (warnings)
    const validRes = await runCli(
      [
        "genui",
        "validate",
        "--html",
        '<div class="rm-card"><div class="rm-title">Clean Card</div><div data-rm-disclosure data-title="More">Body</div></div>',
        "--json",
      ],
      agentEnv,
    );
    expect(validRes.exitCode).toBe(EXIT_OK);
    const validJson = JSON.parse(validRes.stdout) as {
      ok: boolean;
      data: { ok: boolean; warnings: unknown[]; inferredTitle: string };
    };
    expect(validJson.ok).toBe(true);
    expect(validJson.data.ok).toBe(true);
    expect(validJson.data.warnings).toHaveLength(0);
    expect(validJson.data.inferredTitle).toBe("Clean Card");

    const warnRes = await runCli(
      [
        "genui",
        "validate",
        "--cwd",
        dir,
        "--html",
        '<div class="bg-white rounded-xl p-4"><details><summary>Raw</summary></details><img data-rm-img="missing.png" /><a href="./README.md">Doc</a><video data-rm-video data-src="file:///tmp/v.mp4"></video><script>fetch("./data.json")</script></div>',
        "--json",
      ],
      agentEnv,
    );
    expect(warnRes.exitCode).toBe(EXIT_OK);
    const warnJson = JSON.parse(warnRes.stdout) as { data: { warnings: Array<{ code: string }> } };
    const warnCodes = warnJson.data.warnings.map((w) => w.code);
    expect(warnCodes).toContain("raw_details");
    expect(warnCodes).toContain("missing_local_asset");
    expect(warnCodes).toContain("relative_media_path");
    expect(warnCodes).toContain("file_uri_media_path");
    expect(warnCodes).toContain("empty_media_attr_with_data_src");
    expect(warnCodes).toContain("raw_local_href");
    expect(warnCodes).toContain("relative_fetch_blocked");

    const badRawImg = await runCli(
      ["genui", "validate", "--html", '<div class="rm-card"><img src="./shot.png" /></div>', "--json"],
      agentEnv,
    );
    expect(badRawImg.exitCode).not.toBe(EXIT_OK);
    expect(badRawImg.stdout + badRawImg.stderr).toContain("raw_local_media_src");

    // 6. Publish text mode keeps stdout strictly ::genui{...} while writing Host warnings to stderr
    const pubWarn = await runCli(
      [
        "genui",
        "publish",
        "--title",
        "Warn Card",
        "--html",
        '<div class="rm-card"><img data-rm-img="./missing-rel.png" /></div>',
      ],
      agentEnv,
    );
    expect(pubWarn.exitCode).toBe(EXIT_OK);
    expect(pubWarn.stdout.trim()).toMatch(/^::genui\{id="gen_cli_\d+" title="Warn Card"\}$/);
    expect(pubWarn.stderr).toContain("[relative_media_path]");

    const badCdn = await runCli(
      [
        "genui",
        "validate",
        "--html",
        '<script src="https://cdn.example.com/chart.js"></script><div class="rm-card">x</div>',
        "--json",
      ],
      agentEnv,
    );
    expect(badCdn.exitCode).not.toBe(EXIT_OK);
    expect(badCdn.stdout + badCdn.stderr).toContain("external_cdn_blocked");

    // 7. Component DSL input compiles before offline validation
    const dslRes = await runCli(
      [
        "genui",
        "validate",
        "--dsl",
        "--html",
        '<Card title="Latency" badge="P95"><Row between><Kpi label="US" value="42ms" /><Kpi label="EU" value="68ms" /></Row></Card>',
        "--json",
      ],
      agentEnv,
    );
    expect(dslRes.exitCode).toBe(EXIT_OK);
    expect((JSON.parse(dslRes.stdout) as { data: { inferredTitle: string } }).data.inferredTitle).toBe("Latency");

    const badDsl = await runCli(["genui", "validate", "--dsl", "--html", '<Card title="A"><Bogus /></Card>'], agentEnv);
    expect(badDsl.exitCode).not.toBe(EXIT_OK);
    expect(badDsl.stdout + badDsl.stderr).toContain("unknown_component");

    const crossed = await runCli(["genui", "validate", "--dsl", "--html", "<Card><Row></Card>", "--json"], agentEnv);
    expect(crossed.exitCode).not.toBe(EXIT_OK);
    expect(crossed.stdout + crossed.stderr).toContain("unexpected_close");
    const incomplete = await runCli(["genui", "validate", "--dsl", "--html", "<Card>", "--json"], agentEnv);
    expect(incomplete.exitCode).not.toBe(EXIT_OK);
    expect(incomplete.stdout + incomplete.stderr).toContain("genui_dsl_invalid");

    // Interactive DSL compiles its fixed runtime script and still passes the offline lint.
    const interactiveDsl = await runCli(
      [
        "genui",
        "validate",
        "--dsl",
        "--html",
        '<Card title="Tasks"><Checklist title="Todo" items="a|b" state="t" /><Slider label="N" min="0" max="10" value="3" state="s" /><Segmented label="V" options="A|B" value="A" state="g" /></Card>',
        "--json",
      ],
      agentEnv,
    );
    expect(interactiveDsl.exitCode).toBe(EXIT_OK);
    const interactiveData = JSON.parse(interactiveDsl.stdout) as { data: { ok: boolean; warnings: unknown[] } };
    expect(interactiveData.data.ok).toBe(true);
    expect(interactiveData.data.warnings).toEqual([]);

    // Raw-text, media, chip and smart-table DSL components compile cleanly under the offline lint.
    const shotPath = join(dir, "shot.png");
    writeFileSync(shotPath, "png", "utf8");
    const richDsl = await runCli(
      [
        "genui",
        "validate",
        "--dsl",
        "--html",
        `<Card title="T"><Code path="/abs/x.ts" lines="1-5" lang="ts">const a = 1;</Code><Diff path="/abs/x.ts" area="staged">+a</Diff><Mermaid>flowchart LR\n  A --> B</Mermaid><Math block="true">E = mc^2</Math><Image src="${shotPath}" alt="Shot" max-edge="640" /><Chips items="A|B" /><Table head="Name|Score" rows="A|1;B|2" searchable sortable="false" mobile="cards" title="S" state="s" /></Card>`,
        "--json",
      ],
      agentEnv,
    );
    expect(richDsl.exitCode).toBe(EXIT_OK);
    const richData = JSON.parse(richDsl.stdout) as { data: { ok: boolean; sizeBytes: number; warnings: unknown[] } };
    expect(richData.data.ok).toBe(true);
    expect(richData.data.warnings).toEqual([]);
    expect(richData.data.sizeBytes).toBeGreaterThan(500);
  });
});
