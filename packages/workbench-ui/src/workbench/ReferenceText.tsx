import { Fragment, type ReactNode } from "react";
import { previewLinks, resolveRamulusUriTarget, useScopedRamulusEntityIndex } from "../model/ramulus-entities.ts";
import { handleRenderedMarkdownCopy } from "../model/reference-clipboard.ts";
import { renderInlineTokenPreview } from "./inline-token-icons.tsx";

interface ReferenceTextProps {
  inert?: boolean | undefined;
  text: string;
  /** Original offsets let search keep its highlights even when a URI becomes a much shorter label. */
  renderText?: (text: string, offset: number) => ReactNode;
  highlight?: (start: number, end: number) => boolean;
}

/** Inline, non-interactive references for previews where the containing row already owns the action. */
export function ReferenceText(props: ReferenceTextProps) {
  if (!/ramulus:\/\/|artifact:/i.test(props.text)) return props.renderText?.(props.text, 0) ?? props.text;
  return <LinkedText {...props} />;
}

function LinkedText({ text, renderText, highlight, inert }: ReferenceTextProps) {
  const index = useScopedRamulusEntityIndex(inert ? null : text);
  const nodes: ReactNode[] = [];
  let last = 0;
  const appendText = (end: number) => {
    if (end <= last) return;
    const value = text.slice(last, end);
    nodes.push(<Fragment key={last}>{renderText?.(value, last) ?? value}</Fragment>);
  };
  for (const { start, end, href, target, label } of previewLinks(text)) {
    appendText(start);
    const resolved = resolveRamulusUriTarget(target, index, label);
    const chip = renderInlineTokenPreview(resolved, href);
    nodes.push(
      <Fragment key={start}>{highlight?.(start, end) ? <mark className="hist-mark">{chip}</mark> : chip}</Fragment>,
    );
    last = end;
  }
  appendText(text.length);
  return <span onCopy={handleRenderedMarkdownCopy}>{nodes}</span>;
}
