// Unified semantic <details>/<summary> disclosure primitive with Ramulus's outline chevron
// and generous-radius capsule/card styling (never raw browser black triangles).
import type { ReactNode } from "react";
import { Icon } from "../icons.tsx";

export type DisclosureVariant = "pill" | "section" | "card";

export function Disclosure({
  summary,
  trailing,
  variant = "pill",
  open,
  onToggle,
  mono = false,
  className = "",
  summaryClassName = "",
  bodyClassName = "",
  children,
}: {
  summary: ReactNode;
  trailing?: ReactNode;
  variant?: DisclosureVariant;
  open?: boolean | undefined;
  onToggle?: ((open: boolean) => void) | undefined;
  mono?: boolean;
  className?: string;
  summaryClassName?: string;
  bodyClassName?: string;
  children: ReactNode;
}) {
  return (
    <details
      className={`rm-disc is-${variant}${className ? ` ${className}` : ""}`}
      open={open}
      onToggle={onToggle ? (e) => onToggle(e.currentTarget.open) : undefined}
    >
      <summary className={`rm-disc-sum${summaryClassName ? ` ${summaryClassName}` : ""}`}>
        <Icon name="chev" cls="rm-disc-chev" />
        <span className={`rm-disc-label${mono ? " mono" : ""}`}>{summary}</span>
        {trailing ? <span className="rm-disc-trail">{trailing}</span> : null}
      </summary>
      <div className={`rm-disc-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>{children}</div>
    </details>
  );
}
