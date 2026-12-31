import type { ComponentPropsWithoutRef } from "react";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { TAB_DRAG_TYPE } from "../shell/TreeRow.tsx";
import { parseTabKeyMention, useTouchDragLongPress } from "../shell/touch-drag.ts";

/** Keep navigation and drag on the same target. Adjacent actions stay ordinary buttons. */
export function CompanionTabButton({
  tabKey,
  dragTitle,
  ...button
}: ComponentPropsWithoutRef<"button"> & { tabKey: string | undefined; dragTitle: string }) {
  const api = useShell();
  const { pressing, dragArmed, ...handlers } = useTouchDragLongPress({
    enabled: !!tabKey,
    dragToward: "left",
    getDragPayload: () =>
      tabKey
        ? {
            tabKey,
            title: dragTitle,
            fromPaneId: null,
            origin: "right-sheet",
            mention: parseTabKeyMention(tabKey, api.host.getState()),
          }
        : null,
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });
  return (
    <button
      type="button"
      {...button}
      {...(tabKey ? handlers : {})}
      data-touch-drag={tabKey ? "" : undefined}
      data-pressing={pressing || undefined}
      data-drag-armed={dragArmed || undefined}
      draggable={tabKey ? true : undefined}
      onDragStart={
        tabKey
          ? (event) => {
              event.dataTransfer.setData(TAB_DRAG_TYPE, tabKey);
              event.dataTransfer.effectAllowed = "copy";
            }
          : undefined
      }
    />
  );
}
