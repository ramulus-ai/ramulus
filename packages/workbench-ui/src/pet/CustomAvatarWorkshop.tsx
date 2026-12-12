// Custom Pet Avatar Workshop embedded in Look Studio:
// - L2: Single / Animated portrait framing studio (cutout / medallion / squircle, scale/offset, auto-glow, FX & accessory toggles)
// - L3: Multi-state expression sticker pack board (8 pose slots with graceful idle fallback)
// - L3+: Visual Sprite Sheet Grid Slicer (2x2 / 3x2 / 4x2 / 8x11 legacy / custom cols×rows + per-pose row & FPS mapping)
// - L4: `.rmpet` pack import/export, `ramulus-pet:v1:...` share codes, and Agent Co-Creation brief launcher
import type {
  PetAppearance,
  PetAvatarCrop,
  PetAvatarFrameMode,
  PetAvatarMotionStyle,
  PetCustomAvatar,
  PetPoseState,
  PetSpriteRowSpec,
  PetSpriteSheetSpec,
} from "@ramulus/core";
import {
  type AgentAvatarCraftStyle,
  buildAgentAvatarPrompt,
  decodePetShareCode,
  encodePetShareCode,
  LEGACY_8X11_SPRITESHEET_SPEC,
  type PetLocale,
} from "@ramulus/pet";
import {
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { generateStaticAvatarThumb, prepareAvatarSlotBlob } from "./pet-image-tools.ts";

export interface CustomAvatarLivePreview {
  customAvatar: PetCustomAvatar;
  previewUrls: Record<string, string>;
}

export interface CustomAvatarWorkshopProps {
  petId: string;
  petName: string;
  locale: PetLocale;
  appearance: PetAppearance;
  previewPose: PetPoseState;
  onSelectPose: (pose: PetPoseState) => void;
  onPreviewChange: (preview: CustomAvatarLivePreview | null) => void;
  onApplyCustomAvatar: (customAvatar: PetCustomAvatar) => Promise<void>;
  onApplyParametricPatch: (patch: Partial<PetAppearance>) => Promise<void>;
  onClearCustom: () => Promise<void>;
  onCraftWithPet: (prompt: string) => void;
}

type WorkshopTab = "portrait" | "stickers" | "spritesheet" | "pack";

interface StagedSlotFile {
  blob: Blob;
  url: string;
  name: string;
  mime: string;
  animated: boolean;
  width: number;
  height: number;
  dominantGlow: string | null;
  image: HTMLImageElement;
}

const STICKER_SLOTS: readonly {
  pose: PetPoseState;
  labelKey: `pet.studio.pose.${PetPoseState}`;
  required?: boolean;
}[] = [
  { pose: "idle", labelKey: "pet.studio.pose.idle", required: true },
  { pose: "wave", labelKey: "pet.studio.pose.wave" },
  { pose: "thinking", labelKey: "pet.studio.pose.thinking" },
  { pose: "running", labelKey: "pet.studio.pose.running" },
  { pose: "waiting", labelKey: "pet.studio.pose.waiting" },
  { pose: "celebrate", labelKey: "pet.studio.pose.celebrate" },
  { pose: "failed", labelKey: "pet.studio.pose.failed" },
  { pose: "sleeping", labelKey: "pet.studio.pose.sleeping" },
];

const SHEET_STATE_KEYS: readonly { pose: PetPoseState; labelKey: `pet.studio.pose.${PetPoseState}` }[] = [
  { pose: "idle", labelKey: "pet.studio.pose.idle" },
  { pose: "wave", labelKey: "pet.studio.pose.wave" },
  { pose: "running", labelKey: "pet.studio.pose.running" },
  { pose: "waiting", labelKey: "pet.studio.pose.waiting" },
  { pose: "failed", labelKey: "pet.studio.pose.failed" },
  { pose: "sleeping", labelKey: "pet.studio.pose.sleeping" },
];

const FRAME_MODES: readonly { id: PetAvatarFrameMode; labelKey: string; descKey: string }[] = [
  { id: "cutout", labelKey: "pet.custom.frame.cutout", descKey: "pet.custom.frame.cutoutDesc" },
  { id: "medallion", labelKey: "pet.custom.frame.medallion", descKey: "pet.custom.frame.medallionDesc" },
  { id: "squircle", labelKey: "pet.custom.frame.squircle", descKey: "pet.custom.frame.squircleDesc" },
];

const CRAFT_STYLES: readonly {
  id: AgentAvatarCraftStyle;
  icon: "sparkles" | "camera" | "film";
  labelKey: string;
  descKey: string;
}[] = [
  {
    id: "layered_svg",
    icon: "sparkles",
    labelKey: "pet.custom.agent.layered",
    descKey: "pet.custom.agent.layeredDesc",
  },
  {
    id: "stickers",
    icon: "camera",
    labelKey: "pet.custom.agent.stickers",
    descKey: "pet.custom.agent.stickersDesc",
  },
  {
    id: "spritesheet",
    icon: "film",
    labelKey: "pet.custom.agent.sheet",
    descKey: "pet.custom.agent.sheetDesc",
  },
];

function buildDefaultSheetSpec(cols: number, rows: number): PetSpriteSheetSpec {
  if (cols === 8 && rows === 11) return LEGACY_8X11_SPRITESHEET_SPEC;
  const clampRow = (r: number) => Math.min(Math.max(0, r), Math.max(0, rows - 1));
  return {
    cols,
    rows,
    states: {
      idle: { row: clampRow(0), frames: Math.min(cols, rows === 1 ? 1 : cols), stillFrame: 0, fps: 4, loop: true },
      wave: { row: clampRow(1), frames: cols, stillFrame: 0, fps: 7, loop: false },
      running: { row: clampRow(2), frames: cols, stillFrame: 0, fps: 8, loop: true },
      waiting: { row: clampRow(3), frames: cols, stillFrame: 0, fps: 5, loop: true },
      failed: { row: clampRow(4), frames: cols, stillFrame: 0, fps: 6, loop: false },
      sleeping: { row: clampRow(5), frames: Math.min(cols, 2), stillFrame: 0, fps: 2, loop: true },
    },
  };
}

export function CustomAvatarWorkshop({
  petId,
  petName,
  locale,
  appearance,
  previewPose,
  onSelectPose,
  onPreviewChange,
  onApplyCustomAvatar,
  onApplyParametricPatch,
  onClearCustom,
  onCraftWithPet,
}: CustomAvatarWorkshopProps) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();

  const activeCustom = appearance.customAvatar ?? null;
  const initialTab: WorkshopTab =
    activeCustom?.kind === "stickers"
      ? "stickers"
      : activeCustom?.kind === "spritesheet"
        ? "spritesheet"
        : activeCustom?.kind === "layered_svg"
          ? "pack"
          : "portrait";

  const [tab, setTab] = useState<WorkshopTab>(initialTab);
  const [frameMode, setFrameMode] = useState<PetAvatarFrameMode>(activeCustom?.frameMode ?? "cutout");
  const [crop, setCrop] = useState<PetAvatarCrop>(activeCustom?.crop ?? { scale: 1, offsetX: 0, offsetY: 0 });
  const [dominantGlow, setDominantGlow] = useState<string | null>(activeCustom?.dominantGlow ?? null);
  const [showEffects, setShowEffects] = useState<boolean>(activeCustom?.showEffects ?? true);
  const [allowAccessories, setAllowAccessories] = useState<boolean>(activeCustom?.allowAccessories ?? false);
  const [saving, setSaving] = useState(false);
  const [draggingOver, setDraggingOver] = useState<string | null>(null);

  // Staged local files (with Object URLs cleaned up cleanly on unmount/replace)
  const [portraitFile, setPortraitFile] = useState<StagedSlotFile | null>(null);
  const [stickerFiles, setStickerFiles] = useState<Partial<Record<PetPoseState, StagedSlotFile>>>({});
  const [sheetFile, setSheetFile] = useState<StagedSlotFile | null>(null);
  const [sheetSpec, setSheetSpec] = useState<PetSpriteSheetSpec>(
    activeCustom?.spriteSheet ?? buildDefaultSheetSpec(4, 2),
  );

  // Share code & Agent co-creation state
  const [shareCodeInput, setShareCodeInput] = useState("");
  const [craftStyle, setCraftStyle] = useState<AgentAvatarCraftStyle>("layered_svg");
  const [craftConcept, setCraftConcept] = useState("");

  const portraitInputRef = useRef<HTMLInputElement>(null);
  const sheetInputRef = useRef<HTMLInputElement>(null);
  const packInputRef = useRef<HTMLInputElement>(null);
  const stickerInputRefs = useRef<Partial<Record<PetPoseState, HTMLInputElement | null>>>({});
  const trackedUrlsRef = useRef<Set<string>>(new Set());

  const revokeUrl = useCallback((url: string | null | undefined) => {
    if (!url) return;
    trackedUrlsRef.current.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    return () => {
      for (const url of trackedUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      trackedUrlsRef.current.clear();
      onPreviewChange(null);
    };
  }, [onPreviewChange]);

  const effectiveMotionStyle: PetAvatarMotionStyle = appearance.motionStyle ?? activeCustom?.motionStyle ?? "poised";

  // Emit live zero-latency preview to Look Studio's Hero stage whenever staged assets or framing change
  useEffect(() => {
    if (tab === "portrait" && portraitFile) {
      onPreviewChange({
        customAvatar: {
          assetId: "preview_portrait",
          rev: "preview",
          kind: "still",
          slots: ["idle"],
          hasThumb: false,
          dominantGlow: dominantGlow ?? portraitFile.dominantGlow,
          frameMode,
          crop,
          motionStyle: effectiveMotionStyle,
          showEffects,
          allowAccessories,
        },
        previewUrls: { idle: portraitFile.url },
      });
      return;
    }

    if (tab === "stickers") {
      const entries = Object.entries(stickerFiles).filter((e): e is [PetPoseState, StagedSlotFile] => Boolean(e[1]));
      if (entries.length > 0) {
        const previewUrls: Record<string, string> = {};
        const slots: string[] = [];
        for (const [pose, staged] of entries) {
          slots.push(pose);
          previewUrls[pose] = staged.url;
        }
        onPreviewChange({
          customAvatar: {
            assetId: "preview_stickers",
            rev: "preview",
            kind: "stickers",
            slots,
            hasThumb: false,
            dominantGlow: dominantGlow ?? stickerFiles.idle?.dominantGlow ?? entries[0]?.[1].dominantGlow ?? null,
            frameMode,
            crop,
            motionStyle: effectiveMotionStyle,
            showEffects,
            allowAccessories,
          },
          previewUrls,
        });
        return;
      }
    }

    if (tab === "spritesheet" && sheetFile) {
      onPreviewChange({
        customAvatar: {
          assetId: "preview_sheet",
          rev: "preview",
          kind: "spritesheet",
          slots: ["sheet"],
          hasThumb: false,
          dominantGlow: dominantGlow ?? sheetFile.dominantGlow,
          frameMode,
          crop,
          motionStyle: effectiveMotionStyle,
          showEffects,
          allowAccessories,
          spriteSheet: sheetSpec,
        },
        previewUrls: { sheet: sheetFile.url },
      });
      return;
    }

    // If user already has a saved Host customAvatar and adjusts framing/glow/toggles without re-uploading,
    // preview the live metadata updates immediately!
    if (activeCustom) {
      const changed =
        activeCustom.frameMode !== frameMode ||
        activeCustom.crop.scale !== crop.scale ||
        activeCustom.crop.offsetX !== crop.offsetX ||
        activeCustom.crop.offsetY !== crop.offsetY ||
        activeCustom.dominantGlow !== dominantGlow ||
        activeCustom.showEffects !== showEffects ||
        activeCustom.allowAccessories !== allowAccessories ||
        (activeCustom.kind === "spritesheet" && JSON.stringify(activeCustom.spriteSheet) !== JSON.stringify(sheetSpec));
      if (changed) {
        onPreviewChange({
          customAvatar: {
            ...activeCustom,
            frameMode,
            crop,
            dominantGlow,
            motionStyle: effectiveMotionStyle,
            showEffects,
            allowAccessories,
            ...(activeCustom.kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
          },
          previewUrls: {},
        });
        return;
      }
    }

    onPreviewChange(null);
  }, [
    activeCustom,
    allowAccessories,
    crop,
    dominantGlow,
    effectiveMotionStyle,
    frameMode,
    onPreviewChange,
    portraitFile,
    sheetFile,
    sheetSpec,
    showEffects,
    stickerFiles,
    tab,
  ]);

  const stageImageFile = useCallback(
    async (file: File, opts?: { preserveSpriteSheet?: boolean }): Promise<StagedSlotFile | null> => {
      try {
        const { blob, probed } = await prepareAvatarSlotBlob(file, opts);
        const url = URL.createObjectURL(blob);
        trackedUrlsRef.current.add(url);
        return {
          blob,
          url,
          name: file.name,
          mime: blob.type || file.type || "image/png",
          animated: probed.animated,
          width: probed.width,
          height: probed.height,
          dominantGlow: probed.dominantGlow,
          image: probed.image,
        };
      } catch {
        api.overlays.toast(t("pet.studio.uploadTooBig"), { kind: "err" });
        return null;
      }
    },
    [api.overlays, t],
  );

  const handleImportPackFile = useCallback(
    async (file: File) => {
      if (!petId || !hostStore.client.pet?.uploadAvatar) return;
      setSaving(true);
      try {
        const imported = await hostStore.client.pet.uploadAvatar(petId, { pack: file, name: file.name });
        if (imported.kind === "parametric") {
          await onApplyParametricPatch({
            ...imported.parametric,
            customAvatar: null,
            customImage: null,
            customImageKind: null,
          });
          api.overlays.toast(t("pet.custom.packAppliedParam"), { kind: "ok" });
        } else {
          await onApplyCustomAvatar(imported.customAvatar);
          setFrameMode(imported.customAvatar.frameMode);
          setCrop(imported.customAvatar.crop);
          setDominantGlow(imported.customAvatar.dominantGlow);
          setShowEffects(imported.customAvatar.showEffects);
          setAllowAccessories(imported.customAvatar.allowAccessories);
          api.overlays.toast(t("pet.custom.packApplied"), { kind: "ok" });
        }
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : t("pet.custom.packFailed"), { kind: "err" });
      } finally {
        setSaving(false);
      }
    },
    [api.overlays, hostStore.client.pet, onApplyCustomAvatar, onApplyParametricPatch, petId, t],
  );

  const handlePortraitSelect = useCallback(
    async (file: File) => {
      if (file.name.toLowerCase().endsWith(".rmpet") || file.name.toLowerCase().endsWith(".zip")) {
        await handleImportPackFile(file);
        return;
      }
      const staged = await stageImageFile(file);
      if (!staged) return;
      // Auto-detect legacy 8x11 sprite atlas and route smoothly to Sprite Sheet slicer!
      if (staged.width >= 768 && Math.abs(staged.width / staged.height - 1536 / 2288) < 0.02) {
        revokeUrl(sheetFile?.url);
        setSheetFile(staged);
        setSheetSpec(LEGACY_8X11_SPRITESHEET_SPEC);
        if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
        setTab("spritesheet");
        api.overlays.toast(t("pet.custom.detectedLegacyAtlas"), { kind: "ok" });
        return;
      }
      revokeUrl(portraitFile?.url);
      setPortraitFile(staged);
      if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
    },
    [api.overlays, handleImportPackFile, portraitFile?.url, revokeUrl, sheetFile?.url, stageImageFile, t],
  );

  const handleStickerSlotSelect = useCallback(
    async (pose: PetPoseState, file: File) => {
      const staged = await stageImageFile(file);
      if (!staged) return;
      setStickerFiles((prev) => {
        revokeUrl(prev[pose]?.url);
        return { ...prev, [pose]: staged };
      });
      if (pose === "idle" && staged.dominantGlow && !dominantGlow) {
        setDominantGlow(staged.dominantGlow);
      }
      onSelectPose(pose);
    },
    [dominantGlow, onSelectPose, revokeUrl, stageImageFile],
  );

  const handleSheetSelect = useCallback(
    async (file: File) => {
      const staged = await stageImageFile(file, { preserveSpriteSheet: true });
      if (!staged) return;
      revokeUrl(sheetFile?.url);
      setSheetFile(staged);
      if (staged.width >= 768 && Math.abs(staged.width / staged.height - 1536 / 2288) < 0.02) {
        setSheetSpec(LEGACY_8X11_SPRITESHEET_SPEC);
      }
      if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
    },
    [revokeUrl, sheetFile?.url, stageImageFile],
  );

  const handleSaveCustom = useCallback(async () => {
    if (!petId || !hostStore.client.pet?.uploadAvatar || saving) return;

    // Fast path: updating framing/glow/toggles/spritesheet metadata on an already-uploaded customAvatar
    const hasStagedPortrait = tab === "portrait" && Boolean(portraitFile);
    const hasStagedStickers = tab === "stickers" && Object.values(stickerFiles).some(Boolean);
    const hasStagedSheet = tab === "spritesheet" && Boolean(sheetFile);

    if (!hasStagedPortrait && !hasStagedStickers && !hasStagedSheet) {
      if (!activeCustom) return;
      setSaving(true);
      try {
        await onApplyCustomAvatar({
          ...activeCustom,
          frameMode,
          crop,
          dominantGlow,
          motionStyle: effectiveMotionStyle,
          showEffects,
          allowAccessories,
          ...(activeCustom.kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
        });
        api.overlays.toast(t("pet.custom.saved"), { kind: "ok" });
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      const files: Record<string, { data: Blob; mime: string; name: string }> = {};
      let kind: PetCustomAvatar["kind"] = "still";
      let thumbSource: HTMLImageElement | null = null;
      let fallbackGlow: string | null = dominantGlow;

      if (tab === "portrait" && portraitFile) {
        kind = "still";
        files.idle = { data: portraitFile.blob, mime: portraitFile.mime, name: portraitFile.name };
        thumbSource = portraitFile.image;
        fallbackGlow = fallbackGlow ?? portraitFile.dominantGlow;
      } else if (tab === "stickers") {
        kind = "stickers";
        for (const [pose, staged] of Object.entries(stickerFiles)) {
          if (!staged) continue;
          files[pose] = { data: staged.blob, mime: staged.mime, name: staged.name };
          if (pose === "idle" || !thumbSource) {
            thumbSource = staged.image;
            fallbackGlow = fallbackGlow ?? staged.dominantGlow;
          }
        }
        if (!files.idle) {
          const first = Object.values(files)[0];
          if (first) files.idle = first;
        }
      } else if (tab === "spritesheet" && sheetFile) {
        kind = "spritesheet";
        files.sheet = { data: sheetFile.blob, mime: sheetFile.mime, name: sheetFile.name };
        fallbackGlow = fallbackGlow ?? sheetFile.dominantGlow;
      }

      if (thumbSource) {
        const thumbBlob = await generateStaticAvatarThumb(thumbSource, { frameMode, crop });
        if (thumbBlob) {
          files.thumb = { data: thumbBlob, mime: thumbBlob.type || "image/webp", name: "thumb.webp" };
        }
      }

      const uploaded = await hostStore.client.pet.uploadAvatar(petId, {
        kind,
        frameMode,
        crop,
        motionStyle: effectiveMotionStyle,
        dominantGlow: fallbackGlow,
        showEffects,
        allowAccessories,
        ...(kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
        files,
      });

      if (uploaded.kind === "custom") {
        await onApplyCustomAvatar(uploaded.customAvatar);
        // Clear local staging now that Host holds the immutable asset
        if (tab === "portrait" && portraitFile) {
          revokeUrl(portraitFile.url);
          setPortraitFile(null);
        } else if (tab === "stickers") {
          for (const staged of Object.values(stickerFiles)) revokeUrl(staged?.url);
          setStickerFiles({});
        } else if (tab === "spritesheet" && sheetFile) {
          revokeUrl(sheetFile.url);
          setSheetFile(null);
        }
        api.overlays.toast(t("pet.custom.saved"), { kind: "ok" });
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : t("pet.studio.uploadTooBig"), { kind: "err" });
    } finally {
      setSaving(false);
    }
  }, [
    activeCustom,
    allowAccessories,
    api.overlays,
    crop,
    dominantGlow,
    effectiveMotionStyle,
    frameMode,
    hostStore.client.pet,
    onApplyCustomAvatar,
    petId,
    portraitFile,
    revokeUrl,
    saving,
    sheetFile,
    sheetSpec,
    showEffects,
    stickerFiles,
    t,
    tab,
  ]);

  const handleExportPack = useCallback(async () => {
    if (!petId || !hostStore.client.pet?.exportAvatar) return;
    try {
      const { blob, filename } = await hostStore.client.pet.exportAvatar(petId);
      const ok = await saveClientFile({ blob, filename, mimeType: "application/zip" }, api.platform);
      if (ok) api.overlays.toast(t("pet.custom.exported", { file: filename }), { kind: "ok" });
    } catch {
      api.overlays.toast(t("pet.custom.exportFailed"), { kind: "err" });
    }
  }, [api.overlays, api.platform, hostStore.client.pet, petId, t]);

  const handleCopyShareCode = useCallback(async () => {
    const code = encodePetShareCode(appearance);
    const ok = await copyClientText(code, api.platform);
    api.overlays.toast(ok ? t("pet.custom.shareCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
  }, [api.overlays, api.platform, appearance, t]);

  const handleApplyShareCode = useCallback(async () => {
    const res = decodePetShareCode(shareCodeInput);
    if (!res.ok) {
      api.overlays.toast(t("pet.custom.shareInvalid"), { kind: "err" });
      return;
    }
    await onApplyParametricPatch(res.patch);
    setShareCodeInput("");
    api.overlays.toast(t("pet.custom.shareApplied"), { kind: "ok" });
  }, [api.overlays, onApplyParametricPatch, shareCodeInput, t]);

  const agentPrompt = useMemo(
    () =>
      buildAgentAvatarPrompt({
        locale,
        petName,
        style: craftStyle,
        concept: craftConcept,
        appearance,
      }),
    [appearance, craftConcept, craftStyle, locale, petName],
  );

  const canSaveCurrentTab =
    (tab === "portrait" && Boolean(portraitFile || activeCustom)) ||
    (tab === "stickers" && (Object.values(stickerFiles).some(Boolean) || Boolean(activeCustom))) ||
    (tab === "spritesheet" && Boolean(sheetFile || activeCustom?.kind === "spritesheet"));

  const updateSheetState = (pose: PetPoseState, patch: Partial<PetSpriteRowSpec>) => {
    setSheetSpec((prev) => {
      const existing = prev.states[pose] ?? { row: 0, frames: 1, stillFrame: 0, fps: 6, loop: true };
      return {
        ...prev,
        states: {
          ...prev.states,
          [pose]: { ...existing, ...patch },
        },
      };
    });
    onSelectPose(pose);
  };

  const renderFramingControls = () => (
    <div className="pet-custom-controls">
      <div className="pet-custom-subhead">
        <b>{t("pet.custom.frameTitle")}</b>
      </div>
      <fieldset className="pet-frame-grid" aria-label={t("pet.custom.frameTitle")}>
        {FRAME_MODES.map((fm) => (
          <button
            key={fm.id}
            type="button"
            className="pet-frame-card"
            aria-pressed={frameMode === fm.id}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setFrameMode(fm.id);
            }}
          >
            <span className="pet-frame-glyph" data-frame={fm.id} aria-hidden="true" />
            <span className="pet-frame-copy">
              <b>{t(fm.labelKey as Parameters<typeof t>[0])}</b>
              <span>{t(fm.descKey as Parameters<typeof t>[0])}</span>
            </span>
          </button>
        ))}
      </fieldset>

      <div className="pet-crop-grid">
        <label className="pet-slider-field">
          <span>
            {t("pet.custom.scale")} <b className="num">{Math.round(crop.scale * 100)}%</b>
          </span>
          <input
            type="range"
            min={55}
            max={185}
            step={5}
            value={Math.round(crop.scale * 100)}
            onChange={(e) => setCrop((c) => ({ ...c, scale: Number(e.target.value) / 100 }))}
          />
        </label>
        <label className="pet-slider-field">
          <span>
            {t("pet.custom.offsetX")} <b className="num">{crop.offsetX}%</b>
          </span>
          <input
            type="range"
            min={-35}
            max={35}
            step={1}
            value={crop.offsetX}
            onChange={(e) => setCrop((c) => ({ ...c, offsetX: Number(e.target.value) }))}
          />
        </label>
        <label className="pet-slider-field">
          <span>
            {t("pet.custom.offsetY")} <b className="num">{crop.offsetY}%</b>
          </span>
          <input
            type="range"
            min={-35}
            max={35}
            step={1}
            value={crop.offsetY}
            onChange={(e) => setCrop((c) => ({ ...c, offsetY: Number(e.target.value) }))}
          />
        </label>
      </div>

      <div className="pet-custom-toggle-bar">
        <label className="pet-colorway-btn is-picker">
          <span
            className="pet-swatch-circle is-rainbow"
            style={dominantGlow ? { background: dominantGlow } : undefined}
          >
            <Icon name="palette" cls="xs" />
          </span>
          <span>{t("pet.custom.glowColor")}</span>
          <input type="color" value={dominantGlow ?? "#8ba79c"} onChange={(e) => setDominantGlow(e.target.value)} />
        </label>

        <button
          type="button"
          className="pet-pose-pill"
          aria-pressed={showEffects}
          onClick={() => setShowEffects((v) => !v)}
        >
          <Icon name="spark" cls="xs" />
          <span>{t("pet.custom.showEffects")}</span>
        </button>

        <button
          type="button"
          className="pet-pose-pill"
          aria-pressed={allowAccessories}
          onClick={() => setAllowAccessories((v) => !v)}
        >
          <Icon name="plus" cls="xs" />
          <span>{t("pet.custom.allowAccessories")}</span>
        </button>

        {crop.scale !== 1 || crop.offsetX !== 0 || crop.offsetY !== 0 ? (
          <button type="button" className="btn xs ghost" onClick={() => setCrop({ scale: 1, offsetX: 0, offsetY: 0 })}>
            <Icon name="reset" cls="xs" />
            <span>{t("pet.custom.resetCrop")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );

  const onDropFile = (zone: string, onFile: (file: File) => void) => ({
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setDraggingOver(zone);
    },
    onDragLeave: () => setDraggingOver((cur) => (cur === zone ? null : cur)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDraggingOver(null);
      const file = e.dataTransfer?.files?.[0];
      if (file) onFile(file);
    },
  });

  return (
    <div className="pet-custom-workshop">
      <div className="pet-custom-bar">
        <fieldset className="seg" aria-label={t("pet.studio.cat.custom")}>
          {(
            [
              ["portrait", t("pet.custom.tab.portrait")],
              ["stickers", t("pet.custom.tab.stickers")],
              ["spritesheet", t("pet.custom.tab.spritesheet")],
              ["pack", t("pet.custom.tab.pack")],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </fieldset>

        {activeCustom || appearance.customImage ? (
          <button type="button" className="btn xs ghost" disabled={saving} onClick={() => void onClearCustom()}>
            <Icon name="reset" cls="xs" />
            <span>{t("pet.studio.clearUpload")}</span>
          </button>
        ) : null}
      </div>

      {tab === "portrait" ? (
        <div className="pet-custom-panel">
          <div
            className={`pet-dropzone${draggingOver === "portrait" ? " is-drag" : ""}`}
            {...onDropFile("portrait", (file) => void handlePortraitSelect(file))}
          >
            <input
              ref={portraitInputRef}
              type="file"
              accept="image/png,image/webp,image/gif,image/jpeg,image/svg+xml,.rmpet,.zip"
              hidden
              onChange={(e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handlePortraitSelect(file);
              }}
            />
            <div className="pet-dropzone-ic" aria-hidden="true">
              <Icon name="camera" />
            </div>
            <div className="pet-dropzone-copy">
              <b>{portraitFile ? portraitFile.name : t("pet.custom.portraitTitle")}</b>
              <span>
                {portraitFile
                  ? `${portraitFile.width}×${portraitFile.height}${portraitFile.animated ? ` · ${t("pet.custom.animatedBadge")}` : ""}`
                  : t("pet.custom.portraitDesc")}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => portraitInputRef.current?.click()}>
              <Icon name="plus" cls="xs" />
              <span>{t("pet.studio.uploadBtn")}</span>
            </button>
          </div>

          {renderFramingControls()}

          <div className="pet-custom-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving || !canSaveCurrentTab}
              onClick={() => void handleSaveCustom()}
            >
              {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("pet.custom.saveApply")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {tab === "stickers" ? (
        <div className="pet-custom-panel">
          <p className="pet-custom-hint">{t("pet.custom.stickersDesc")}</p>
          <div className="pet-sticker-grid">
            {STICKER_SLOTS.map((slot) => {
              const staged = stickerFiles[slot.pose];
              const hasSaved = activeCustom?.kind === "stickers" && activeCustom.slots.includes(slot.pose);
              const active = previewPose === slot.pose;
              return (
                <div
                  key={slot.pose}
                  className={`pet-sticker-slot${active ? " is-active" : ""}${draggingOver === `st-${slot.pose}` ? " is-drag" : ""}`}
                  {...onDropFile(`st-${slot.pose}`, (file) => void handleStickerSlotSelect(slot.pose, file))}
                >
                  <input
                    ref={(el) => {
                      stickerInputRefs.current[slot.pose] = el;
                    }}
                    type="file"
                    accept="image/png,image/webp,image/gif,image/jpeg,image/svg+xml"
                    hidden
                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) void handleStickerSlotSelect(slot.pose, file);
                    }}
                  />
                  <button
                    type="button"
                    className="pet-sticker-thumb"
                    onClick={() => {
                      onSelectPose(slot.pose);
                      stickerInputRefs.current[slot.pose]?.click();
                    }}
                  >
                    {staged ? (
                      <img src={staged.url} alt="" draggable={false} />
                    ) : (
                      <span className="pet-sticker-empty">
                        <Icon name={hasSaved ? "check" : "plus"} cls="xs" />
                      </span>
                    )}
                  </button>
                  <div className="pet-sticker-meta">
                    <b>
                      {t(slot.labelKey)}
                      {slot.required ? " *" : ""}
                    </b>
                    <span>
                      {staged
                        ? staged.animated
                          ? t("pet.custom.animatedBadge")
                          : `${staged.width}×${staged.height}`
                        : hasSaved
                          ? t("pet.custom.savedSlot")
                          : slot.required
                            ? t("pet.custom.requiredBase")
                            : t("pet.custom.fallbackIdle")}
                    </span>
                  </div>
                  {staged ? (
                    <button
                      type="button"
                      className="pet-sticker-clear"
                      aria-label={t("pet.custom.clearSlot")}
                      onClick={() => {
                        revokeUrl(staged.url);
                        setStickerFiles((prev) => {
                          const next = { ...prev };
                          delete next[slot.pose];
                          return next;
                        });
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>

          {renderFramingControls()}

          <div className="pet-custom-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving || !canSaveCurrentTab}
              onClick={() => void handleSaveCustom()}
            >
              {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("pet.custom.saveStickers")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {tab === "spritesheet" ? (
        <div className="pet-custom-panel">
          <div
            className={`pet-dropzone${draggingOver === "sheet" ? " is-drag" : ""}`}
            {...onDropFile("sheet", (file) => void handleSheetSelect(file))}
          >
            <input
              ref={sheetInputRef}
              type="file"
              accept="image/png,image/webp,image/gif,image/svg+xml"
              hidden
              onChange={(e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleSheetSelect(file);
              }}
            />
            <div className="pet-dropzone-ic" aria-hidden="true">
              <Icon name="film" />
            </div>
            <div className="pet-dropzone-copy">
              <b>{sheetFile ? sheetFile.name : t("pet.custom.sheetTitle")}</b>
              <span>{sheetFile ? `${sheetFile.width}×${sheetFile.height}` : t("pet.custom.sheetDesc")}</span>
            </div>
            <button type="button" className="btn sm" onClick={() => sheetInputRef.current?.click()}>
              <Icon name="plus" cls="xs" />
              <span>{t("pet.custom.uploadSheet")}</span>
            </button>
          </div>

          <div className="pet-sheet-presets">
            {(
              [
                [2, 2, "2×2"],
                [3, 2, "3×2"],
                [4, 2, "4×2"],
                [4, 4, "4×4"],
                [8, 11, "8×11"],
              ] as const
            ).map(([cols, rows, label]) => (
              <button
                key={label}
                type="button"
                className="pet-pose-pill"
                aria-pressed={sheetSpec.cols === cols && sheetSpec.rows === rows}
                onClick={() => setSheetSpec(buildDefaultSheetSpec(cols, rows))}
              >
                {label}
              </button>
            ))}
            <label className="pet-sheet-dim">
              <span>{t("pet.custom.cols")}</span>
              <input
                className="input num"
                type="number"
                min={1}
                max={32}
                value={sheetSpec.cols}
                onChange={(e) => {
                  const cols = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                  setSheetSpec((prev) => buildDefaultSheetSpec(cols, prev.rows));
                }}
              />
            </label>
            <label className="pet-sheet-dim">
              <span>{t("pet.custom.rows")}</span>
              <input
                className="input num"
                type="number"
                min={1}
                max={32}
                value={sheetSpec.rows}
                onChange={(e) => {
                  const rows = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                  setSheetSpec((prev) => buildDefaultSheetSpec(prev.cols, rows));
                }}
              />
            </label>
          </div>

          {sheetFile ? (
            <figure className="pet-sheet-visual" aria-label={t("pet.custom.sheetGridPreview")}>
              <img src={sheetFile.url} alt="" draggable={false} />
              <div
                className="pet-sheet-grid-overlay"
                style={
                  {
                    "--grid-cols": String(sheetSpec.cols),
                    "--grid-rows": String(sheetSpec.rows),
                  } as CSSProperties
                }
                aria-hidden="true"
              >
                {Array.from({ length: Math.min(sheetSpec.rows, 16) }, (_, rowIdx) => `row-${rowIdx}`).map(
                  (rowKey, rowIdx) => (
                    <span key={rowKey} className="pet-sheet-row-badge num">
                      R{rowIdx}
                    </span>
                  ),
                )}
              </div>
            </figure>
          ) : null}

          <div className="pet-sheet-map">
            {SHEET_STATE_KEYS.map((item) => {
              const spec = sheetSpec.states[item.pose] ?? { row: 0, frames: 1, stillFrame: 0, fps: 6, loop: true };
              return (
                <div key={item.pose} className={`pet-sheet-map-row${previewPose === item.pose ? " is-active" : ""}`}>
                  <button type="button" className="pet-sheet-pose-btn" onClick={() => onSelectPose(item.pose)}>
                    {t(item.labelKey)}
                  </button>
                  <label className="pet-sheet-mini">
                    <span>Row</span>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      max={Math.max(0, sheetSpec.rows - 1)}
                      value={spec.row}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          row: Math.max(0, Math.min(sheetSpec.rows - 1, Number(e.target.value) || 0)),
                        })
                      }
                    />
                  </label>
                  <label className="pet-sheet-mini">
                    <span>Frames</span>
                    <input
                      className="input num"
                      type="number"
                      min={1}
                      max={sheetSpec.cols}
                      value={spec.frames}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          frames: Math.max(1, Math.min(sheetSpec.cols, Number(e.target.value) || 1)),
                        })
                      }
                    />
                  </label>
                  <label className="pet-sheet-mini">
                    <span>FPS</span>
                    <input
                      className="input num"
                      type="number"
                      min={1}
                      max={30}
                      value={spec.fps}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          fps: Math.max(1, Math.min(30, Number(e.target.value) || 6)),
                        })
                      }
                    />
                  </label>
                </div>
              );
            })}
          </div>

          <div className="pet-custom-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving || !canSaveCurrentTab}
              onClick={() => void handleSaveCustom()}
            >
              {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("pet.custom.saveSheet")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {tab === "pack" ? (
        <div className="pet-custom-panel">
          {/* .rmpet Pack Import / Export */}
          <div className="pet-pack-card">
            <div className="pet-pack-head">
              <div className="pet-pack-ic" aria-hidden="true">
                <Icon name="importData" />
              </div>
              <div className="pet-pack-copy">
                <b>{t("pet.custom.packTitle")}</b>
                <span>{t("pet.custom.packDesc")}</span>
              </div>
            </div>
            <div className="pet-pack-acts">
              <input
                ref={packInputRef}
                type="file"
                accept=".rmpet,.zip,application/zip"
                hidden
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void handleImportPackFile(file);
                }}
              />
              <button type="button" className="btn sm" disabled={saving} onClick={() => packInputRef.current?.click()}>
                <Icon name="importData" cls="xs" />
                <span>{t("pet.custom.importPack")}</span>
              </button>
              <button type="button" className="btn sm ghost" disabled={saving} onClick={() => void handleExportPack()}>
                <Icon name="download" cls="xs" />
                <span>{t("pet.custom.exportPack")}</span>
              </button>
            </div>
          </div>

          {/* Parametric Share Code */}
          <div className="pet-pack-card">
            <div className="pet-pack-head">
              <div className="pet-pack-ic" aria-hidden="true">
                <Icon name="code" />
              </div>
              <div className="pet-pack-copy">
                <b>{t("pet.custom.shareTitle")}</b>
                <span>{t("pet.custom.shareDesc")}</span>
              </div>
              <button type="button" className="btn xs" onClick={() => void handleCopyShareCode()}>
                <Icon name="copy" cls="xs" />
                <span>{t("pet.custom.copyShareCode")}</span>
              </button>
            </div>
            <div className="pet-share-row">
              <input
                className="input mono"
                value={shareCodeInput}
                placeholder="ramulus-pet:v1:..."
                onChange={(e) => setShareCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && shareCodeInput.trim()) void handleApplyShareCode();
                }}
              />
              <button
                type="button"
                className="btn sm"
                disabled={!shareCodeInput.trim()}
                onClick={() => void handleApplyShareCode()}
              >
                {t("pet.custom.applyShareCode")}
              </button>
            </div>
          </div>

          {/* Agent / Pet Co-Creation Card */}
          <div className="pet-agent-craft-card">
            <div className="pet-pack-head">
              <div className="pet-pack-ic is-accent" aria-hidden="true">
                <Icon name="sparkles" />
              </div>
              <div className="pet-pack-copy">
                <b>{t("pet.custom.agentTitle")}</b>
                <span>{t("pet.custom.agentDesc")}</span>
              </div>
            </div>

            <fieldset className="pet-craft-styles" aria-label={t("pet.custom.agentTitle")}>
              {CRAFT_STYLES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="pet-frame-card"
                  aria-pressed={craftStyle === item.id}
                  onClick={() => setCraftStyle(item.id)}
                >
                  <span className="pet-craft-ic" aria-hidden="true">
                    <Icon name={item.icon} cls="sm" />
                  </span>
                  <span className="pet-frame-copy">
                    <b>{t(item.labelKey as Parameters<typeof t>[0])}</b>
                    <span>{t(item.descKey as Parameters<typeof t>[0])}</span>
                  </span>
                </button>
              ))}
            </fieldset>

            <input
              className="input"
              value={craftConcept}
              maxLength={240}
              placeholder={t("pet.custom.agentPlaceholder")}
              onChange={(e) => setCraftConcept(e.target.value)}
            />

            <div className="pet-pack-acts">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  onCraftWithPet(agentPrompt);
                }}
              >
                <Icon name="comment" cls="xs" />
                <span>{t("pet.custom.agentLaunch")}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  void copyClientText(agentPrompt, api.platform).then((ok) =>
                    api.overlays.toast(ok ? t("pet.custom.agentCopied") : t("common.copyFailed"), {
                      kind: ok ? "ok" : "err",
                    }),
                  );
                }}
              >
                <Icon name="copy" cls="xs" />
                <span>{t("pet.custom.agentCopyPrompt")}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
