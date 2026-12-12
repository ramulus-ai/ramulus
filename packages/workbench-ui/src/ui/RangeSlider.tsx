import type { CSSProperties } from "react";

export function RangeSlider({
  label,
  value,
  onChange,
  min,
  max,
  step,
  defaultValue,
  unit = "",
  formatValue,
  disabled,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step: number;
  defaultValue?: number;
  unit?: string;
  formatValue?: (value: number) => string;
  disabled?: boolean;
}) {
  const ratio = (n: number) => (n - min) / (max - min);
  const fmt = (n: number) => (formatValue ? formatValue(n) : `${n}${unit}`);
  const text = fmt(value);
  const sampleMaxLen = Math.max(
    text.length,
    fmt(min).length,
    fmt(max).length,
    fmt(Math.min(max, Number((min + step).toFixed(6)))).length,
    defaultValue !== undefined ? fmt(defaultValue).length : 0,
  );
  const valWidthCh = `${Math.max(4, sampleMaxLen + 0.5)}ch`;
  return (
    <span
      className="sl"
      data-disabled={disabled ? "true" : undefined}
      style={{ "--r": ratio(value), "--sl-val-w": valWidthCh } as CSSProperties}
    >
      <span className="sl-ctl">
        <input
          type="range"
          className="slider"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={text}
          onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        />
        {defaultValue !== undefined ? (
          <i className="sl-def" style={{ "--d": ratio(defaultValue) } as CSSProperties} aria-hidden="true" />
        ) : null}
      </span>
      <output className="sl-value" aria-hidden="true">
        {text}
      </output>
    </span>
  );
}
