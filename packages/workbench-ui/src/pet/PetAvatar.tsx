// Living Pet Avatar: 17-species head-only multi-layer GPU-composited porcelain puppet engine +
// head-native multi-slot accessories, 9 redesigned head poses, independent left/right ear rigs,
// 2.5D spherical gaze parallax, organic blinking, Host-backed custom avatars (still/animated,
// multi-state stickers, custom spritesheets, and layered SVG puppets), plus legacy customImage.
import "./pet-avatar.css";
import type { PetAppearance, PetAvatarMotionStyle, PetCustomAvatar, PetPoseState } from "@ramulus/core";
import {
  getPetAccessory,
  getPetSpecies,
  resolveCustomPoseSlot,
  resolvePetAccessories,
  resolvePetPalette,
} from "@ramulus/pet";
import { type CSSProperties, memo, useId, useMemo } from "react";
import { AccessoryGradientDefs, DEFAULT_CUSTOM_ANCHORS, PetAccessoriesLayer } from "./accessories.tsx";
import { usePetAvatarAssetUrls } from "./pet-avatar-assets.ts";
import { useOrganicBlink } from "./pet-motion.ts";
import { SPECIES_ANCHORS, SPECIES_RIG_META, SpeciesArtwork } from "./species.tsx";

export type { PetPoseState };

export type PetPatTier = "gentle" | "delighted" | "cozy";

export interface PetAvatarProps {
  appearance: PetAppearance;
  state?: PetPoseState;
  /** Square head portrait width & height in CSS pixels (192×192 1:1 viewBox). */
  size?: number;
  /** Shows a subtle colorway-matched ambient halo behind the Pet. */
  glow?: boolean;
  /** Triggers a brief joyful hop + sparkle reaction (e.g. when patted or task completed). */
  patted?: boolean;
  /** Escalation tier for pat reactions (`gentle`, `delighted` on combo 3+, `cozy` on hold release). */
  patTier?: PetPatTier;
  /** Soft clay-porcelain cheek squish while pointer is pressed & held on a hero stage. */
  squished?: boolean;
  /**
   * Motion tier:
   * - `"calm"` (default): single-SVG zero-idle-loop rendering for chrome, sidebar lists, message streams,
   *   and studio grids; uses GPU-composited whole-surface motion only on `running`, `thinking`, `wave`,
   *   `celebrate`, `patted`, or hover.
   * - `"hero"`: focal showcase stage promoted to a multi-layer GPU-composited head puppet with independent
   *   cushion shadow, left/right ear choreography, 2.5D spherical gaze parallax, organic blink, and accessory inertia.
   */
  motion?: "calm" | "hero";
  /** Optional Pet ID to accelerate Host-backed custom avatar lookup across multi-Host directories. */
  petId?: string | null | undefined;
  /** Optional local preview URL map (`slot -> objectUrl`) used by Look Studio before uploading to Host. */
  previewUrls?: Readonly<Record<string, string>> | null | undefined;
  /** Optional class name on the outer wrapper. */
  className?: string;
}

function SharedCoatDefs({ uid, palette }: { uid: string; palette: ReturnType<typeof resolvePetPalette> }) {
  return (
    <defs>
      <radialGradient id={`${uid}-coat`} cx="32%" cy="24%" r="76%">
        <stop offset="0%" stopColor={palette.coatLight} />
        <stop offset="56%" stopColor={palette.coat} />
        <stop offset="100%" stopColor={palette.coatDark} />
      </radialGradient>
      <radialGradient id={`${uid}-belly`} cx="45%" cy="32%" r="72%">
        <stop offset="0%" stopColor="#ffffff" stopOpacity="0.45" />
        <stop offset="18%" stopColor={palette.belly} />
        <stop offset="100%" stopColor={palette.belly} />
      </radialGradient>
      <radialGradient id={`${uid}-face`} cx="45%" cy="35%" r="72%">
        <stop offset="0%" stopColor={palette.face} />
        <stop offset="100%" stopColor={palette.face} />
      </radialGradient>
      <linearGradient id={`${uid}-accent`} x1="20%" y1="0%" x2="80%" y2="100%">
        <stop offset="0%" stopColor={palette.accent} />
        <stop offset="100%" stopColor={palette.coatDark} stopOpacity="0.88" />
      </linearGradient>
      <radialGradient id={`${uid}-blush`} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor={palette.blush} stopOpacity="0.86" />
        <stop offset="100%" stopColor={palette.blush} stopOpacity="0" />
      </radialGradient>
    </defs>
  );
}

/** Pure HTML GPU-composited state & emotion micro-FX layer (zero inner-SVG animations). */
function PetStateFxOverlay({
  pose,
  palette,
  motion,
  patTier = "gentle",
  compact,
}: {
  pose: PetPoseState;
  palette: ReturnType<typeof resolvePetPalette>;
  motion: "calm" | "hero";
  patTier?: PetPatTier;
  compact: boolean;
}) {
  const fxVars = {
    "--pet-dot-1": palette.glow,
    "--pet-dot-2": palette.coat,
    "--pet-dot-3": palette.accent,
    "--pet-blush": palette.blush,
    "--pet-ink": palette.coatDark,
  } as CSSProperties;

  if (pose === "running") {
    return (
      <span className="pet-work-dots" style={fxVars} aria-hidden="true">
        <span className="pet-work-dot d1" />
        <span className="pet-work-dot d2" />
        <span className="pet-work-dot d3" />
      </span>
    );
  }

  if (pose === "thinking") {
    return (
      <span className="pet-work-dots is-thinking" style={fxVars} aria-hidden="true">
        <span className="pet-think-pearl p1" />
        <span className="pet-think-pearl p2" />
        <span className="pet-think-pearl p3" />
      </span>
    );
  }

  if (compact) return null;

  if (pose === "wave" || pose === "celebrate") {
    const isCelebrate = pose === "celebrate";
    return (
      <span
        className={`pet-fx-overlay is-happy${isCelebrate ? " is-celebrate" : ""}${patTier === "delighted" ? " is-delighted" : ""}`}
        style={fxVars}
        aria-hidden="true"
      >
        <span className="pet-fx-spark s1" />
        <span className="pet-fx-spark s2" />
        {isCelebrate || patTier === "delighted" ? <span className="pet-fx-spark s3" /> : null}
        {motion === "hero" && !isCelebrate ? <span className="pet-fx-heart h1" /> : null}
        {motion === "hero" && patTier === "delighted" ? <span className="pet-fx-heart h2" /> : null}
      </span>
    );
  }

  if (pose === "sleeping") {
    return (
      <span className="pet-fx-overlay is-sleep" style={fxVars} aria-hidden="true">
        <span className="pet-sleep-z z1">z</span>
        <span className="pet-sleep-z z2">z</span>
      </span>
    );
  }

  if (pose === "waiting") {
    return (
      <span className="pet-fx-overlay is-wait" style={fxVars} aria-hidden="true">
        <span className="pet-wait-badge">?</span>
      </span>
    );
  }

  if (pose === "failed" && motion === "hero") {
    return (
      <span className="pet-fx-overlay is-failed" style={fxVars} aria-hidden="true">
        <span className="pet-fail-dew" />
      </span>
    );
  }

  return null;
}

function resolveSpriteRow(customAvatar: PetCustomAvatar, pose: PetPoseState) {
  const states = customAvatar.spriteSheet?.states;
  if (!states) return null;
  const fallback: Record<PetPoseState, readonly string[]> = {
    idle: ["idle"],
    listening: ["listening", "idle"],
    thinking: ["thinking", "running", "idle"],
    running: ["running", "thinking", "idle"],
    waiting: ["waiting", "idle"],
    celebrate: ["celebrate", "wave", "idle"],
    wave: ["wave", "celebrate", "idle"],
    failed: ["failed", "waiting", "idle"],
    sleeping: ["sleeping", "idle"],
  };
  for (const key of fallback[pose]) {
    const found = states[key];
    if (found) return found;
  }
  return Object.values(states)[0] ?? null;
}

export const PetAvatar = memo(function PetAvatar({
  appearance,
  state = "idle",
  size = 56,
  glow = false,
  patted = false,
  patTier = "gentle",
  squished = false,
  motion = "calm",
  petId,
  previewUrls,
  className = "",
}: PetAvatarProps) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "");
  const effectivePose: PetPoseState = patted ? "wave" : state;
  const compact = size <= 36;
  const species = getPetSpecies(appearance.speciesId);
  const accessoryIds = useMemo(() => resolvePetAccessories(appearance), [appearance]);
  const palette = useMemo(() => resolvePetPalette(appearance), [appearance]);
  const motionStyle: PetAvatarMotionStyle = appearance.customAvatar?.motionStyle ?? appearance.motionStyle ?? "poised";
  const eyeStyle = appearance.eyeStyle ?? "default";

  const customAvatar = appearance.customAvatar ?? null;
  const canBlink =
    motion === "hero" &&
    motionStyle !== "still" &&
    !patted &&
    effectivePose !== "sleeping" &&
    effectivePose !== "wave" &&
    effectivePose !== "celebrate" &&
    effectivePose !== "failed" &&
    (!customAvatar || customAvatar.kind === "layered_svg");
  const blinking = useOrganicBlink(canBlink);

  // Determine which Host custom avatar slots need URLs right now
  const neededSlots = useMemo(() => {
    if (!customAvatar) return [] as string[];
    if (compact && customAvatar.hasThumb) return ["thumb"];
    if (customAvatar.kind === "spritesheet") return ["sheet"];
    if (customAvatar.kind === "layered_svg") {
      return customAvatar.slots;
    }
    const poseSlot = resolveCustomPoseSlot(effectivePose, customAvatar.slots);
    const out: string[] = [];
    if (poseSlot) out.push(poseSlot);
    if (poseSlot !== "idle" && customAvatar.slots.includes("idle")) out.push("idle");
    return out;
  }, [compact, customAvatar, effectivePose]);

  const assetUrls = usePetAvatarAssetUrls({
    petId,
    customAvatar,
    slots: neededSlots,
    previewOverrides: previewUrls,
  });

  const baseStyle = {
    "--pw": `${size}px`,
    "--pet-glow": palette.glow,
  } as CSSProperties;

  const wrapperClasses = (modeClass: string) =>
    `pet-avatar ${modeClass}${glow ? " has-glow" : ""}${patted ? " is-patted" : ""}${squished ? " is-squished" : ""}${className ? ` ${className}` : ""}`;

  // ── 1. Host-backed Custom Avatar (still / stickers / spritesheet / layered_svg) ──
  if (customAvatar) {
    const crop = customAvatar.crop ?? { scale: 1, offsetX: 0, offsetY: 0 };
    const cropStyle = {
      "--ca-scale": String(crop.scale ?? 1),
      "--ca-ox": `${crop.offsetX ?? 0}%`,
      "--ca-oy": `${crop.offsetY ?? 0}%`,
    } as CSSProperties;
    const thumbUrl = compact && customAvatar.hasThumb ? assetUrls.thumb : undefined;
    const showFx = customAvatar.showEffects !== false;
    const showAcc = Boolean(customAvatar.allowAccessories && accessoryIds.length > 0 && !compact);

    if (customAvatar.kind === "spritesheet" && !thumbUrl) {
      const sheetUrl = assetUrls.sheet;
      const spec = customAvatar.spriteSheet;
      const rowSpec = resolveSpriteRow(customAvatar, effectivePose);
      if (sheetUrl && spec && rowSpec) {
        const frames = Math.max(1, Math.min(spec.cols, rowSpec.frames));
        const animateRow = motionStyle !== "still" && frames > 1 && (motion === "hero" || effectivePose !== "idle");
        const spriteStyle = {
          ...cropStyle,
          backgroundImage: `url(${JSON.stringify(sheetUrl)})`,
          "--ss-cols": String(spec.cols),
          "--ss-rows": String(spec.rows),
          "--ss-row": String(Math.min(spec.rows - 1, rowSpec.row)),
          "--ss-still": String(Math.min(spec.cols - 1, rowSpec.stillFrame)),
          "--ss-end": String(Math.max(0, frames - 1)),
          "--ss-steps": String(Math.max(1, frames)),
          "--ss-dur": `${(frames / Math.max(1, rowSpec.fps)).toFixed(3)}s`,
          "--ss-iter": rowSpec.loop ? "infinite" : "1",
        } as CSSProperties;

        return (
          <span
            className={wrapperClasses("is-custom-sheet")}
            data-state={effectivePose}
            data-motion={motion}
            data-temperament={motionStyle}
            data-frame={customAvatar.frameMode}
            data-compact={compact ? "true" : undefined}
            style={baseStyle}
            aria-hidden="true"
          >
            {motion === "hero" && customAvatar.frameMode === "cutout" ? <span className="pet-layer-shadow" /> : null}
            <span className="pet-custom-frame" data-frame={customAvatar.frameMode}>
              <span className={`pet-custom-sheet${animateRow ? " is-anim" : ""}`} style={spriteStyle} />
            </span>
            {showAcc ? (
              <svg
                className="pet-svg pet-layer pet-layer-acc"
                viewBox="0 0 192 192"
                width="192"
                height="192"
                aria-hidden="true"
              >
                <defs>
                  <AccessoryGradientDefs uid={uid} />
                </defs>
                <PetAccessoriesLayer
                  accessoryIds={accessoryIds}
                  anchors={DEFAULT_CUSTOM_ANCHORS}
                  uid={uid}
                  accentById={(id) => getPetAccessory(id).accent}
                />
              </svg>
            ) : null}
            {showFx ? (
              <PetStateFxOverlay
                pose={effectivePose}
                palette={palette}
                motion={motion}
                patTier={patTier}
                compact={compact}
              />
            ) : null}
          </span>
        );
      }
    }

    if (customAvatar.kind === "layered_svg" && !thumbUrl) {
      const hasLayeredAssets = Boolean(assetUrls.body || assetUrls.head);
      if (hasLayeredAssets) {
        const pivots = customAvatar.pivots;
        const tailPivot = pivots?.tail ?? [130, 156];
        const headPivot = pivots?.head ?? [96, 134];
        const eyesY = pivots?.eyes?.[1] ?? 108;
        const eyeSlot =
          effectivePose === "sleeping"
            ? (assetUrls.eyes_sleep ?? assetUrls.eyes_closed ?? assetUrls.eyes_open)
            : effectivePose === "wave" || effectivePose === "celebrate"
              ? (assetUrls.eyes_happy ?? assetUrls.eyes_open)
              : effectivePose === "failed"
                ? (assetUrls.eyes_oops ?? assetUrls.eyes_open)
                : blinking && assetUrls.eyes_closed
                  ? assetUrls.eyes_closed
                  : assetUrls.eyes_open;
        const useScaleBlink = blinking && !assetUrls.eyes_closed && Boolean(assetUrls.eyes_open);

        return (
          <span
            className={wrapperClasses("is-layered-custom is-puppet")}
            data-state={effectivePose}
            data-motion={motion}
            data-temperament={motionStyle}
            data-pat-tier={patted ? patTier : undefined}
            data-compact={compact ? "true" : undefined}
            style={
              {
                ...baseStyle,
                ...cropStyle,
                "--tail-ox": `${(tailPivot[0] / 192) * 100}%`,
                "--tail-oy": `${(tailPivot[1] / 208) * 100}%`,
                "--head-ox": `${(headPivot[0] / 192) * 100}%`,
                "--head-oy": `${(headPivot[1] / 208) * 100}%`,
                "--eye-oy": `${(eyesY / 208) * 100}%`,
              } as CSSProperties
            }
            aria-hidden="true"
          >
            {motion === "hero" ? <span className="pet-layer-shadow" /> : null}
            <span className="pet-puppet-rig">
              {assetUrls.tail ? (
                <img className="pet-layer pet-layer-back" src={assetUrls.tail} alt="" draggable={false} />
              ) : null}
              {assetUrls.body ? (
                <img className="pet-layer pet-layer-body" src={assetUrls.body} alt="" draggable={false} />
              ) : null}
              {assetUrls.ears ? (
                <img className="pet-layer pet-layer-ears" src={assetUrls.ears} alt="" draggable={false} />
              ) : null}
              {assetUrls.head ? (
                <img className="pet-layer pet-layer-head" src={assetUrls.head} alt="" draggable={false} />
              ) : null}
              {assetUrls.mouth ? (
                <img className="pet-layer pet-layer-face" src={assetUrls.mouth} alt="" draggable={false} />
              ) : null}
              {eyeSlot ? (
                <img
                  className="pet-layer pet-layer-eyes"
                  data-blink={useScaleBlink ? "closed" : undefined}
                  src={eyeSlot}
                  alt=""
                  draggable={false}
                />
              ) : null}
              {assetUrls.acc ? (
                <img className="pet-layer pet-layer-acc" src={assetUrls.acc} alt="" draggable={false} />
              ) : null}
              {showAcc ? (
                <svg
                  className="pet-svg pet-layer pet-layer-acc"
                  viewBox="0 0 192 192"
                  width="192"
                  height="192"
                  aria-hidden="true"
                >
                  <defs>
                    <AccessoryGradientDefs uid={uid} />
                  </defs>
                  <PetAccessoriesLayer
                    accessoryIds={accessoryIds}
                    anchors={DEFAULT_CUSTOM_ANCHORS}
                    uid={uid}
                    accentById={(id) => getPetAccessory(id).accent}
                  />
                </svg>
              ) : null}
            </span>
            {showFx ? (
              <PetStateFxOverlay
                pose={effectivePose}
                palette={palette}
                motion={motion}
                patTier={patTier}
                compact={compact}
              />
            ) : null}
          </span>
        );
      }
    }

    // `still` or `stickers` (or compact `thumb` for any custom avatar kind)
    const activeSlot = thumbUrl ? "thumb" : resolveCustomPoseSlot(effectivePose, customAvatar.slots);
    const activeUrl = thumbUrl ?? (activeSlot ? assetUrls[activeSlot] : undefined) ?? assetUrls.idle;

    if (activeUrl) {
      return (
        <span
          className={wrapperClasses("is-still is-custom-asset")}
          data-state={effectivePose}
          data-motion={motion}
          data-temperament={motionStyle}
          data-frame={customAvatar.frameMode}
          data-pat-tier={patted ? patTier : undefined}
          data-compact={compact ? "true" : undefined}
          style={baseStyle}
          aria-hidden="true"
        >
          {motion === "hero" && customAvatar.frameMode === "cutout" ? <span className="pet-layer-shadow" /> : null}
          <span className="pet-custom-frame" data-frame={customAvatar.frameMode}>
            <img
              className="pet-custom-img"
              src={activeUrl}
              alt=""
              draggable={false}
              style={thumbUrl ? undefined : cropStyle}
            />
          </span>
          {showAcc ? (
            <svg
              className="pet-svg pet-layer pet-layer-acc"
              viewBox="0 0 192 192"
              width="192"
              height="192"
              aria-hidden="true"
            >
              <defs>
                <AccessoryGradientDefs uid={uid} />
              </defs>
              <PetAccessoriesLayer
                accessoryIds={accessoryIds}
                anchors={DEFAULT_CUSTOM_ANCHORS}
                uid={uid}
                accentById={(id) => getPetAccessory(id).accent}
              />
            </svg>
          ) : null}
          {showFx ? (
            <PetStateFxOverlay
              pose={effectivePose}
              palette={palette}
              motion={motion}
              patTier={patTier}
              compact={compact}
            />
          ) : null}
        </span>
      );
    }
    // If asset URLs are still loading (or offline without cache), fall through cleanly to built-in species!
  }

  // ── 2. Legacy inline `appearance.customImage` (still portrait or 8x11 atlas) ──
  if (appearance.customImage) {
    if (appearance.customImageKind === "atlas") {
      return (
        <span
          className={wrapperClasses("is-sprite")}
          data-state={effectivePose}
          data-motion={motion}
          data-compact={compact ? "true" : undefined}
          style={baseStyle}
          aria-hidden="true"
        >
          <span
            className="pet-sprite-frame"
            style={{ backgroundImage: `url(${JSON.stringify(appearance.customImage)})` }}
          />
        </span>
      );
    }
    return (
      <span
        className={wrapperClasses("is-still")}
        data-state={effectivePose}
        data-motion={motion}
        data-temperament={motionStyle}
        data-compact={compact ? "true" : undefined}
        style={baseStyle}
        aria-hidden="true"
      >
        {motion === "hero" ? <span className="pet-layer-shadow" /> : null}
        <img className="pet-custom-img" src={appearance.customImage} alt="" draggable={false} />
      </span>
    );
  }

  const anchors = SPECIES_ANCHORS[species.id];
  const rigMeta = SPECIES_RIG_META[species.id];

  // ── 3. Hero Multi-Layer GPU-Composited Head Puppet (independent ears + 2.5D gaze parallax) ──
  if (motion === "hero") {
    const heroStyle = {
      ...baseStyle,
      "--ear-l-ox": `${(rigMeta.earLPivot[0] / 192) * 100}%`,
      "--ear-l-oy": `${(rigMeta.earLPivot[1] / 192) * 100}%`,
      "--ear-r-ox": `${(rigMeta.earRPivot[0] / 192) * 100}%`,
      "--ear-r-oy": `${(rigMeta.earRPivot[1] / 192) * 100}%`,
      "--head-ox": `${(rigMeta.headPivot[0] / 192) * 100}%`,
      "--head-oy": `${(rigMeta.headPivot[1] / 192) * 100}%`,
      "--eye-oy": `${(rigMeta.eyeY / 192) * 100}%`,
    } as CSSProperties;

    const earLayers = rigMeta.hasEars ? (
      <>
        <svg
          className="pet-svg pet-layer pet-layer-ear-l"
          viewBox="0 0 192 192"
          width="192"
          height="192"
          aria-hidden="true"
        >
          <SharedCoatDefs uid={`${uid}-el`} palette={palette} />
          <SpeciesArtwork speciesId={species.id} pose={effectivePose} p={palette} uid={`${uid}-el`} layer="earL" />
        </svg>
        {species.id !== "penguin" ? (
          <svg
            className="pet-svg pet-layer pet-layer-ear-r"
            viewBox="0 0 192 192"
            width="192"
            height="192"
            aria-hidden="true"
          >
            <SharedCoatDefs uid={`${uid}-er`} palette={palette} />
            <SpeciesArtwork speciesId={species.id} pose={effectivePose} p={palette} uid={`${uid}-er`} layer="earR" />
          </svg>
        ) : null}
      </>
    ) : null;

    return (
      <span
        className={wrapperClasses("is-svg is-puppet")}
        data-state={effectivePose}
        data-motion="hero"
        data-temperament={motionStyle}
        data-ear-motion={rigMeta.earMotion}
        data-ear-placement={rigMeta.earPlacement}
        data-pat-tier={patted ? patTier : undefined}
        data-compact={compact ? "true" : undefined}
        data-species={species.id}
        style={heroStyle}
        aria-hidden="true"
      >
        {/* Layer 0: Soft floating cushion shadow beneath the head */}
        <span className="pet-layer-shadow" />

        {/* Whole-head rig motion wrapper (handles float, hop, listening lean, sleep settle, squish) */}
        <span className="pet-puppet-rig">
          {/* Layer 1a: Independent back ears (shift opposite gaze for 2.5D head-turn depth) */}
          {rigMeta.earPlacement === "back" ? earLayers : null}

          {/* Layer 2: Sculpted glazed porcelain head volume */}
          <svg
            className="pet-svg pet-layer pet-layer-head"
            viewBox="0 0 192 192"
            width="192"
            height="192"
            aria-hidden="true"
          >
            <SharedCoatDefs uid={`${uid}-h`} palette={palette} />
            <SpeciesArtwork speciesId={species.id} pose={effectivePose} p={palette} uid={`${uid}-h`} layer="head" />
          </svg>

          {/* Layer 1b: Independent front-draping lop ears (e.g. Lop Bunny) */}
          {rigMeta.earPlacement === "front" ? earLayers : null}

          {/* Layer 3: Independent face features (blush, whiskers, nose/beak, mouth — shifts forward in 2.5D) */}
          <svg
            className="pet-svg pet-layer pet-layer-face"
            viewBox="0 0 192 192"
            width="192"
            height="192"
            aria-hidden="true"
          >
            <SharedCoatDefs uid={`${uid}-f`} palette={palette} />
            <SpeciesArtwork speciesId={species.id} pose={effectivePose} p={palette} uid={`${uid}-f`} layer="face" />
          </svg>

          {/* Layer 4: Ultra-lightweight eye & brow layer (organic blink + deepest gaze parallax) */}
          <svg
            className="pet-svg pet-layer pet-layer-eyes"
            data-blink={blinking ? "closed" : undefined}
            viewBox="0 0 192 192"
            width="192"
            height="192"
            aria-hidden="true"
          >
            <SpeciesArtwork
              speciesId={species.id}
              pose={effectivePose}
              p={palette}
              uid={`${uid}-e`}
              layer="eyes"
              eyeStyle={eyeStyle}
            />
          </svg>

          {/* Layer 5: Multi-slot head-native accessories with secondary follow-through */}
          {accessoryIds.length > 0 ? (
            <svg
              className="pet-svg pet-layer pet-layer-acc"
              viewBox="0 0 192 192"
              width="192"
              height="192"
              aria-hidden="true"
            >
              <defs>
                <AccessoryGradientDefs uid={`${uid}-a`} />
              </defs>
              <PetAccessoriesLayer
                accessoryIds={accessoryIds}
                anchors={anchors}
                uid={`${uid}-a`}
                accentById={(id) => getPetAccessory(id).accent}
              />
            </svg>
          ) : null}
        </span>

        {/* Layer 6: Pure HTML emotion & state micro-FX overlay */}
        <PetStateFxOverlay pose={effectivePose} palette={palette} motion="hero" patTier={patTier} compact={compact} />
      </span>
    );
  }

  // ── 4. Calm Single-SVG Head Portrait (compact chrome, sidebar lists, stream, studio grids) ──
  return (
    <span
      className={wrapperClasses("is-svg")}
      data-state={effectivePose}
      data-motion="calm"
      data-temperament={motionStyle}
      data-compact={compact ? "true" : undefined}
      data-species={species.id}
      style={baseStyle}
      aria-hidden="true"
    >
      <svg className="pet-svg" viewBox="0 0 192 192" width="192" height="192" aria-hidden="true">
        <defs>
          <radialGradient id={`${uid}-coat`} cx="32%" cy="24%" r="76%">
            <stop offset="0%" stopColor={palette.coatLight} />
            <stop offset="56%" stopColor={palette.coat} />
            <stop offset="100%" stopColor={palette.coatDark} />
          </radialGradient>
          <radialGradient id={`${uid}-belly`} cx="45%" cy="32%" r="72%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.45" />
            <stop offset="18%" stopColor={palette.belly} />
            <stop offset="100%" stopColor={palette.belly} />
          </radialGradient>
          <radialGradient id={`${uid}-face`} cx="45%" cy="35%" r="72%">
            <stop offset="0%" stopColor={palette.face} />
            <stop offset="100%" stopColor={palette.face} />
          </radialGradient>
          <linearGradient id={`${uid}-accent`} x1="20%" y1="0%" x2="80%" y2="100%">
            <stop offset="0%" stopColor={palette.accent} />
            <stop offset="100%" stopColor={palette.coatDark} stopOpacity="0.88" />
          </linearGradient>
          <radialGradient id={`${uid}-blush`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={palette.blush} stopOpacity="0.86" />
            <stop offset="100%" stopColor={palette.blush} stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${uid}-shadow`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#26221e" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#26221e" stopOpacity="0" />
          </radialGradient>
          <AccessoryGradientDefs uid={uid} />
        </defs>

        {/* Subtle ambient cushion shadow (hidden at very small chrome icon sizes) */}
        {!compact ? (
          <ellipse className="pet-svg-shadow" cx="96" cy="176" rx="46" ry="7.5" fill={`url(#${uid}-shadow)`} />
        ) : null}

        {/* Head character layers */}
        <g className="pet-svg-rig">
          <SpeciesArtwork
            speciesId={species.id}
            pose={effectivePose}
            p={palette}
            uid={uid}
            layer="all"
            eyeStyle={eyeStyle}
          />
          <PetAccessoriesLayer
            accessoryIds={accessoryIds}
            anchors={anchors}
            uid={uid}
            accentById={(id) => getPetAccessory(id).accent}
          />
        </g>
      </svg>
      <PetStateFxOverlay pose={effectivePose} palette={palette} motion="calm" patTier={patTier} compact={compact} />
    </span>
  );
});
