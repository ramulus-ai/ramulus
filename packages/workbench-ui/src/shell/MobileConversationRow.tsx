import { formatNumber } from "@ramulus/i18n/runtime";
import type { ComponentProps, ComponentPropsWithoutRef, ReactNode } from "react";
import { useLocale } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useShell } from "./context.ts";
import { usePressMenu } from "./use-press-menu.ts";

type GroupButtonProps = ComponentPropsWithoutRef<"button"> & { menu?: () => MenuItem[] };
function GroupButton({ menu, ...props }: GroupButtonProps) {
  const api = useShell();
  const press = usePressMenu((anchor, point) => {
    if (menu) api.overlays.menu(anchor, menu(), { point });
  });
  return <button type="button" {...props} {...(menu ? press : {})} />;
}

export function MobileProjectHeading({
  mark,
  name,
  detail,
  ...props
}: GroupButtonProps & { mark: ReactNode; name: string; detail?: string | undefined }) {
  return (
    <GroupButton {...props} className="mob-tree-project-head">
      {mark}
      <b className="ell">{name}</b>
      {detail && <span className="ell">{detail}</span>}
      <Icon name="chev" cls="xs mob-tree-chev" />
    </GroupButton>
  );
}

export function MobileWorkspaceHeading({
  mark,
  name,
  count,
  needs,
  children,
  ...props
}: GroupButtonProps & { mark: ReactNode; name: string; count: number; needs: boolean }) {
  const locale = useLocale();
  return (
    <GroupButton {...props} className="mob-tree-label">
      {mark}
      <span className="mob-tree-name">
        <span className="ell">{name}</span>
        {children}
      </span>
      <span className="mob-tree-count num" data-attention={needs || undefined}>
        {formatNumber(count, locale)}
      </span>
      {count > 0 && <Icon name="chev" cls="xs mob-tree-chev" />}
    </GroupButton>
  );
}

// Mobile Workbench list entry. The caller owns its transport and available actions.
export function MobileConversationRow({
  mark,
  label,
  time,
  children,
  ...button
}: ComponentProps<"button"> & { mark: ReactNode; label: ReactNode; time: ReactNode }) {
  return (
    <button type="button" className="mob-agent-main" {...button}>
      <span className="mob-agent-mark">{mark}</span>
      <span className="mob-agent-copy">
        <span className="mob-agent-top">
          <b className="mob-agent-title">{label}</b>
          <time className="num">{time}</time>
        </span>
        <span className="mob-agent-meta">{children}</span>
      </span>
    </button>
  );
}
