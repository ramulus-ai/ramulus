import type { AttachmentRef } from "@ramulus/core";
import { type ChangeEvent, type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { type DraftMaterial, draftBlobStore } from "../state/draft-store.ts";
import { newId } from "../state/ui-store.ts";
import { windowStorageKey } from "../windows.ts";
import type { ComposerGates } from "./model/composer.ts";
import { attachmentTransfers, reserveImageProcessing } from "./rich/attachment-queue.ts";
import { dataUrlToFile } from "./rich/data-url.ts";
import { isLocalMediaHost, shouldMobileOptimizeUpload, shouldSkipClientThumbnail } from "./rich/image-policy.ts";
import { MOBILE_COMPRESS_THRESHOLD, processImageAttachment } from "./rich/image-processor.ts";
import {
  finalizeFileInputSelection,
  isHeicImageFile,
  normalizePickedImageFile,
  triggerPwaFilePicker,
} from "./rich/pwa-file-picker.ts";
import { useMediaPicker } from "./rich/use-media-picker.ts";

const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_FILE_UPLOAD_BYTES = 50 * 1024 * 1024;

// A queued edit owns a short-lived list. Keep its files in memory for retries,
// independent of the conversation's persistent draft and its IndexedDB keys.
export function useComposerUploads({
  target,
  workspaceId,
  gates,
  live,
  materials,
  updateMaterials,
  temporary,
  locked = false,
  shared,
}: {
  target: string;
  workspaceId: string;
  gates: ComposerGates;
  live: boolean;
  materials: DraftMaterial[];
  updateMaterials: (fn: (list: DraftMaterial[]) => DraftMaterial[]) => void;
  temporary?: RefObject<DraftMaterial[]>;
  locked?: boolean;
  shared?: {
    client: Pick<import("@ramulus/client").HostClient, "uploadAttachment">;
    files: Map<string, File>;
    connected: () => boolean;
  };
}) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const tier = useFormTier();
  const t = useT();
  const ui = api.ui;
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const mounted = useRef(true);
  const disabled = useRef(locked);
  disabled.current = locked;
  const pendingFiles = useRef(new Map<string, File>());
  const localFiles = shared?.files ?? pendingFiles.current;
  const scoped = !!shared;
  const getMaterials = useCallback(
    () => temporary?.current ?? ui.getState().draftMaterials[target],
    [temporary, ui, target],
  );
  const isTouchOrMobile = env.formFactor !== "desktop" || env.input.primaryPointer === "coarse";
  const windowId = api.platform.desktop?.windows?.identity.id;
  const blobPrefix = windowId ? `${windowStorageKey(windowId)}:` : "";

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // ── Attachment ingestion: images (with hash dedupe + LQIP + high-DPI thumb) & files ──
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const autoRetriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    mounted.current = true;
    const controllers = uploadControllersRef.current;
    const retried = autoRetriedRef.current;
    return () => {
      mounted.current = false;
      if (!scoped) localFiles.clear();
      retried.clear();
      if (controllers.size === 0) return;
      for (const ctrl of controllers.values()) ctrl.abort();
      // A closed conversation can reopen without reloading from disk. Persist
      // the same interruption marker that a reload uses, scoped to this target.
      if (!temporary && getMaterials()?.some((m) => controllers.has(m.id))) {
        updateMaterials((list) =>
          list.map((m) =>
            controllers.has(m.id) && (m.kind === "file" || m.kind === "image") && m.blobKey && !m.ref
              ? { ...m, status: "error", error: "Interrupted" }
              : m,
          ),
        );
      }
      controllers.clear();
    };
  }, [getMaterials, temporary, updateMaterials, localFiles, scoped]);

  type UploadMaterial = Extract<DraftMaterial, { kind: "image" | "file" | "capture" }>;
  const uploadMaterial = useCallback(
    async (mat: UploadMaterial, picked?: File) => {
      const matId = mat.id;
      const current = () =>
        getMaterials()?.some(
          (m) => m.id === matId && (m.kind === "capture" || m.kind === "image" || m.kind === "file") && !m.ref,
        );
      const client = shared?.client ?? api.host.client;
      const connected =
        shared?.connected ??
        (() => (api.host.connectionForWorkspace?.(workspaceId) ?? api.host.getState().connection) === "live");
      if (!live || !connected() || !current() || uploadControllersRef.current.has(matId)) return;
      const controller = new AbortController();
      uploadControllersRef.current.set(matId, controller);
      const { signal } = controller;
      const active = () => !signal.aborted && current();
      const blobKey = temporary || mat.kind === "capture" ? null : (mat.blobKey ?? `${blobPrefix}${target}:${matId}`);
      let releaseTransfer: (() => void) | undefined;
      let missing = false;
      try {
        if (mat.error) {
          updateMaterials((list) =>
            list.map((m) => {
              if (m.id !== matId || (m.kind !== "file" && m.kind !== "image" && m.kind !== "capture")) return m;
              const { error: _error, ...item } = m;
              return item.kind === "capture" ? item : { ...item, status: "uploading" };
            }),
          );
        }
        // Wait for a transfer slot before loading a persisted batch into memory,
        // converting a data URL, probing a hash or decoding an image.
        releaseTransfer = await attachmentTransfers.acquire(signal);
        if (!active()) return;
        let file = picked ?? localFiles.get(matId);
        if (!file && mat.kind !== "capture" && mat.blobKey) {
          const stored = await draftBlobStore.get(mat.blobKey);
          if (!active()) return;
          if (stored) file = new File([stored], mat.name, { type: mat.mime });
        }
        if (!file && mat.kind !== "file" && mat.localUrl?.startsWith("data:image/")) {
          file =
            mat.kind === "capture"
              ? dataUrlToFile(mat.localUrl, `${mat.name.replace(/[^a-zA-Z0-9._-]/g, "_") || "capture"}.png`)
              : dataUrlToFile(mat.localUrl, mat.name || "screenshot.png", mat.mime || "image/png");
        }
        if (!file) {
          missing = true;
          throw new Error(t("composer.attach.missing"));
        }

        if (mat.kind === "file") {
          if (file.size > MAX_FILE_UPLOAD_BYTES) throw new Error(t("err.payloadTooLarge"));
          if (!connected()) return;
          const ref = await client.uploadAttachment?.(
            workspaceId,
            {
              data: file,
              name: file.name || "file",
              mime: file.type || "application/octet-stream",
              kind: "file",
            },
            signal,
          );
          if (!active()) return;
          if (!ref) throw new Error(t("media.loadFailed"));
          autoRetriedRef.current.delete(matId);
          localFiles.delete(matId);
          updateMaterials((list) =>
            list.map((m) =>
              m.id === matId && m.kind === "file" ? { ...m, status: "ready", ref, refWorkspaceId: workspaceId } : m,
            ),
          );
          return;
        }

        const isLocal = !shared && isLocalMediaHost(api.host, workspaceId);
        const releaseProcessing = await reserveImageProcessing(
          file,
          tier === "mobile" || api.platform.kind === "mobile",
          signal,
        );
        let processed: Awaited<ReturnType<typeof processImageAttachment>>;
        try {
          if (!active()) return;
          const normalizedFile = await normalizePickedImageFile(file);
          if (!active()) return;
          processed = await processImageAttachment(normalizedFile, {
            skipThumbnail: shouldSkipClientThumbnail({ isLocalHost: isLocal, fileSize: normalizedFile.size }),
            mobileOptimize:
              mat.kind !== "capture" &&
              shouldMobileOptimizeUpload({
                fileSize: normalizedFile.size,
                thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
                platformKind: api.platform.kind,
                compactViewport: tier === "mobile",
                isLocalHost: isLocal,
              }),
          });
          if (!active()) return;
        } finally {
          releaseProcessing();
        }
        if (mat.kind === "image" && blobKey) {
          if (!mat.blobKey || processed.blob !== file) {
            void draftBlobStore.put(target, blobKey, processed.blob);
          }
          updateMaterials((list) =>
            list.map((m) =>
              m.id === matId && m.kind === "image"
                ? {
                    ...m,
                    mime: processed.mime,
                    size: processed.size,
                    width: processed.width,
                    height: processed.height,
                    sha256: processed.sha256,
                    lqip: processed.lqip,
                    blobKey,
                    status: "uploading",
                  }
                : m,
            ),
          );
        }
        if (!connected()) return;
        let ref: AttachmentRef | null = null;
        // POST verifies and deduplicates the bytes. Only probe first to avoid a remote transfer.
        if (mat.kind === "image" && !shared && !isLocal && api.host.client.checkAttachmentByHash) {
          ref = await api.host.client.checkAttachmentByHash(workspaceId, processed.sha256, signal).catch(() => null);
        }
        if (!active() || !connected()) return;
        if (!ref && client.uploadAttachment) {
          ref = await client.uploadAttachment(
            workspaceId,
            {
              data: processed.blob,
              name: processed.name,
              mime: processed.mime,
              kind: mat.kind === "capture" ? "browser_capture" : "image",
              sha256: processed.sha256,
              width: processed.width,
              height: processed.height,
              lqip: processed.lqip,
              thumb: processed.thumb,
            },
            signal,
          );
        }
        if (!active()) return;
        if (!ref) throw new Error(t("media.loadFailed"));
        autoRetriedRef.current.delete(matId);
        localFiles.delete(matId);
        const uploaded = ref;
        updateMaterials((list) =>
          list.map((m) => {
            if (m.id !== matId) return m;
            if (m.kind === "image") return { ...m, status: "ready", ref: uploaded, refWorkspaceId: workspaceId };
            if (m.kind === "capture") return { ...m, ref: uploaded, refWorkspaceId: workspaceId };
            return m;
          }),
        );
      } catch (err) {
        if (!active()) return;
        const error = formatUserError(err, t);
        updateMaterials((list) =>
          list.map((m) => {
            if (m.id !== matId) return m;
            if (m.kind === "capture") return { ...m, error };
            if (m.kind !== "image" && m.kind !== "file") return m;
            const failed = { ...m, status: "error" as const, error };
            if (missing) delete failed.blobKey;
            return failed;
          }),
        );
      } finally {
        releaseTransfer?.();
        if (uploadControllersRef.current.get(matId) === controller) uploadControllersRef.current.delete(matId);
      }
    },
    [
      api.host,
      shared,
      localFiles,
      api.platform.kind,
      blobPrefix,
      target,
      workspaceId,
      live,
      t,
      tier,
      getMaterials,
      temporary,
      updateMaterials,
    ],
  );

  const ingestFiles = useCallback(
    (incoming: File[]) => {
      if (!mounted.current || disabled.current) return;
      const additions: UploadMaterial[] = [];
      const picked: File[] = [];
      for (const file of incoming) {
        if (temporary && temporary.current.length + additions.length >= 16) {
          api.overlays.toast(t("companion.memory.fileLimit"), { kind: "err" });
          break;
        }
        const isImg =
          file.type.startsWith("image/") ||
          isHeicImageFile(file) ||
          (!file.type && /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(file.name));
        if (isImg && !gates.imageInput.enabled) {
          api.overlays.toast(t("composer.attach.imageUnsupported"), { kind: "err" });
          continue;
        }
        if (!isImg && !gates.fileAttachment.enabled) {
          api.overlays.toast(t(gates.fileAttachment.reason ?? "composer.attach.fileUnsupported"), { kind: "err" });
          continue;
        }
        if (file.size > (isImg ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES)) {
          api.overlays.toast(t(isImg ? "composer.attach.tooLarge" : "err.payloadTooLarge"), { kind: "err" });
          continue;
        }
        const id = newId("mat");
        const blobKey = `${blobPrefix}${target}:${id}`;
        // The source must already be recoverable when the user switches tabs
        // while this file is still waiting for its first slot.
        if (temporary) localFiles.set(id, file);
        else void draftBlobStore.put(target, blobKey, file);
        picked.push(file);
        if (isImg) {
          const localUrl = typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL(file) : "";
          additions.push({
            id,
            kind: "image",
            name: file.name || "image.png",
            mime: file.type || "image/png",
            size: file.size,
            localUrl,
            ...(temporary ? {} : { blobKey }),
            status: "uploading",
          });
        } else {
          additions.push({
            id,
            kind: "file",
            name: file.name || "attachment",
            mime: file.type || "application/octet-stream",
            size: file.size,
            ...(temporary ? {} : { blobKey }),
            status: "uploading",
          });
        }
      }
      if (additions.length === 0) return;
      updateMaterials((list) => [...list, ...additions]);
      for (const [i, mat] of additions.entries()) void uploadMaterial(mat, picked[i]);
    },
    [
      api.overlays,
      localFiles,
      gates.fileAttachment.enabled,
      gates.fileAttachment.reason,
      gates.imageInput.enabled,
      blobPrefix,
      target,
      t,
      updateMaterials,
      uploadMaterial,
      temporary,
    ],
  );

  // Keep WebKit's native pickers mounted. Reusing their elements avoids
  // React rewriting input attributes on every draft or tab update.
  const attachmentInputs = useMemo(() => {
    const onChange = (event: ChangeEvent<HTMLInputElement>) => {
      const picked = finalizeFileInputSelection(event.currentTarget);
      if (picked.length) ingestFiles(picked);
    };
    const picker = { type: "file", className: "rm-file-input", tabIndex: -1, "aria-hidden": true, onChange };
    return (
      <>
        <input {...picker} ref={cameraInputRef} accept="image/*" capture="environment" />
        <input {...picker} ref={imgInputRef} accept="image/*" multiple />
        <input {...picker} ref={fileInputRef} multiple />
      </>
    );
  }, [ingestFiles]);

  const pickMedia = useMediaPicker({
    target,
    nativePick: api.platform.device?.pickMedia,
    env,
    onFiles: ingestFiles,
    onError: (key) => api.overlays.toast(t(key), { kind: "err" }),
  });

  const snapScreen = useCallback(
    async (mode: "screen" | "window") => {
      const capture = api.platform.desktop?.captureScreen;
      if (!capture) return;
      if (!gates.imageInput.enabled) {
        api.overlays.toast(t(gates.imageInput.reason ?? "composer.attach.imageUnsupported"), { kind: "err" });
        return;
      }
      try {
        const captured = await capture(mode);
        if (!captured?.dataUrl?.startsWith("data:image/")) {
          api.overlays.toast(t("composer.attach.captureFailed"), { kind: "err" });
          return;
        }
        const fileName = captured.name || `${mode === "window" ? "window" : "screen"}-${Date.now()}.png`;
        const file = dataUrlToFile(captured.dataUrl, fileName, "image/png");
        ingestFiles([file]);
      } catch (err) {
        const reason = formatUserError(err, t);
        api.overlays.toast(
          reason ? t("composer.attach.captureFailedReason", { message: reason }) : t("composer.attach.captureFailed"),
          { kind: "err" },
        );
      }
    },
    [api.overlays, api.platform.desktop, gates.imageInput.enabled, gates.imageInput.reason, ingestFiles, t],
  );

  const removeMaterial = useCallback(
    (mat: DraftMaterial) => {
      localFiles.delete(mat.id);
      const ctrl = uploadControllersRef.current.get(mat.id);
      if (ctrl) {
        ctrl.abort();
        uploadControllersRef.current.delete(mat.id);
      }
      if ((mat.kind === "image" || mat.kind === "file") && mat.blobKey) {
        void draftBlobStore.remove(mat.blobKey);
      }
      updateMaterials((list) => list.filter((m) => m.id !== mat.id));
    },
    [updateMaterials, localFiles],
  );

  useEffect(() => {
    const activeIds = new Set(materials.map((m) => m.id));
    // Replacing or undoing a draft can remove files without clicking a chip.
    for (const [id, controller] of uploadControllersRef.current) {
      if (!activeIds.has(id) && !getMaterials()?.some((m) => m.id === id)) {
        controller.abort();
        uploadControllersRef.current.delete(id);
      }
    }
    for (const id of autoRetriedRef.current) if (!activeIds.has(id)) autoRetriedRef.current.delete(id);
  }, [materials, getMaterials]);
  // Files picked offline are local drafts. An upload that already failed needs an explicit retry.
  const prevLiveRef = useRef(live);
  useEffect(() => {
    const recovered = !prevLiveRef.current && live;
    prevLiveRef.current = live;
    if (recovered) autoRetriedRef.current.clear();
    if (!live) return;
    for (const mat of materials) {
      if ((mat.kind !== "image" && mat.kind !== "file") || mat.ref || (!mat.blobKey && !localFiles.has(mat.id)))
        continue;
      // Stashed and moved drafts can arrive while a file was queued on a different composer.
      if (uploadControllersRef.current.has(mat.id)) continue;
      const shouldResume = mat.status === "uploading" || (mat.status === "error" && mat.error === "Interrupted");
      if (!shouldResume || autoRetriedRef.current.has(mat.id)) continue;
      autoRetriedRef.current.add(mat.id);
      void uploadMaterial(mat);
    }
  }, [materials, uploadMaterial, live, localFiles]);

  const pickers = {
    touchSplit: isTouchOrMobile,
    virtualKb: isVirtualKb,
    pickCamera: (anchor: HTMLElement) => void pickMedia("camera", cameraInputRef.current, anchor),
    pickPhotos: (anchor: HTMLElement) => void pickMedia("photos", imgInputRef.current, anchor),
    pickImage: (anchor: HTMLElement) =>
      triggerPwaFilePicker(imgInputRef.current, {
        anchor,
        os: env.os,
        runtime: env.runtime,
        mode: "photos",
        onFiles: ingestFiles,
      }),
    pickFile: (anchor: HTMLElement) =>
      triggerPwaFilePicker(fileInputRef.current, {
        anchor,
        os: env.os,
        runtime: env.runtime,
        mode: "file",
        onFiles: ingestFiles,
      }),
    captureScreen: api.platform.desktop?.captureScreen
      ? (mode: "screen" | "window") => void snapScreen(mode)
      : undefined,
  };
  return { ingestFiles, uploadMaterial, removeMaterial, attachmentInputs, pickers };
}
