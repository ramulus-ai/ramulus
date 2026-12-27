import { type ReactNode, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";

export function Tool({
  label,
  icon,
  disabled,
  active,
  onClick,
  children,
  cls = "",
}: {
  label: string;
  icon?: IconName | undefined;
  disabled?: boolean | undefined;
  active?: boolean | undefined;
  onClick: () => void;
  children?: ReactNode;
  cls?: string;
}) {
  return (
    <button
      className={`ibtn ${cls}`}
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {icon ? <Icon name={icon} /> : children}
    </button>
  );
}

// Keep partial numbers (including an empty field and IME composition) local until committed.
export function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  change,
  finish,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  change: (value: number) => void;
  finish?: (returnFocus: boolean) => void;
}) {
  const t = useT();
  const [text, setText] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const commit = () => {
    if (text === undefined) return true;
    const n = Number(text);
    const bad = !text || !Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max);
    setText(undefined);
    setInvalid(bad);
    if (!bad && n !== value) change(n);
    return !bad;
  };
  return (
    <label className="vse-number">
      <span>{label}</span>
      <input
        type="number"
        className="input"
        aria-label={label}
        aria-invalid={invalid}
        inputMode="decimal"
        value={text ?? Number(value.toFixed(5))}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          setInvalid(false);
          setText(e.target.value);
        }}
        onBlur={() => {
          commit();
          finish?.(false);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
          if (e.key === "Escape" || e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") {
              setText(undefined);
              setInvalid(false);
              finish?.(true);
            } else if (commit()) finish?.(true);
          }
        }}
      />
      {invalid ? <small role="alert">{t("studio.effect.number")}</small> : null}
    </label>
  );
}

export function Slider({
  title,
  value,
  min = 0,
  max = 1,
  step = 0.01,
  change,
  unit = "number",
  precise = false,
}: {
  title: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  change: (v: number) => void;
  precise?: boolean;
  unit?: "number" | "rate" | "percent" | "ms";
}) {
  const locale = useLocale();
  const fmt =
    unit === "percent"
      ? value.toLocaleString(locale, { style: "percent", maximumFractionDigits: step < 0.01 ? 1 : 0 })
      : value.toLocaleString(locale, { maximumFractionDigits: 2 }) + (unit === "rate" ? "×" : "");
  const Row = precise ? "div" : "label";
  return (
    <Row className="vse-slider">
      {precise ? (
        <NumberField label={title} value={value} min={min} max={max} step={step} change={change} />
      ) : (
        <>
          <span>{title}</span>
          <output>{fmt}</output>
        </>
      )}
      <input
        type="range"
        style={{
          backgroundSize: `${Math.max(0, Math.min(100, ((value - min) / Math.max(0.001, max - min)) * 100))}% 100%`,
        }}
        min={min}
        max={max}
        value={value}
        aria-label={title}
        step={step}
        aria-valuetext={fmt}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
    </Row>
  );
}

export function SplitIcon() {
  return (
    <svg className="i" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="6" cy="6" r="3.1" />
      <circle cx="6" cy="18" r="3.1" />
      <path d="m8.4 8 12 11M8.4 16 20.4 5" />
    </svg>
  );
}
export function StepIcon({ previous = false }: { previous?: boolean }) {
  return (
    <svg
      className="i"
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ transform: previous ? "scaleX(-1)" : undefined }}
    >
      <path d="M18 5v14M5 5.9v12.2a.8.8 0 001.2.7l9.3-6.1a.8.8 0 000-1.4L6.2 5.2a.8.8 0 00-1.2.7Z" />
    </svg>
  );
}
