import { describe, expect, it } from "vitest";
import { compileGenuiDsl, extractGenuiFences, lintGenuiHtml, parseGenuiFenceHeader } from "./genui.ts";

describe("genui:dsl fence header", () => {
  it("flags format=dsl without changing kind", () => {
    expect(
      parseGenuiFenceHeader('genui:dsl title="Latency" summary="US 42ms" kind=chart libs=chart height=320'),
    ).toEqual({
      title: "Latency",
      summary: "US 42ms",
      kind: "chart",
      libs: ["chart"],
      height: 320,
      format: "dsl",
    });
    expect(parseGenuiFenceHeader("ramulus-genui:DSL Architecture Overview")).toEqual({
      title: "Architecture Overview",
      kind: "custom",
      libs: [],
      format: "dsl",
    });
    expect(parseGenuiFenceHeader("genui")).toEqual({ kind: "custom", libs: [] });
  });
});

describe("compileGenuiDsl", () => {
  it("bounds both source and output and rejects oversize rectangular tables before padding", () => {
    for (const source of [
      "字".repeat(180_000),
      `<Code>${"&".repeat(110_000)}</Code>`,
      `<Table head="${"x|".repeat(50)}" rows="${"a;".repeat(50)}" />`,
      `${"<Stack>".repeat(12)}<Divider />${"</Stack>".repeat(12)}`,
    ]) {
      const result = compileGenuiDsl(source);
      expect(result.issues.some((issue) => issue.code === "limit")).toBe(true);
      expect(result.html).toBe("");
    }
  });

  it("does not inject a runtime for literal examples of interactive attributes", () => {
    expect(compileGenuiDsl('<Code> data-rm-dsl-slider="demo"</Code>').html).not.toContain("<script>");
  });

  it("compiles Card + Kpi + Badge with kit defaults", () => {
    const r = compileGenuiDsl(
      '<Card title="Latency" badge="P95" tone="ok"><Kpi label="US" value="42ms" delta="-3ms" trend="down" /><Badge tone="warn" label="EU high" /></Card>',
    );
    expect(r.complete).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.html).toContain('<div class="rm-card rm-stack">');
    expect(r.html).toContain('<div class="rm-title">Latency</div>');
    expect(r.html).toContain('<span class="rm-badge is-ok">P95</span>');
    expect(r.html).toContain('<div class="rm-kpi-label">US</div><div class="rm-kpi-val num">42ms</div>');
    expect(r.html).toContain('<div class="rm-kpi-delta is-down">-3ms</div>');
    expect(r.html).toContain('<span class="rm-badge is-warn">EU high</span>');
  });

  it("compiles Table from pipe/semicolon attributes and escapes cells", () => {
    const r = compileGenuiDsl('<Table head="City|High" rows="Seattle|53;Portland|<b>56</b>" />');
    expect(r.html).toContain('<thead><tr><th scope="col">City</th><th scope="col">High</th></tr></thead>');
    expect(r.html).toContain("<td>Portland</td><td>&lt;b&gt;56&lt;/b&gt;</td>");
  });

  it("aligns numeric Table columns, pads short rows, and keeps escaped text correct", () => {
    const r = compileGenuiDsl('<Table head="Name|Score|Muted" rows="A|42|-3.5;B|7" />');
    expect(r.html).toContain(
      '<th scope="col">Name</th><th scope="col" class="is-num">Score</th><th scope="col" class="is-num">Muted</th>',
    );
    expect(r.html).toContain('<td>B</td><td class="is-num">7</td><td class="is-num"></td>');
    const t = compileGenuiDsl("<Sub>&amp; 5 < 10</Sub>");
    expect(t.complete).toBe(true);
    expect(t.html).toContain('<p class="rm-sub">&amp; 5 &lt; 10</p>');
  });

  it("falls back to text for Kpi, Step and Item, and drops empty blocks", () => {
    const r = compileGenuiDsl(
      '<Kpi label="Latency">42ms</Kpi><Timeline><Step state="ok">Done</Step></Timeline><List><Item title="Draft">Share with QA</Item></List><Kv rows="" /><Table head="" rows="" />',
    );
    expect(r.complete).toBe(true);
    expect(r.html).toContain('<div class="rm-kpi-label">Latency</div><div class="rm-kpi-val num">42ms</div>');
    expect(r.html).toContain('<div class="rm-step-title">Done</div>');
    expect(r.html).not.toContain("rm-step-desc");
    expect(r.html).toContain('<div class="rm-list-desc">Share with QA</div>');
    expect(r.html).not.toContain("rm-kv");
    expect(r.html).not.toContain("rm-table");
  });

  it("keeps text-only Kpi as the value and treats empty state as absent", () => {
    const k = compileGenuiDsl("<Kpi>42ms</Kpi>");
    expect(k.html).toContain('<div class="rm-kpi-val num">42ms</div>');
    expect(k.html).not.toContain("rm-kpi-label");
    expect(compileGenuiDsl("<Kpi />").html).toBe("");
    const empty = compileGenuiDsl('<Checklist items="a" state="" />');
    const bare = compileGenuiDsl('<Checklist items="a" />');
    expect(empty.html.match(/data-rm-dsl-checklist="([^"]+)"/)?.[1]).toBe("dsl.checklist");
    expect(bare.html.match(/data-rm-dsl-checklist="([^"]+)"/)?.[1]).toBe("dsl.checklist");
    const titled = compileGenuiDsl('<Checklist title="T" items="a" state="" />');
    expect(titled.html).toContain('data-rm-dsl-checklist="dsl.T"');
  });

  it("clamps Slider to max after snapping to step and falls back on empty label", () => {
    const r = compileGenuiDsl('<Slider min="0" max="10" value="10" step="4" state="s" />');
    expect(r.html).toContain('value="10"');
    expect(r.html).toContain('aria-label="Slider"');
  });

  it("keeps distinct state keys for non-ASCII names and defaults invalid selections", () => {
    const a = compileGenuiDsl('<Checklist items="a" state="验收 清单" />');
    const b = compileGenuiDsl('<Checklist items="a" state="部署 清单" />');
    const keyOf = (html: string) => /data-rm-dsl-checklist="([^"]+)"/.exec(html)![1]!;
    expect(keyOf(a.html)).not.toBe(keyOf(b.html));
    expect(keyOf(a.html)).toMatch(/^dsl\.[A-Za-z0-9_.-]+\.[a-z0-9]+$/);
    expect(compileGenuiDsl('<Segmented options="A|B" value="Z" state="s" />').html).toContain(
      'aria-pressed="true" data-rm-dsl-seg-opt="A"',
    );
    expect(compileGenuiDsl('<Segmented options="" /><Checklist items="" />').html).toBe("");
    expect(compileGenuiDsl('<Grid><Kpi label="A" value="1" /></Grid>').html).toContain('<div class="rm-grid">');
    expect(
      compileGenuiDsl('<Slider label="S" min="1" max="5" value="3" step="0.5" unit="份" state="s" />').html,
    ).toContain('data-rm-dsl-unit="份"');
  });

  it("compiles List + Item", () => {
    const r = compileGenuiDsl(
      '<List><Item title="Draft notes" desc="Share with QA" end="today" /><Item title="Launch" /></List>',
    );
    expect(r.html).toContain('<ul class="rm-list">');
    expect(r.html).toContain(
      '<div class="rm-list-title">Draft notes</div><div class="rm-list-desc">Share with QA</div>',
    );
    expect(r.html).toContain('<span class="rm-list-end">today</span>');
  });

  it("compiles Grid, Divider, Eyebrow, Sub, Subcard, Progress, Kv, Timeline/Step, Icon, Disclosure, Segmented", () => {
    const r = compileGenuiDsl(
      [
        '<Grid min="200"><Subcard title="A"><Eyebrow>EY</Eyebrow><Sub>note</Sub><Divider /><Icon name="check" size="14" /></Subcard></Grid>',
        '<Progress label="Done" value="7" max="10" />',
        '<Kv rows="Region|US;P95|42ms" />',
        '<Timeline><Step state="ok" title="Plan" time="09:00" desc="Done" /><Step state="active" title="Build" /></Timeline>',
        '<Disclosure title="Notes" meta="3 items" open="true">Body</Disclosure>',
        '<Segmented label="View" options="Day|Week" state="view" />',
      ].join(""),
    );
    expect(r.complete).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.html).toContain('<div class="rm-grid" style="--rm-min:200px">');
    expect(r.html).toContain('<div class="rm-subcard rm-stack"><div class="rm-title">A</div>');
    expect(r.html).toContain('<div class="rm-eyebrow">EY</div>');
    expect(r.html).toContain('<p class="rm-sub">note</p>');
    expect(r.html).toContain('<hr class="rm-divider" />');
    expect(r.html).toContain('<i data-rm-ic="check" data-size="14"></i>');
    expect(r.html).toContain(
      'class="rm-progress" role="progressbar" aria-valuemin="0" aria-valuemax="10" aria-valuenow="7"',
    );
    expect(r.html).toContain('<i style="width:70%"></i>');
    expect(r.html).toContain(
      '<div class="rm-kv"><div class="rm-kv-row"><div class="rm-kv-k">Region</div><div class="rm-kv-v">US</div></div>',
    );
    expect(r.html).toContain('<div class="rm-timeline"><div class="rm-step is-ok">');
    expect(r.html).toContain(
      '<div class="rm-step-head"><div class="rm-step-title">Plan</div><span class="rm-step-time">09:00</span></div><div class="rm-step-desc">Done</div>',
    );
    expect(r.html).toContain('data-rm-disclosure data-title="Notes" data-meta="3 items" data-open="true">Body</div>');
    expect(r.html).toContain('class="rm-seg" role="group" data-rm-dsl-segmented="dsl.view"');
    expect(r.html).toContain('<button type="button" aria-pressed="true" data-rm-dsl-seg-opt="Day">Day</button>');
    expect(r.html).toContain("applySegmented");
  });

  it("item icon, card without title, and checklist without title omit empty wrappers", () => {
    const r = compileGenuiDsl(
      '<Card badge="Only"><List cards><Item icon="check" tone="ok" num="1" title="A" /></List></Card><Checklist items="One|Two" />',
    );
    expect(r.html).not.toContain('<div class="rm-title"></div>');
    expect(r.html).not.toContain('style="cursor:pointer"');
    expect(r.html).toContain('<ul class="rm-list is-cards">');
    expect(r.html).toContain('<span class="rm-list-icon is-ok"><i data-rm-ic="check" data-size="16"></i></span>');
    expect(r.html).toContain('<span class="rm-list-num">1</span>');
    expect(r.html).toContain('<div class="rm-row"><span class="rm-badge" data-rm-dsl-count>0/2</span></div>');
  });

  it("reports bad_attribute on malformed attributes without dropping later nodes", () => {
    const r = compileGenuiDsl('<Row><Badge tone=oops>X</Badge><Kpi label="A" value="1" /></Row>');
    expect(r.issues.some((i) => i.code === "bad_attribute")).toBe(true);
    expect(r.html).toContain('<div class="rm-kpi-label">A</div>');
  });

  it("compiled output passes lintGenuiHtml without errors", () => {
    const r = compileGenuiDsl(
      [
        '<Card title="All" badge="Ready" tone="ok">',
        '<Row between><Kpi label="A" value="1" delta="+1" trend="up" /><Badge tone="info">Info</Badge></Row>',
        '<Grid min="200"><Subcard title="S"><Eyebrow>E</Eyebrow><Sub>Sub</Sub><Divider /></Subcard></Grid>',
        '<Progress label="P" value="3" max="5" /><Kv rows="K|V" />',
        '<Table head="A|B" rows="1|2" />',
        '<List cards><Item icon="check" tone="ok" num="1" title="T" desc="D" end="E" /></List>',
        '<Timeline><Step state="ok" title="T" time="1" desc="D" /></Timeline>',
        '<Callout tone="tip">Note</Callout><Disclosure title="D" open="true">Body</Disclosure>',
        '<Icon name="check" size="14" /><Segmented options="A|B" state="s" />',
        '<Checklist title="C" items="a|b" state="c" /><Slider label="S" min="1" max="5" value="3" state="sl" />',
        "</Card>",
      ].join(""),
    );
    expect(r.complete).toBe(true);
    expect(r.html).not.toContain('class="rm-title"></div>');
    expect(r.html).toContain('data-interactive="true"');
    const lint = lintGenuiHtml(r.html);
    expect(lint.errors).toEqual([]);
  });

  it("binds Checklist and Slider to ramulus.state through the fixed runtime", () => {
    const r = compileGenuiDsl(
      '<Checklist title="Launch tasks" state="tasks" items="QA pass|Draft notes" /><Slider label="Servings" min="1" max="8" value="4" state="servings" unit="份" />',
    );
    expect(r.html).toContain('data-rm-dsl-checklist="dsl.tasks"');
    expect(r.html).toContain('data-rm-dsl-check="0"');
    expect(r.html).toContain('data-rm-dsl-slider="dsl.servings"');
    expect(r.html).toContain('<input type="range" class="rm-range" min="1" max="8" value="4"');
    expect(r.html).toContain("window.ramulus.state");
  });

  it("tolerates streaming truncation and reports incomplete", () => {
    const r = compileGenuiDsl('<Card title="Draft"><Kpi label="A" value="1" /><Kpi label="B" val');
    expect(r.complete).toBe(false);
    expect(r.html).toContain('<div class="rm-title">Draft</div>');
    expect(r.html).toContain('<div class="rm-kpi-label">A</div>');
    expect(r.issues.some((i) => i.code === "truncated")).toBe(true);
  });

  it("rejects unknown components and raw HTML", () => {
    const r = compileGenuiDsl('<script>alert(1)</script><Unknown><Kpi label="A" value="1" /></Unknown>');
    expect(r.html).not.toContain("<script>");
    expect(r.html).not.toContain("<Unknown");
    expect(r.html).toContain('<div class="rm-kpi-label">A</div>');
    expect(r.issues.filter((i) => i.code === "unknown_component").length).toBe(2);
  });

  it("auto-closes unclosed elements at EOF", () => {
    const r = compileGenuiDsl('<Stack><Row><Badge tone="info">Open</Badge>');
    expect(r.html).toBe(
      '<div class="rm-stack"><div class="rm-row"><span class="rm-badge is-info">Open</span></div></div>',
    );
  });

  it("compiles Code with literal body text and file attributes", () => {
    const r = compileGenuiDsl(
      [
        '<Code path="packages/core/src/genui.ts" lines="1-40" lang="ts" title="core">',
        "  const a = 1;",
        "  const b = a < 2 && c > 3;",
        "</Code>",
      ].join("\n"),
    );
    expect(r.complete).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.html).toContain(
      '<div data-rm-code data-path="packages/core/src/genui.ts" data-lines="1-40" data-lang="ts" data-title="core">',
    );
    expect(r.html).toContain("\n  const a = 1;\n  const b = a &lt; 2 &amp;&amp; c &gt; 3;\n</div>");
    expect(compileGenuiDsl('<Code path="apps/host/src/server.ts" />').html).toContain(
      '<div data-rm-code data-path="apps/host/src/server.ts"></div>',
    );
    expect(compileGenuiDsl("<Code></Code>").html).toBe("");
    expect(compileGenuiDsl("<Code><b>x</b></Code>").html).toContain("<div data-rm-code>&lt;b&gt;x&lt;/b&gt;</div>");
  });

  it("compiles Diff with inline patch and staged area", () => {
    const r = compileGenuiDsl('<Diff path="apps/host/src/x.ts" area="staged" title="Fix">@@ -1 +1 @@\n-a\n+b</Diff>');
    expect(r.html).toBe(
      '<div data-rm-diff data-path="apps/host/src/x.ts" data-area="staged" data-title="Fix">@@ -1 +1 @@\n-a\n+b</div>',
    );
    expect(compileGenuiDsl('<Diff path="a.ts" area="weird" />').html).toBe('<div data-rm-diff data-path="a.ts"></div>');
    expect(compileGenuiDsl("<Diff></Diff>").html).toBe("");
    expect(compileGenuiDsl('<Diff area="staged">+x</Diff>').html).toBe('<div data-rm-diff data-area="staged">+x</div>');
  });

  it("compiles Mermaid with literal source and drops empty diagrams", () => {
    const r = compileGenuiDsl("<Mermaid>flowchart LR\n  A --> B</Mermaid>");
    expect(r.html).toBe("<div data-rm-mermaid>flowchart LR\n  A --&gt; B</div>");
    expect(compileGenuiDsl("<Mermaid>   </Mermaid>").html).toBe("");
  });

  it("truncates raw-text components while streaming without reporting bad attributes", () => {
    const r = compileGenuiDsl('<Code lang="ts">const partial = 1;');
    expect(r.complete).toBe(false);
    expect(r.html).toContain('<div data-rm-code data-lang="ts">const partial = 1;</div>');
    expect(r.issues.some((i) => i.code === "truncated")).toBe(true);
    expect(r.issues.some((i) => i.code === "unknown_component")).toBe(false);
  });

  it("compiles Math as literal TeX into inline or block declarative nodes", () => {
    expect(compileGenuiDsl("<Math>E = mc^2</Math>").html).toBe("<span data-rm-math>E = mc^2</span>");
    expect(compileGenuiDsl('<Math block="true">\\frac{a}{b}</Math>').html).toBe(
      "<div data-rm-math-block>\\frac{a}{b}</div>",
    );
    expect(compileGenuiDsl("<Math>a < b & c</Math>").html).toBe("<span data-rm-math>a &lt; b &amp; c</span>");
    expect(compileGenuiDsl("<Math>   </Math>").html).toBe("");
  });

  it("compiles Image into img[data-rm-img] with alt and optional max-edge/zoom", () => {
    expect(compileGenuiDsl('<Image src="/abs/shot.png" alt="Shot" max-edge="640" zoom />').html).toBe(
      '<img data-rm-img="/abs/shot.png" alt="Shot" data-max-edge="640" data-rm-zoom>',
    );
    expect(compileGenuiDsl('<Image src="/abs/a.png" max-edge="100" />').html).toBe(
      '<img data-rm-img="/abs/a.png" alt="">',
    );
    expect(compileGenuiDsl('<Image alt="No source" />').html).toBe("");
  });

  it("compiles Chips into kit chip pills", () => {
    expect(compileGenuiDsl('<Chips items="Alpha|Beta|<b>x</b>" />').html).toBe(
      '<div class="rm-row"><span class="rm-chip">Alpha</span><span class="rm-chip">Beta</span><span class="rm-chip">&lt;b&gt;x&lt;/b&gt;</span></div>',
    );
    expect(compileGenuiDsl('<Chips items=" | " />').html).toBe("");
  });

  it("upgrades Table to the kit smart table when enhanced attributes are set", () => {
    const r = compileGenuiDsl(
      '<Table head="Name|Score" rows="A|1;B|2" searchable sortable="false" copyable="false" mobile="cards" title="Scores" state="scores" compact max-height="320" />',
    );
    expect(r.complete).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.html).toContain(
      '<table class="rm-table" data-rm-table data-searchable="true" data-sortable="false" data-copyable="false" data-mobile="cards" data-title="Scores" data-state-key="dsl.scores" data-compact="true" data-max-height="320px">',
    );
    expect(r.html).not.toContain("rm-table-wrap");
    expect(r.html).toContain('<td class="is-num">1</td>');
    expect(
      compileGenuiDsl('<Table head="A" rows="1" searchable="false" mobile="bogus" max-height="none" />').html,
    ).toContain('data-searchable="false" data-max-height="none"');
    expect(compileGenuiDsl('<Table head="A" rows="1" searchable="false" mobile="bogus" />').html).not.toContain(
      "data-mobile",
    );
    expect(compileGenuiDsl('<Table head="Name" rows="Alpha" />').html).toBe(
      '<div class="rm-table-wrap"><table class="rm-table"><thead><tr><th scope="col">Name</th></tr></thead><tbody><tr><td>Alpha</td></tr></tbody></table></div>',
    );
  });
});

describe("extractGenuiFences with genui:dsl", () => {
  it("compiles DSL fences to HTML and infers title", () => {
    const md = [
      "```genui:dsl",
      '<Card title="Weather">',
      '<Kpi label="Seattle" value="53°F" />',
      "</Card>",
      "```",
    ].join("\n");
    const fences = extractGenuiFences(md);
    expect(fences).toHaveLength(1);
    expect(fences[0]!.format).toBe("dsl");
    expect(fences[0]!.title).toBe("Weather");
    expect(fences[0]!.html).toContain('<div class="rm-kpi-val num">53°F</div>');
    expect(fences[0]!.plainText).toContain("Seattle");
  });
});
