import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons.tsx";
import { CompanionTabButton } from "./CompanionTabButton.tsx";

export function PanelRow({
  tabKey,
  icon,
  iconTone,
  spinning = false,
  title,
  subtitle,
  related,
  tooltip,
  meta,
  dimmed = false,
  actions,
  onClick,
  onContextMenu,
  rowRef,
}: {
  tabKey?: string | undefined;
  icon: IconName | React.ReactElement;
  iconTone?: "attention" | "working" | "ok" | "error" | "brand" | "muted" | undefined;
  spinning?: boolean | undefined;
  title: string;
  subtitle?: ReactNode;
  related?: ReactNode;
  tooltip?: string | undefined;
  meta?: ReactNode;
  dimmed?: boolean | undefined;
  actions?: ReactNode;
  onClick?: (() => void) | undefined;
  onContextMenu?: ((e: React.MouseEvent<HTMLElement>) => void) | undefined;
  rowRef?: React.Ref<HTMLDivElement> | undefined;
}) {
  const hasActions = Boolean(actions);
  const leading =
    typeof icon === "string" ? (
      <span className="companion-orow-ic" data-tone={iconTone} aria-hidden="true">
        {spinning ? <span className="companion-orow-spin" /> : <Icon name={icon} cls="xs" />}
      </span>
    ) : (
      icon
    );
  const content = (
    <>
      {leading}
      <span className="companion-orow-copy">
        <span className="companion-orow-title ell">{title}</span>
        {subtitle ? <span className="companion-orow-sub ell">{subtitle}</span> : null}
      </span>
      {meta !== undefined && meta !== null ? <span className="companion-orow-meta num">{meta}</span> : null}
    </>
  );

  const main = (
    <div
      ref={rowRef}
      tabIndex={rowRef !== undefined ? -1 : undefined}
      className="companion-orow"
      data-dimmed={dimmed ? "true" : undefined}
      data-has-actions={hasActions ? "true" : undefined}
      title={tooltip ?? title}
    >
      {onClick ? (
        <CompanionTabButton
          tabKey={tabKey}
          dragTitle={title}
          className="companion-orow-main"
          onClick={onClick}
          onContextMenu={onContextMenu}
        >
          {content}
        </CompanionTabButton>
      ) : (
        <div className="companion-orow-main">{content}</div>
      )}
      {actions ? <span className="companion-orow-acts">{actions}</span> : null}
    </div>
  );
  return related ? (
    <div className="companion-related-row">
      {main}
      {related}
    </div>
  ) : (
    main
  );
}

export function WorkSubtitle({ icon, label, children }: { icon: IconName; label: string; children: ReactNode }) {
  return (
    <span className="companion-work-sub">
      <span role="img" aria-label={label} data-tip={label}>
        <Icon name={icon} cls="xs" />
      </span>
      <span>{children}</span>
    </span>
  );
}
