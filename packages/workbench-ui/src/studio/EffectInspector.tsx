import { type StudioEffectSpan, type StudioZoomEffect, studioEffectRange } from "@ramulus/core";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { NumberField, Slider, Tool } from "./EditorTools.tsx";
import type { Mask } from "./effects.ts";
import { timecode } from "./timeline.ts";
import type { EffectEditor } from "./use-effect-editor.ts";

function ZoomSettings({
  editor,
  zoom,
  panEnd,
  setPanEnd,
}: {
  editor: EffectEditor;
  zoom: StudioZoomEffect;
  panEnd: boolean;
  setPanEnd: (value: boolean) => void;
}) {
  const t = useT();
  const span = editor.active ? editor.active.endMs - editor.active.startMs : 0;
  const motion = editor.index.model.motion;
  const normal = Math.min(span / 2, motion === "focused" ? 320 : 540);
  const update = (patch: Partial<StudioZoomEffect>) => editor.update({ ...zoom, ...patch });
  return (
    <>
      <div className="vse-options">
        <span>{t("studio.edit.zoomStyle")}</span>
        <Seg
          label={t("studio.edit.zoomStyle")}
          value={zoom.style ?? "classic"}
          options={(["classic", "loupe", "instant"] as const).map((style) => [style, t(`studio.${style}`)] as const)}
          onChange={(style) => update({ style })}
        />
      </div>
      <Slider
        title={t("studio.scale")}
        value={zoom.scale}
        min={1}
        max={6}
        step={0.05}
        unit="rate"
        change={(scale) => update({ scale })}
      />
      <NumberField
        label={t("studio.scale")}
        value={zoom.scale}
        min={1}
        max={6}
        step={0.01}
        change={(scale) => update({ scale })}
      />
      {zoom.style !== "instant" && motion !== "instant" ? (
        <>
          {(["enterMs", "exitMs"] as const).map((k) => {
            const other = k === "enterMs" ? "exitMs" : "enterMs";
            const value = zoom[k] ?? normal;
            return (
              <Slider
                key={k}
                title={t(k === "enterMs" ? "studio.effect.enter" : "studio.effect.exit")}
                min={0}
                max={span}
                step={1}
                unit="ms"
                value={value}
                change={(v) => update({ [k]: v, [other]: Math.min(zoom[other] ?? normal, Math.max(0, span - v)) })}
              />
            );
          })}
          <small>
            {t("studio.effect.hold", {
              ms: Math.max(0, Math.round(span - (zoom.enterMs ?? normal) - (zoom.exitMs ?? normal))),
            })}
          </small>
        </>
      ) : null}
      <div className="vse-options">
        <span>{t("studio.edit.focus")}</span>
        <Seg
          label={t("studio.edit.focus")}
          value={panEnd ? "end" : "start"}
          options={[
            ["start", t("studio.edit.from")],
            ["end", t("studio.edit.to")],
          ]}
          onChange={(v) => setPanEnd(v === "end")}
        />
        <small>{t("studio.edit.aim")}</small>
      </div>
      <div className="vse-pair">
        {(["x", "y"] as const).map((k) => {
          const dest = panEnd ? (k === "x" ? "toX" : "toY") : k;
          return (
            <NumberField
              key={dest}
              label={t(`studio.${k}`)}
              value={zoom[dest] ?? zoom[k]}
              min={0}
              max={1}
              step={0.001}
              change={(v) => update({ [dest]: v })}
            />
          );
        })}
      </div>
      {zoom.toX !== undefined || zoom.toY !== undefined ? (
        <button type="button" className="btn sm" onClick={() => update({ toX: undefined, toY: undefined })}>
          {t("studio.edit.clearPan")}
        </button>
      ) : null}
    </>
  );
}

function MaskSettings({ editor, mask }: { editor: EffectEditor; mask: Mask }) {
  const t = useT();
  const { clips, byClip, model } = editor.index;
  return (
    <>
      <div className="vse-options">
        <Seg
          label={t("studio.effect.range")}
          value={mask.extent}
          options={[
            ["clip", t("studio.effect.clip")],
            ["range", t("studio.effect.range")],
          ]}
          onChange={(extent) => {
            if (extent === mask.extent) return;
            const a = clips[byClip.get(mask.parts[0]?.clipId ?? "") ?? -1];
            const b = clips[byClip.get(mask.parts.at(-1)?.clipId ?? "") ?? -1];
            if (a && b)
              editor.update({
                ...mask,
                extent,
                parts: extent === "clip" ? studioEffectRange(model, a.start, b.end) : mask.parts,
              });
          }}
        />
        <small>{t(mask.kind === "cover" ? "studio.effect.static" : "studio.effect.highlight")}</small>
      </div>
      <div className="vse-pair">
        {(["x", "y", "width", "height"] as const).map((k) => (
          <NumberField
            key={k}
            label={t(`studio.${k}`)}
            value={mask[k]}
            min={k === "x" || k === "y" ? 0 : 0.00001}
            max={1 - mask[({ x: "width", y: "height", width: "x", height: "y" } as const)[k]]}
            step={0.001}
            change={(v) => editor.update({ ...mask, [k]: v })}
          />
        ))}
      </div>
    </>
  );
}

function EffectList({ spans, editor }: { spans: StudioEffectSpan[]; editor: EffectEditor }) {
  const locale = useLocale(),
    t = useT();
  return (
    <div className="vse-effect-list">
      {spans.map((s) => {
        const e = s.effect;
        const precision = s.startMs % 10 || s.endMs % 10 ? "ms" : true;
        return (
          <button
            type="button"
            key={e.id}
            className="btn sm"
            aria-label={editor.label(s)}
            aria-pressed={editor.active?.effect.id === e.id}
            onClick={() => editor.choose(s)}
          >
            <Icon cls="sm" name={e.locked || editor.index.locked(e) ? "lock" : e.kind === "zoom" ? "zoom" : "shield"} />
            <span>
              {t(e.kind === "cover" ? "studio.mask" : e.kind === "highlight" ? "studio.highlight" : "studio.zoom")}
            </span>
            <time>
              {timecode(s.startMs, locale, precision)}–{timecode(s.endMs, locale, precision)}
            </time>
          </button>
        );
      })}
    </div>
  );
}

export function CoverReview({ editor }: { editor: EffectEditor }) {
  const t = useT();
  const covers = editor.index.masks.filter(({ effect }) => effect.kind === "cover" && effect.enabled !== false);
  return covers.length ? (
    <div className="vse-options vse-review">
      <strong>
        <Icon name="shield" cls="sm" />
        {t("studio.effect.review")}
      </strong>
      <small>{t("studio.effect.reviewSource")}</small>
      <EffectList spans={covers} editor={editor} />
    </div>
  ) : null;
}

export function EffectInspector({
  editor,
  zoom,
  panEnd,
  setPanEnd,
}: {
  editor: EffectEditor;
  zoom: boolean;
  panEnd: boolean;
  setPanEnd: (v: boolean) => void;
}) {
  const t = useT(),
    locale = useLocale();
  const { index, active, range } = editor;
  const effect = active?.effect;
  const spans = zoom ? index.zooms : index.masks;
  const locked = effect && index.locked(effect);
  return (
    <>
      {zoom ? (
        <button type="button" className="btn" onClick={() => editor.addZoom()}>
          <Icon name="plus" cls="sm" />
          {t("studio.edit.addZoom")}
        </button>
      ) : (
        <>
          <div className="vse-mask-actions">
            {(["cover", "highlight"] as const).map((kind) => (
              <button type="button" key={kind} className="btn sm" onClick={() => editor.addMask(kind)}>
                <Icon name="plus" cls="sm" />
                {t(kind === "cover" ? "studio.mask" : "studio.highlight")}
              </button>
            ))}
          </div>
          {!effect && !range ? <small>{t("studio.effect.draw")}</small> : null}
          {range ? (
            <div className="vs-row">
              <time>
                {timecode(range.startMs, locale)} – {timecode(range.endMs, locale)}
              </time>
              <Tool icon="x" label={t("studio.effect.resetRange")} onClick={() => editor.setMaskRange()} />
            </div>
          ) : effect ? (
            <button type="button" className="btn sm" onClick={() => editor.setMaskRange()}>
              {t("studio.effect.drawNew")}
            </button>
          ) : null}
        </>
      )}
      {effect && active ? (
        <>
          <div className="vse-effect-heading">
            <Tool label={t("studio.effect.previous")} icon="left" onClick={() => editor.step(-1)} />
            <strong>{editor.label(active)}</strong>
            <Tool label={t("studio.effect.next")} icon="chev" onClick={() => editor.step(1)} />
          </div>
          <div className="vs-row">
            <button type="button" className="btn sm" disabled={locked} onClick={editor.toggleLock}>
              <Icon cls="sm" name={effect.locked ? "unlock" : "lock"} />
              {t(effect.locked ? "studio.edit.unlock" : "studio.lock")}
            </button>
            <button type="button" className="btn sm" disabled={locked || effect.locked} onClick={editor.duplicate}>
              {t("studio.effect.duplicate")}
            </button>
            <Tool icon="trash" label={t("common.delete")} disabled={locked || effect.locked} onClick={editor.remove} />
          </div>
          {locked ? <small>{t("studio.effect.unlockFirst")}</small> : null}
          <fieldset key={effect.id} className="vse-section" disabled={locked || effect.locked}>
            <WizardToggleList>
              <WizardToggleRow
                title={t("studio.effect.enabled")}
                checked={effect.enabled !== false}
                onChange={(enabled) => editor.update({ ...effect, enabled })}
              />
            </WizardToggleList>
            {effect.kind !== "zoom" ? <MaskSettings editor={editor} mask={effect} /> : null}
            <div className="vse-pair">
              <NumberField label={t("studio.in")} value={active.startMs} change={(v) => editor.editTime("left", v)} />
              <NumberField label={t("studio.out")} value={active.endMs} change={(v) => editor.editTime("right", v)} />
              <NumberField
                label={t("studio.effect.move")}
                value={active.startMs}
                change={(v) => editor.editTime("move", v)}
              />
              <NumberField
                label={t("studio.effect.length")}
                value={active.endMs - active.startMs}
                change={(v) => editor.editTime("right", active.startMs + v)}
              />
            </div>
            {effect.kind === "zoom" ? (
              <ZoomSettings editor={editor} zoom={effect} panEnd={panEnd} setPanEnd={setPanEnd} />
            ) : null}
          </fieldset>
        </>
      ) : null}
      {spans.length > 0 ? <EffectList spans={spans} editor={editor} /> : null}
    </>
  );
}
