import type { ReactNode } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

type Mode = "workbench" | "pet";

export function WorkbenchModeSwitch({
  mode,
  petMark,
  petTip,
  onSelect,
  onPreload,
}: {
  mode: Mode | null;
  petMark: ReactNode;
  petTip?: string;
  onSelect: (mode: Mode) => void;
  onPreload?: (mode: Mode) => void;
}) {
  const t = useT();
  return (
    <fieldset className="wb-mode-switch" data-mode={mode ?? "other"} aria-label={t("shell.switchMode")}>
      {(["workbench", "pet"] as const).map((item) => {
        const label = t(item === "workbench" ? "rail.workbench" : "shell.petMode");
        return (
          <button
            key={item}
            type="button"
            data-act={item === "pet" ? "enter-pet-mode" : "return-to-workbench"}
            aria-label={label}
            aria-pressed={mode === item}
            data-tip={item === "pet" ? petTip : undefined}
            onPointerEnter={() => onPreload?.(item)}
            onFocus={() => onPreload?.(item)}
            onClick={() => {
              if (mode !== item) onSelect(item);
            }}
          >
            {item === "workbench" ? <Icon name="panels" cls="sm" /> : petMark}
            <span className="wb-mode-label">{label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}
