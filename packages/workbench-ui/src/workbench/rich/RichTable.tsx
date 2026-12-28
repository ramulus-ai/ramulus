// Scrollable GFM table card with sticky header, edge-scroll hints, Markdown copy and TSV (Excel/Sheets) copy.
import type { Token, Tokens } from "marked";
import { memo, type UIEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { clipTableBody } from "../../ui/table-scroll.ts";
import { tablePages } from "./table-rows.ts";

function tableToTsv(token: Tokens.Table): string {
  const esc = (s: string) => s.replace(/\t/g, " ").replace(/\r?\n/g, " ").trim();
  const lines = [token.header.map((c) => esc(c.text)).join("\t")];
  for (const row of token.rows) {
    lines.push(row.map((c) => esc(c.text)).join("\t"));
  }
  return lines.join("\n");
}

type RenderCell = (raw: string, tokens: Token[]) => string;

// Marked can suppress an autolink after an open anchor in an earlier cell
// or block. Include nested tokens and resolved reference targets in both
// the React comparison and the sanitized HTML cache.
export function tableCellTokenKey(tokens: Token[]): string {
  const only = tokens.length === 1 ? tokens[0] : undefined;
  if (only?.type === "text" && !only.tokens && !("escaped" in only)) return `t${only.text}`;
  return JSON.stringify(tokens);
}

const Cell = memo(
  function Cell({
    value,
    align,
    header,
    render,
  }: {
    value: Tokens.TableCell;
    align: Tokens.Table["align"][number];
    header: boolean;
    render: RenderCell;
  }) {
    const Tag = header ? "th" : "td";
    return (
      <Tag
        style={align ? { textAlign: align } : undefined}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by the Markdown cell renderer
        dangerouslySetInnerHTML={{ __html: render(value.text, value.tokens) }}
      />
    );
  },
  (a, b) =>
    a.render === b.render &&
    a.header === b.header &&
    a.align === b.align &&
    a.value.text === b.value.text &&
    (a.value.tokens === b.value.tokens || tableCellTokenKey(a.value.tokens) === tableCellTokenKey(b.value.tokens)),
);

const Row = memo(function Row({
  cells,
  align,
  header = false,
  render,
}: {
  cells: Tokens.TableCell[];
  align: Tokens.Table["align"];
  header?: boolean;
  render: RenderCell;
}) {
  return (
    <tr>
      {cells.map((cell, column) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: GFM cells are identified by position, including duplicates
        <Cell key={column} value={cell} align={align[column] ?? null} header={header} render={render} />
      ))}
    </tr>
  );
});

// Appending a line should not recreate an element for every completed row.
// Group siblings without introducing extra DOM or retaining old tables. A
// re-lex can replace any row, so compare every row identity within the group.
const ROWS_PER_GROUP = 16;
interface BodyProps {
  rows: Tokens.Table["rows"];
  align: Tokens.Table["align"];
  render: RenderCell;
}

const BodyRows = memo(
  function BodyRows({ rows, align, render }: BodyProps) {
    return rows.map((cells, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: streaming edits keep positions within each group
      <Row key={index} cells={cells} align={align} render={render} />
    ));
  },
  (a, b) =>
    a.render === b.render &&
    a.align === b.align &&
    a.rows.length === b.rows.length &&
    a.rows.every((cells, i) => cells === b.rows[i]),
);

// Completed pages retain their array identity across appends. Only regroup
// the active page. A new renderer or alignment still reaches every cell.
const BodyPage = memo(function BodyPage({ rows, align, render }: BodyProps) {
  return Array.from({ length: Math.ceil(rows.length / ROWS_PER_GROUP) }, (_, index) => {
    const start = index * ROWS_PER_GROUP;
    return <BodyRows key={start} rows={rows.slice(start, start + ROWS_PER_GROUP)} align={align} render={render} />;
  });
});

const CopyIcon = memo(Icon);

interface HorizontalFadeState {
  left: boolean;
  right: boolean;
}

const EDGE_EPSILON_PX = 2;

export const RichTable = memo(
  function RichTable({
    token,
    renderCellHtml,
    onCopy,
  }: {
    token: Tokens.Table;
    renderCellHtml: RenderCell;
    onCopy?: ((text: string) => void) | undefined;
  }) {
    const t = useT();
    const [copiedMode, setCopiedMode] = useState<"md" | "tsv" | null>(null);
    const [fade, setFade] = useState<HorizontalFadeState>({ left: false, right: false });
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const tableRef = useRef<HTMLTableElement | null>(null);

    const syncEdgeFade = useCallback((el: HTMLElement | null) => {
      if (!el) return;
      const overflow = el.scrollWidth - el.clientWidth;
      const left = overflow > EDGE_EPSILON_PX ? el.scrollLeft : 0;
      const nextLeft = left > EDGE_EPSILON_PX;
      const nextRight = left < overflow - EDGE_EPSILON_PX;
      setFade((cur) => (cur.left === nextLeft && cur.right === nextRight ? cur : { left: nextLeft, right: nextRight }));
    }, []);

    useEffect(
      () => () => {
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
      },
      [],
    );

    const handleScroll = useCallback(
      (event: UIEvent<HTMLDivElement>) => {
        syncEdgeFade(event.currentTarget);
        clipTableBody(event);
      },
      [syncEdgeFade],
    );

    const doCopy = useCallback(
      (mode: "md" | "tsv") => {
        const text = mode === "md" ? token.raw.trim() : tableToTsv(token);
        if (onCopy) onCopy(text);
        else void copyClientText(text);
        setCopiedMode(mode);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedMode((cur) => (cur === mode ? null : cur));
        }, 1400);
      },
      [onCopy, token],
    );

    // Edge hints and copy feedback change independently of the Markdown.
    const content = useMemo(
      () => (
        <>
          <thead>
            <Row cells={token.header} align={token.align} header render={renderCellHtml} />
          </thead>
          <tbody>
            {tablePages(token.rows).map((rows, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: pages have fixed positions across text edits
              <BodyPage key={index} rows={rows} align={token.align} render={renderCellHtml} />
            ))}
          </tbody>
        </>
      ),
      [token, renderCellHtml],
    );

    useEffect(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      syncEdgeFade(scroller);
      if (typeof ResizeObserver === "undefined") return;
      // Row appends usually change only height. A wider cell or a scrollbar
      // can change either width, including both in one delivery.
      const widths = new Map<Element, number>();
      const ro = new ResizeObserver((entries) => {
        let changed = false;
        for (const { target, contentRect } of entries) {
          if (widths.get(target) === contentRect.width) continue;
          widths.set(target, contentRect.width);
          changed = true;
        }
        if (changed) syncEdgeFade(scroller);
      });
      ro.observe(scroller);
      if (tableRef.current) ro.observe(tableRef.current);
      return () => ro.disconnect();
    }, [syncEdgeFade]);

    return (
      <div className="rich-card rich-table" data-cols={token.header.length}>
        <div className="rich-card-head rich-table-head">
          <span className="rich-card-meta num">
            {token.header.length} × {token.rows.length}
          </span>
          <span className="sp" />
          <button type="button" className="btn xs ghost" onClick={() => doCopy("md")}>
            <CopyIcon name={copiedMode === "md" ? "check" : "copy"} cls="xs" />
            <span>{t("rich.table.copyMd")}</span>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => doCopy("tsv")}>
            <span>{t("rich.table.copyTsv")}</span>
          </button>
        </div>
        <div
          className="rich-table-frame"
          data-fade-left={fade.left ? "true" : undefined}
          data-fade-right={fade.right ? "true" : undefined}
        >
          <div ref={scrollRef} className="rich-table-scroll" onScroll={handleScroll}>
            <table ref={tableRef}>{content}</table>
          </div>
        </div>
      </div>
    );
  },
  // Identical table source can have different tokens after a change upstream.
  (prev, next) =>
    prev.token === next.token && prev.renderCellHtml === next.renderCellHtml && prev.onCopy === next.onCopy,
);
