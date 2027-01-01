import { type FileEntry, type StudioAsset, type StudioProject, studioBackdrop, studioDuration } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { currentOutputs, projectPhase } from "./StudioExport.tsx";
import { useStudioMedia } from "./studio-media.tsx";
import { timecode } from "./timeline.ts";

function ProjectCard({
  project: p,
  busy,
  open,
  workspace,
}: {
  project: StudioProject;
  busy: boolean;
  open: () => void;
  workspace: string;
}) {
  const t = useT(),
    locale = useLocale();
  const ref = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState(false);
  const delivered = p.outputs?.delivery ? currentOutputs(p) : p.outputs;
  const poster = delivered?.cover ?? p.timeline.wallpaper;
  useEffect(() => {
    const node = ref.current;
    if (!node || !poster || seen) return;
    if (!globalThis.IntersectionObserver) {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [poster, seen]);
  const cover = useStudioMedia(workspace, seen ? poster : undefined, delivered?.cover ? "stream" : "thumbnail");
  return (
    <button ref={ref} type="button" className="vs-card" data-status={p.status} disabled={busy} onClick={open}>
      <span className="vs-poster" style={{ background: studioBackdrop(p.timeline) }}>
        {cover?.url ? <img src={cover.url} alt="" onError={cover.fail} /> : <Icon name="film" />}
        <time>{timecode(studioDuration(p.timeline), locale, false)}</time>
      </span>
      <b className="ell">{p.title}</b>
      <small>
        <span>{projectPhase(p, t)}</span>
        {new Date(p.updatedAt).toLocaleDateString(locale, { month: "short", day: "numeric" })}
      </small>
    </button>
  );
}
export function ProjectShelf({
  projects,
  workspace,
  busy,
  open,
}: {
  projects: StudioProject[];
  workspace: string;
  busy: boolean;
  open: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const t = useT();
  const filtered = projects.filter((p) => p.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return (
    <>
      {projects.length > 6 ? (
        <input
          className="input"
          type="search"
          aria-label={t("studio.shelf.filter")}
          placeholder={t("studio.shelf.filter")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}
      {filtered.length ? (
        <div className="vs-shelf" data-single={projects.length === 1}>
          {filtered.map((p) => (
            <ProjectCard key={p.id} project={p} workspace={workspace} busy={busy} open={() => open(p.id)} />
          ))}
        </div>
      ) : (
        <div className="vs-empty" role="status">
          {query.trim() ? (
            <Icon name="search" />
          ) : (
            <span className="vs-reel" aria-hidden="true">
              <span style={{ background: studioBackdrop({ backdrop: "lagoon" }) }}>
                <Icon name="play" />
              </span>
            </span>
          )}
          <span>{query.trim() ? t("sidebar.noMatch", { q: query.trim() }) : t("studio.empty")}</span>
        </div>
      )}
    </>
  );
}

type Kind = "screen" | "camera" | "mic" | "system" | "subtitles";
export function SourceInput({
  workspace,
  kind,
  value,
  assetName,
  shownInShelf,
  change,
}: {
  workspace: string;
  kind: Kind;
  value: string;
  assetName?: string | undefined;
  shownInShelf?: boolean;
  change: (value: string) => void;
}) {
  const [dir, setDir] = useState<string | null>(null),
    [files, setFiles] = useState<FileEntry[]>(),
    [failed, setFailed] = useState(false);
  const { host } = useShell(),
    t = useT();
  useEffect(() => {
    if (dir === null) return;
    const ac = new AbortController();
    setFiles(undefined);
    setFailed(false);
    void host.client
      .listFiles(workspace, dir, ac.signal)
      .then((rows) => {
        if (ac.signal.aborted) return;
        const match =
          kind === "subtitles"
            ? /\.(srt|vtt)$/i
            : kind === "camera" || kind === "screen"
              ? /\.(mp4|mov|m4v|webm|mkv|avi)$/i
              : /\.(wav|m4a|mp3|webm|aac|flac|ogg|mp4)$/i;
        setFiles(rows.filter((r) => r.kind === "dir" || match.test(r.name)));
      })
      .catch(() => {
        if (!ac.signal.aborted) setFailed(true);
      });
    return () => ac.abort();
  }, [dir, host, workspace, kind]);
  const label = t(`studio.${kind}`);
  const selected = !!assetName && !!shownInShelf;
  return (
    <div className="vs-source" data-selected={selected}>
      <div className="vs-inline">
        {selected ? (
          <button type="button" className="btn ghost sm vs-deselect" onClick={() => change("")}>
            <Icon name="x" cls="sm" />
            {t("studio.assets.clear", { name: label })}
          </button>
        ) : (
          <div className="vs-inline vs-source-value">
            <Icon
              name={
                kind === "screen"
                  ? "film"
                  : kind === "mic"
                    ? "mic"
                    : kind === "camera"
                      ? "camera"
                      : kind === "system"
                        ? "volume"
                        : "type"
              }
              cls="sm"
            />
            <span>{label}</span>
            {assetName ? (
              <div className="vs-source-file">
                <Icon name="check" cls="sm" />
                <span className="ell" title={assetName}>
                  {assetName}
                </span>
                <button
                  type="button"
                  className="ibtn"
                  aria-label={t("studio.assets.clear", { name: label })}
                  title={t("studio.assets.clear", { name: label })}
                  onClick={() => change("")}
                >
                  <Icon name="x" cls="sm" />
                </button>
              </div>
            ) : (
              <input
                className="input"
                aria-label={label}
                placeholder={kind === "screen" ? t("studio.shelf.video") : t("common.optional")}
                value={value}
                onChange={(e) => change(e.target.value)}
              />
            )}
          </div>
        )}
        <button
          type="button"
          className="btn ghost sm vs-browse"
          aria-expanded={dir !== null}
          aria-label={dir === null ? t("studio.shelf.browse", { name: label }) : t("common.close")}
          onClick={() => setDir(dir === null ? "" : null)}
        >
          <Icon name={dir === null ? "folder" : "x"} cls="sm" />
          {dir === null ? t("studio.shelf.select") : t("common.close")}
        </button>
      </div>
      {kind === "screen" && !assetName && value.trim() ? <small>{t("studio.relative")}</small> : null}
      {dir !== null ? (
        <div className="vs-files">
          {dir ? (
            <button type="button" onClick={() => setDir(dir.split("/").slice(0, -1).join("/"))}>
              <Icon name="left" cls="sm" />
              <span className="ell">{dir}</span>
            </button>
          ) : null}
          {failed ? (
            <small role="alert">{t("studio.shelf.error")}</small>
          ) : !files ? (
            <SurfacePending variant="inline" />
          ) : !files.length ? (
            <small>{t("studio.shelf.empty")}</small>
          ) : (
            files.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => {
                  if (f.kind === "dir") setDir(f.path);
                  else {
                    change(f.path);
                    setDir(null);
                  }
                }}
              >
                <Icon name={f.kind === "dir" ? "folder" : "file"} cls="sm" />
                <span className="ell">{f.name}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function StudioAssetCard({
  workspace,
  asset,
  selected,
  busy,
  onSelect,
  onDelete,
}: {
  workspace: string;
  asset: StudioAsset;
  selected: boolean;
  busy: boolean;
  onSelect: (asset: StudioAsset) => void;
  onDelete: (asset: StudioAsset) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || !globalThis.IntersectionObserver) {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const media = useStudioMedia(
    workspace,
    seen && (asset.kind === "image" || asset.kind === "video") ? asset.path : undefined,
  );
  const locale = useLocale();
  const size = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: asset.size >= 1e6 ? "megabyte" : "kilobyte",
    maximumFractionDigits: 1,
  }).format(asset.size / (asset.size >= 1e6 ? 1e6 : 1e3));
  return (
    <article ref={ref} className="vs-asset-card">
      <button
        type="button"
        className="vs-asset-select"
        disabled={busy}
        onClick={() => onSelect(asset)}
        aria-label={asset.name}
        aria-pressed={selected}
      >
        <span className="vs-asset-preview">
          {media?.url && asset.kind === "image" ? <img src={media.url} alt="" /> : null}
          {media?.url && asset.kind === "video" ? <video src={media.url} muted preload="metadata" playsInline /> : null}
          {!media?.url ? (
            <Icon name={asset.kind === "audio" ? "mic" : asset.kind === "other" ? "type" : "film"} />
          ) : null}
          {selected ? <Icon name="check" cls="sm" /> : null}
        </span>
        <span className="vs-asset-meta">
          <b className="ell" title={asset.name}>
            {asset.name}
          </b>
          <small>
            {asset.durationMs ? `${timecode(asset.durationMs, locale, false)} · ` : ""}
            {size}
            {asset.referencedBy ? ` · ${t("studio.assets.used", { count: asset.referencedBy })}` : ""}
          </small>
        </span>
      </button>
      <button
        type="button"
        className="ibtn vs-asset-remove"
        disabled={busy || asset.referencedBy > 0}
        aria-label={`${t("studio.assets.delete")} · ${asset.name}`}
        title={asset.referencedBy > 0 ? t("studio.assets.inUse") : t("studio.assets.delete")}
        onClick={() => onDelete(asset)}
      >
        <Icon name="trash" cls="sm" />
      </button>
    </article>
  );
}

export function StudioAssetShelf({
  workspace,
  assets,
  busy,
  target,
  selectedPath,
  state,
  onTargetChange,
  onImport,
  onSelect,
  onDelete,
}: {
  workspace: string;
  assets: StudioAsset[];
  state: "loading" | "ready" | "error";
  busy: boolean;
  target: Kind;
  selectedPath: string;
  onTargetChange: (target: Kind) => void;
  onImport: (files: FileList) => void;
  onSelect: (asset: StudioAsset) => void;
  onDelete: (asset: StudioAsset) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="vs-assets" aria-label={t("studio.assets.title")}>
      <div className="vs-row vs-assets-head">
        <strong>{t("studio.assets.title")}</strong>
        <input
          ref={input}
          hidden
          type="file"
          multiple
          accept="video/*,audio/*,image/*,.srt,.vtt,text/vtt"
          onChange={(event) => {
            if (event.target.files?.length) onImport(event.target.files);
            event.target.value = "";
          }}
        />
        <button
          type="button"
          className={assets.length ? "btn" : "btn primary"}
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          <Icon name="plus" cls="sm" />
          {t("studio.assets.import")}
        </button>
      </div>
      <small>{t("studio.assets.desc")}</small>
      {assets.length ? (
        <Seg
          className="vs-asset-targets"
          label={t("studio.assets.useAs")}
          value={target}
          options={(["screen", "camera", "mic", "system", "subtitles"] as const).map(
            (kind) => [kind, t(`studio.${kind}`)] as const,
          )}
          disabled={busy}
          onChange={onTargetChange}
        />
      ) : null}
      {assets.length ? (
        <div className="vs-asset-grid">
          {assets.map((asset) => (
            <StudioAssetCard
              key={asset.id}
              workspace={workspace}
              asset={asset}
              selected={selectedPath === asset.path}
              busy={busy}
              onSelect={onSelect}
              onDelete={onDelete}
            />
          ))}
        </div>
      ) : state !== "ready" ? (
        <p className="vs-assets-empty" role="status">
          {state === "loading" ? <SurfacePending variant="inline" /> : t("studio.shelf.error")}
        </p>
      ) : null}
    </section>
  );
}
