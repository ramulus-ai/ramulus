# GenUI Component DSL (`genui:dsl`)

Author a `genui:dsl` fence in Markdown with PascalCase components. The compiler emits the same `.rm-*` kit markup as hand-written GenUI, so palettes, Liquid Glass, density and motion stay consistent. Only one fixed runtime script, binding `Checklist`/`Slider`/`Segmented` to `window.ramulus.state`, is generated; model-authored JavaScript never runs.

## Rules
- Quote attribute values. Bare flags such as `searchable` mean true. No expressions, no raw HTML, no `<script>`, no CSS.
- Text inside components and attribute values is HTML-escaped.
- `Code`, `Diff`, `Mermaid` and `Math` take literal body text kept verbatim (still HTML-escaped) until their closing tag; other components collapse whitespace.
- Unclosed tags auto-close during streaming; incomplete trailing tags are dropped until the next chunk.
- Unknown components are ignored with a diagnostic; their children still render.
- Malformed attributes are reported as `bad_attribute` and the element is skipped; later siblings still render.
- Limit nesting to 12 levels and 2,000 components. A table may contain up to 2,000 cells including headers and padding. Source and compiled HTML each have a 512 KiB limit.
- Check the unfenced body offline with `"$RAMULUS_CLI_BIN" genui validate --dsl --stdin --json < card.dsl`. The publish command still expects HTML.

## Components → kit markup
| Component | Attributes | Emits |
| --- | --- | --- |
| `Card` | `title`, `badge`, `tone` | `.rm-card.rm-stack` with `.rm-between` header when title or badge is set |
| `Stack` | — | `.rm-stack` |
| `Row` | `between` | `.rm-row` or `.rm-between` |
| `Grid` | `min` (px, 80–480; kit default when omitted) | `.rm-grid`, with `--rm-min` when `min` is set |
| `Divider` | — | `hr.rm-divider` |
| `Eyebrow` | `text` or text | `.rm-eyebrow` |
| `Sub` | `text` or text | `p.rm-sub` |
| `Subcard` | `title` | `.rm-subcard.rm-stack` |
| `Kpi` | `label`, `value`, `delta`, `trend` (`up`/`down`); text fills the missing side; text-only becomes the value | `.rm-kpi` with `.rm-kpi-label` / `.rm-kpi-val.num` / `.rm-kpi-delta` |
| `Badge` | `tone`, `label` or text | `.rm-badge.is-{tone}` |
| `Progress` | `label`, `value`, `max` (default 100) | `.rm-progress > i` with `.rm-pill` percent and `role="progressbar"` |
| `Kv` | `rows="Key\|Value;Key\|Value"` | `.rm-kv > .rm-kv-row > .rm-kv-k + .rm-kv-v` |
| `Table` | `head="A\|B\|C"`, `rows="a\|b\|c;d\|e\|f"`; opt-in smart table: `searchable`, `sortable`, `copyable`, `mobile="cards\|scroll"`, `title`, `state`, `compact`, `max-height` | `.rm-table-wrap > table.rm-table` by default; any smart attribute switches to `table.rm-table[data-rm-table]` hydrated by the kit (search, sort, copy, mobile card view, persisted view state). Numeric columns get `.is-num`, short rows pad, empty tables drop |
| `List` + `Item` | `List`: `cards`, `centered`; `Item`: `title`, `desc`, `end`, `icon`, `tone`, `num`; text fills missing `desc` | `ul.rm-list` + `li.rm-list-item` with `.rm-list-icon` / `.rm-list-num` / `.rm-list-body` |
| `Timeline` + `Step` | `Step`: `state` (`ok`/`active`/`warn`/`err`), `title`, `time`, `desc`; text is the title when `title` is omitted | `.rm-timeline` + `.rm-step.is-{state}` |
| `Callout` | `tone`: `tip`, `warn`, `err` | `.rm-callout.is-{tone}` |
| `Icon` | `name` (built-in icon id), `size` (10–64, default 15) | `i[data-rm-ic][data-size]` hydrated by the kit |
| `Disclosure` | `title`, `meta`, `open`, `state` | `[data-rm-disclosure]` hydrated into `.rm-disc-card` |
| `Segmented` | `options="A\|B\|C"`, `value`, `label`, `state` | `.rm-seg` with `aria-pressed` buttons; unknown `value` falls back to the first option |
| `Checklist` | `title`, `items="A\|B"`, `state` | checklist bound to `ramulus.state` with `n/m` badge (`is-ok` when all checked) |
| `Slider` | `label`, `min`, `max`, `value`, `step`, `unit`, `state` | `.rm-range` slider with `.rm-pill` readout, bound to `ramulus.state`; value snaps to `step` and clamps to range |
| `Code` | `path` (absolute, optional when body is inline), `lines` (e.g. `1-40`), `lang`, `title`; body is literal code, or empty to lazy-fetch the file over `ramulus.readFile` | `[data-rm-code]` hydrated into `.rm-code-card` with line numbers, tinting, copy and file jump |
| `Diff` | `path` (absolute), `area` (`staged`/`unstaged`), `title`; body is a literal unified patch, or empty to fetch over `ramulus.readDiff` | `[data-rm-diff]` hydrated into `.rm-diff-card` with +/- counts and line numbers |
| `Mermaid` | —; body is literal Mermaid source | `[data-rm-mermaid]` hydrated by the kit into an inline SVG diagram |
| `Math` | `block` (boolean, display mode); body is literal TeX | `[data-rm-math]` / `[data-rm-math-block]` hydrated by katex to MathML (katex is auto-inferred) |
| `Image` | `src` (absolute path), `alt`, `max-edge` (px, ≥ 240, default 960), `zoom` | `img[data-rm-img][data-max-edge]` (`data-rm-zoom` enables lightbox) hydrated by the Host image bridge |
| `Chips` | `items="A\|B\|C"` | `.rm-row` of `.rm-chip` pills |

`state` names are sanitized; non-ASCII names (e.g. `state="验收清单"`) receive a stable hash suffix to reduce collisions. Give each interactive control a distinct key. An empty `state` falls back to the component's `title`/`label` or its default key.

## When to use plain `genui`
Use `genui` HTML for charts (`libs=chart`), media/screenshots, `data-rm-*` widgets (showcase, compare, audio, video), 3D and any custom script. `Code`, `Diff` and `Mermaid` are available in both formats. Mixing both in one reply is fine; keep one visual per reply.

## Example
````markdown
```genui:dsl title="Weather" summary="Portland 56°F, Seattle 53°F"
<Card title="Sunday" badge="Portland warmer">
  <Row between><Kpi label="Seattle high" value="53°F" /><Kpi label="Portland high" value="56°F" delta="+3°F" trend="up" /></Row>
  <Table head="City|High|Low" rows="Seattle|53|38;Portland|56|39" />
</Card>
```
````
