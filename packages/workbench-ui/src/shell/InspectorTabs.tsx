import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { DestDef, RightDef } from "./types.ts";

export function rtabOf(dest: DestDef, stored: string | undefined): string {
  if (dest.right?.only) return dest.right.only.id;
  const tabs = dest.right?.tabs ?? [];
  return tabs.find((x) => x.id === stored)?.id ?? tabs[0]?.id ?? "";
}

export function InspectorTitle({ tab }: { tab: RightDef["tabs"][number] | undefined }) {
  const t = useT();
  if (!tab) return null;
  return (
    <span className="rhead-single">
      <Icon name={tab.icon} cls="sm" />
      <span className="rhead-single-t">{t(tab.title)}</span>
    </span>
  );
}
