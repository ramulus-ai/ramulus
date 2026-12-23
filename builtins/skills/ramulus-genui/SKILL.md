---
name: ramulus-genui
version: "1.6.5"
description: "Show charts, flows and UI comparisons. Use one visual for complex findings. Keep simple replies brief."
domain: genui
---

# Ramulus GenUI (`ramulus-genui`)

Before the final reply, decide what the reader needs to see. For a flow, comparison of three or more options, multi-state diagnosis, UI evidence, benchmark or audit, show one focused visual and a short takeaway. Use verified evidence. Keep routine edits, status checks and brief answers in prose. Respect a request for plain text.

## Choose the format
| Use GenUI | Stay in Markdown |
| --- | --- |
| ≥3 options / trade-offs, scorecards | Brief Q&A, 1–3 bullets |
| Trends, benchmarks (`libs=chart`, `.rm-kpi`) | Simple 2-column tables |
| Architecture, state machines, flows (`data-rm-mermaid`) | Routine edits / short snippets |
| Animations, complex interactions, dynamic flows (`data-rm-video`) | A single timing value |
| UI/style shots, diffs, ≥2 shots, MP4/audio (`data-rm-showcase`/`compare`/`video`/`audio`) | Single plain image (`![alt](path)`) |
| Pickers, calculators, timelines, code/diff/table, diagnostics, audits, acceptance, risk rankings (`ramulus.submit`, `data-rm-*`) | Raw HTML to copy (`html` fence) |

Prefer one card/reply and concise complementary prose. **Visual media:** prefer a short [replay](references/motion-replay.md) (`data-rm-video`) for animations or complex flows; screenshots/before-after (`data-rm-showcase`/`compare`) for frontend/style changes; and supporting images when useful.

## 3 ways to emit
1. **Inline fence** (0 tool calls, add `summary="..."`):
   ````markdown
   ```genui title="Latency" summary="US 42ms, EU 68ms" kind=chart libs=chart
   <div class="rm-card rm-stack">
     <div class="rm-between"><div class="rm-title">Latency</div><span class="rm-badge is-ok">P95 ms</span></div>
     <div style="position:relative;height:190px"><canvas id="c"></canvas></div>
   </div>
   <script>window.ramulus.chart("c",{type:"bar",data:{labels:["US","EU"],datasets:[{label:"P95 ms",data:[42,68]}]}});</script>
   ```
   ````
2. **Engine (`create_genui`)**: persists & archives media (`bundle_assets: true`); emit `::genui{id="..." title="..."}` on a bare Markdown line.
3. **CLI**: validate, then publish with `"$RAMULUS_CLI_BIN" genui`; put the returned ref on a bare Markdown line.

### Component DSL (`genui:dsl`) — preferred for standard cards
Use the fence `genui:dsl` with PascalCase components when the visual is built from kit primitives. No CSS, no raw HTML, no model-authored JavaScript. The fence accepts the same `title=`, `summary=`, `kind=`, `libs=`, `height=` header attributes.
```genui:dsl title="Latency" summary="US 42ms, EU 68ms"
<Card title="Latency" badge="P95 ms" tone="ok">
  <Row between><Kpi label="US" value="42ms" delta="-3ms" trend="down" /><Kpi label="EU" value="68ms" /></Row>
  <Table head="Region|P95 ms" rows="US|42;EU|68" />
</Card>
```
- Components: `Card` (title, badge, tone), `Stack`, `Row` (`between`), `Grid` (min), `Divider`, `Eyebrow`, `Sub`, `Subcard` (title), `Kpi` (label, value, delta, trend), `Badge` (tone), `Progress` (label, value, max), `Kv` (rows), `Table` (head/rows, `|` cells, `;` rows; smart: `searchable`, `sortable`, `copyable`, `mobile`, `title`, `state`, `compact`, `max-height`), `List` + `Item` (title, desc, end, icon, tone, num), `Timeline` + `Step` (title, time, desc, state: ok/active/warn/err), `Callout` (tone: tip/warn/err), `Icon` (name, size), `Disclosure` (title, meta, open, state), `Segmented` (options, value, label, state — persists via `ramulus.state`), `Checklist` (title, items, state — persists via `ramulus.state`), `Slider` (label, min, max, value, unit, state — persists via `ramulus.state`), `Code` (path, lines, lang, title + literal body), `Diff` (path, area, title + literal patch), `Mermaid` (literal diagram source), `Math` (block + literal TeX), `Image` (src absolute path, alt, max-edge, zoom), `Chips` (items).
- Tones: `ok`, `warn`, `err`, `info`, `accent`. Text and attributes are always escaped. For charts, media, raw HTML or custom scripts, use a normal `genui` fence.
- Full component map: [Component DSL](references/dsl-components.md).

## Primitives, paths & sandbox
- Use `.rm-card`, tokens & `data-rm-*` widgets.
- **Icons**: `<i data-rm-ic="check" data-size="14"></i>` auto-hydrates; `ramulus.icon()` returns SVG HTML string — use in HTML/`innerHTML`, never `replaceWith()`/`appendChild()`/`textContent`.
- **Paths (offline CSP)**:
  - **Media** (`data-rm-img`/`video`/`audio`, `data-src`/`before`/`after`/`poster`, `loadImage`/`loadMedia`): **abs paths only** (no `<img/video/audio src>`, `file://`, `./`, `../`, bare names); `publish`/`create_genui` archive temp files (`genui-asset:...`).
  - **Workspace files** (`data-rm-code`/`diff`, `data-file`, `read*`/`openFile`): repo-relative or abs (no `./`, `../`, `fetch()`, `<a href="./...">`).
- **Bridge**: `ramulus.state`/`localStorage`, `submit()`, `openUri`/`openUrl`/`openFile`/`openDiff`, `read*`, `loadImage`/`loadMedia`.
- **Sandbox** (`connect-src 'none'`): no CDNs/fetches/Tailwind/`100vh` (`80–1500px`), no `:root`/hardcoded bg, `360–900px`, `<style>` → HTML → `<script>`.

## References
| Need | Read |
| --- | --- |
| Tokens, `.rm-*` classes & 127 icons | [Design system & native kit](references/design-system.md) |
| Offline `chart`/`d3`/`katex`/`marked`/`react`/`three` & bridge | [Libraries & native bridge](references/libs-and-bridge.md) |
| Motion & interaction capture/replay | [Motion replay](references/motion-replay.md) |
| `[data-rm-*]` widgets, paths, state & media RPCs | [Widgets, state & media RPC](references/widgets-and-media.md) |
| `genui:dsl` components, attributes & markup map | [Component DSL](references/dsl-components.md) |
