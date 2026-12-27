import { type CSSProperties, memo } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { EffectRange } from "./effects.ts";
import type { EffectEditor } from "./use-effect-editor.ts";

export const EffectTrack = memo(function EffectTrack({
  editor,
  lane,
  total,
  pixels,
  visible,
  blocked,
}: {
  editor: Pick<EffectEditor, "index" | "active" | "range" | "label" | "choose">;
  lane: "zoom" | "mask";
  total: number;
  pixels: number;
  visible: EffectRange;
  blocked: boolean;
}) {
  const t = useT(),
    locale = useLocale();
  const rows = lane === "zoom" ? [editor.index.zooms] : editor.index.maskRows;
  const hint =
    !blocked &&
    (lane === "zoom" ? !editor.index.zooms.length : !editor.index.masks.length && !editor.range) &&
    editor.index.clips.some(({ clip }) => !clip.locked);
  const style = ({ startMs, endMs }: EffectRange) =>
    ({
      "--from": `${(startMs * 100) / total}%`,
      "--length": `${((endMs - startMs) * 100) / total}%`,
    }) as CSSProperties;
  return (
    <div
      className={`vse-lane vse-lane-${lane}`}
      data-effect-lane={lane}
      style={{ "--rows": rows.length } as CSSProperties}
    >
      {hint ? (
        <span className="vse-lane-hint">
          {lane === "zoom" ? <Icon name="plus" cls="sm" /> : null}
          <span className="ell">{t(lane === "zoom" ? "studio.zoomHint" : "studio.maskHint")}</span>
        </span>
      ) : null}
      {rows.map((row, i) => (
        <div key={String(i)} className="vse-effect-row">
          {row.map((span) => {
            const { effect: e, startMs, endMs } = span;
            const active = editor.active?.effect.id === e.id;
            if (!active && (endMs <= visible.startMs || startMs >= visible.endMs)) return null;
            const locked = !!e.locked || editor.index.locked(e);
            const label = editor.label(span);
            const handles = active && !locked && ((endMs - startMs) * pixels) / total >= 48;
            return (
              <button
                type="button"
                key={e.id}
                data-effect={e.id}
                data-lane={lane}
                className="vse-track"
                data-kind={e.kind}
                data-disabled={e.enabled === false}
                data-empty="false"
                data-handles={handles}
                aria-pressed={active}
                title={label}
                aria-label={label}
                disabled={blocked}
                style={style(span)}
                onClick={(event) => {
                  if (!event.detail) editor.choose(span);
                }}
              >
                {((endMs - startMs) * pixels) / total >= 18 ? (
                  <span className="vse-tag" data-part={locked ? undefined : "move"}>
                    <Icon name={locked ? "lock" : lane === "zoom" ? "zoom" : "shield"} cls="xs" />
                    <span className="ell">
                      {e.kind === "zoom"
                        ? `${e.scale.toLocaleString(locale)}×`
                        : t(e.kind === "cover" ? "studio.mask" : "studio.highlight")}
                      {e.enabled === false ? ` · ${t("studio.effect.disabled")}` : ""}
                    </span>
                  </span>
                ) : null}
                {handles ? (
                  <>
                    <i data-part="left" />
                    <i data-part="right" />
                  </>
                ) : null}
              </button>
            );
          })}
        </div>
      ))}
      {lane === "mask" && editor.range ? <i className="vse-mask-range" style={style(editor.range)} /> : null}
    </div>
  );
});
