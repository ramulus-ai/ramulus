import {
  type StudioClip,
  StudioStyle,
  type StudioTimeline,
  studioApplyStyle,
  studioBackdrop,
  studioStyleFrom,
} from "@ramulus/core";
import { useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { saveMediaFile } from "../workbench/rich/media-actions.ts";

const key = "ramulus.studio.styles.v1";
function saved() {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row) => {
      const result = StudioStyle.safeParse(row);
      return result.success ? [result.data] : [];
    });
  } catch {
    return [];
  }
}
export function StudioStyles({
  timeline,
  clip,
  commit,
  onPreview,
}: {
  timeline: StudioTimeline;
  clip: StudioClip;
  commit: (next: StudioTimeline) => void;
  onPreview: (next: StudioTimeline | undefined) => void;
}) {
  const t = useT(),
    { overlays, platform } = useShell();
  const [styles, setStyles] = useState(saved);
  const [name, setName] = useState("");
  const [pending, setPending] = useState<StudioStyle>();
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const [usingWallpaper, setUsingWallpaper] = useState(false);
  const selected = styles.find((s) => s.name === name);
  function update(next: StudioStyle[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setStyles(next);
      setError("");
      return true;
    } catch {
      setError(t("studio.styles.full"));
      return false;
    }
  }
  const add = (candidate: unknown) => {
    const parsed = StudioStyle.safeParse(candidate);
    if (!parsed.success) {
      setError(t("studio.styles.invalid"));
      return;
    }
    const current = saved();
    const style = parsed.data;
    const base = style.name;
    let n = 2;
    while (current.some((s) => s.name === style.name)) style.name = `${base.slice(0, 50)} (${n++})`;
    if (update([style, ...current])) {
      setName(style.name);
      setPending(undefined);
      onPreview(undefined);
    }
  };
  const preview = (style?: StudioStyle) => {
    setError("");
    setPending(style);
    setUsingWallpaper(false);
    onPreview(style ? studioApplyStyle(timeline, style) : undefined);
  };
  return (
    <Disclosure summary={t("studio.styles.title")} bodyClassName="vs-stack">
      <label>
        {t("studio.styles.name")}
        <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="vs-row">
        <button
          type="button"
          className="btn"
          disabled={!name.trim()}
          onClick={() => {
            try {
              add(studioStyleFrom(timeline, name, clip));
            } catch {
              setError(t("studio.styles.invalid"));
            }
          }}
        >
          {t(selected ? "studio.styles.copy" : "studio.styles.save")}
        </button>
        <button type="button" className="btn" onClick={() => file.current?.click()}>
          {t("studio.styles.import")}
        </button>
        <input
          hidden
          ref={file}
          type="file"
          accept=".json,application/json"
          onChange={async (e) => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (!f) return;
            try {
              if (f.size > 65536) throw Error();
              add(JSON.parse(await f.text()));
            } catch {
              setError(t("studio.styles.invalid"));
            }
          }}
        />
      </div>
      {timeline.wallpaper ? <small>{t("studio.styles.portable")}</small> : null}
      {error ? <small role="alert">{error}</small> : null}
      {styles.map((style) => (
        <div className="vs-row" key={style.name}>
          <button
            className="btn"
            type="button"
            aria-pressed={style === pending}
            onClick={() => {
              setName(style.name);
              preview(style);
            }}
          >
            <span
              aria-hidden="true"
              className="vse-style-swatch"
              style={{ background: studioBackdrop(style.values) }}
            />
            {style.name}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              void saveMediaFile({
                filename: `${style.name}.json`,
                blob: new Blob([JSON.stringify(style, null, 2)], { type: "application/json" }),
                platform: platform ?? {},
                overlays,
                t,
              })
            }
          >
            {t("studio.styles.export")}
          </button>
          <button
            type="button"
            className="btn"
            aria-label={t("studio.styles.remove", { name: style.name })}
            onClick={async () => {
              if (
                (await overlays.confirm({
                  title: t("studio.styles.remove", { name: style.name }),
                  body: t("studio.styles.removeHint"),
                  ok: t("common.delete"),
                  danger: true,
                })) &&
                update(saved().filter((s) => s.name !== style.name))
              )
                preview();
            }}
          >
            {t("common.delete")}
          </button>
        </div>
      ))}
      {pending ? (
        <div className="vse-section">
          <strong>{t("studio.styles.preview", { name: pending.name })}</strong>
          {pending.needsWallpaper ? <small>{t("studio.styles.portable")}</small> : null}
          {pending.needsWallpaper && timeline.wallpaper ? (
            <button
              type="button"
              className="btn"
              aria-pressed={usingWallpaper}
              onClick={() => {
                setUsingWallpaper(!usingWallpaper);
                onPreview(studioApplyStyle(timeline, pending, usingWallpaper ? undefined : timeline.wallpaper));
              }}
            >
              {t("studio.styles.reuse")}
            </button>
          ) : null}
          <div className="vs-row">
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                commit(studioApplyStyle(timeline, pending, usingWallpaper ? timeline.wallpaper : undefined));
                preview();
              }}
            >
              {t("studio.styles.apply")}
            </button>
            <button type="button" className="btn" onClick={() => preview()}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : null}
    </Disclosure>
  );
}
