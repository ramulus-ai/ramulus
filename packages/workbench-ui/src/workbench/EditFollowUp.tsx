import { newCommandId } from "@ramulus/client";
import type { AttachmentRef, CommandOf, ItemOf, Mention } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { runCommand, useConversationItem, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon, InlineFileIcon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { type DraftMaterial, revokeDraftMaterialUrls } from "../state/draft-store.ts";
import { useDialogDismiss } from "../ui/overlays.tsx";
import { writeClipboardText } from "./actions.tsx";
import { AttachChip } from "./Composer.tsx";
import { ComposerModeBar } from "./ComposerModeBar.tsx";
import { DraftMaterials } from "./DraftMaterials.tsx";
import { LazyComposerEditor as ComposerEditor, type ComposerEditorHandle } from "./LazyComposerEditor.tsx";
import { composerGates } from "./model/composer.ts";
import { sameMentionTokens } from "./model/mentions.ts";
import { ReferenceText } from "./ReferenceText.tsx";
import { InlineImage } from "./rich/InlineImage.tsx";
import {
  buildAttachmentMediaPreviewRequest,
  classifyMediaAttachmentKind,
  useMediaPreview,
} from "./rich/MediaPreviewOverlay.tsx";
import { UserMessageContent } from "./UserMessageContent.tsx";
import { useComposerUploads } from "./use-composer-uploads.tsx";
import { useQueueCompletions } from "./use-queue-completions.tsx";

type Entry = ItemOf<"follow_up">;
type Upload = Extract<DraftMaterial, { kind: "image" | "file" }>;

function restoredMaterials(savedAttachments: AttachmentRef[], workspaceId: string): Upload[] {
  return savedAttachments.map((att, index) =>
    att.kind === "image" || att.kind === "browser_capture"
      ? {
          id: `restored-${index}-${att.id}`,
          kind: "image" as const,
          name: att.name,
          mime: att.mime,
          size: att.size,
          ...(att.width != null ? { width: att.width } : {}),
          ...(att.height != null ? { height: att.height } : {}),
          ...(att.sha256 ? { sha256: att.sha256 } : {}),
          ...(att.lqip ? { lqip: att.lqip } : {}),
          localUrl: att.lqip ?? "",
          status: "ready" as const,
          ref: att,
          refWorkspaceId: workspaceId,
        }
      : {
          id: `restored-${index}-${att.id}`,
          kind: "file" as const,
          name: att.name,
          mime: att.mime,
          size: att.size,
          status: "ready" as const,
          ref: att,
          refWorkspaceId: workspaceId,
        },
  );
}

export function appendQueuedDraft(
  ui: ReturnType<typeof useShell>["ui"],
  target: string,
  workspaceId: string,
  text: string,
  mentions: Mention[],
  attachments: AttachmentRef[],
) {
  ui.getState().set((state) => {
    const before = state.drafts[target] ?? "";
    const next = before.trim() && text ? `${before}\n${text}` : text || before;
    const materials = state.draftMaterials[target] ?? [];
    const ids = new Set(materials.map((m) => ("ref" in m && m.ref ? m.ref.id : m.id)));
    const additions = restoredMaterials(
      attachments.filter((att) => !ids.has(att.id)),
      workspaceId,
    );
    const tokens = new Map([...(state.draftTokens[target] ?? []), ...mentions].map((m) => [`${m.kind}:${m.ref}`, m]));
    return {
      drafts: { ...state.drafts, [target]: next },
      ...(additions.length
        ? { draftMaterials: { ...state.draftMaterials, [target]: [...materials, ...additions] } }
        : {}),
      ...(mentions.length ? { draftTokens: { ...state.draftTokens, [target]: [...tokens.values()] } } : {}),
    };
  });
}

function QueueAttachment({
  material,
  workspaceId,
  locked,
  retry,
  remove,
}: {
  material: Upload;
  workspaceId: string;
  locked: boolean;
  retry: () => void;
  remove: () => void;
}) {
  const t = useT();
  const api = useShell();
  const media = useMediaPreview();
  const { name, ref, status } = material;
  const canPreview = media && ref && classifyMediaAttachmentKind(ref);
  const image = material.kind === "image" && (ref ? ref.mime.startsWith("image/") : !!material.localUrl);
  const file = (
    <>
      <FileIcon name={name} />
      <span className="ell">{name}</span>
    </>
  );
  return (
    <div className="q-attachment" data-status={status} data-image={image || undefined}>
      {image && ref ? (
        <InlineImage source={{ kind: "attachment", ref, workspaceId }} />
      ) : image && material.kind === "image" ? (
        <img className="q-pending-image" alt={name} src={material.localUrl} />
      ) : canPreview ? (
        <button
          type="button"
          className="q-file"
          title={name}
          onClick={() => {
            const request = buildAttachmentMediaPreviewRequest(ref, api.host.client, { platform: api.platform });
            if (request) media.open(request);
          }}
        >
          {file}
        </button>
      ) : (
        <span className="q-file" title={name}>
          {file}
        </span>
      )}
      {status === "uploading" ? <span className="spin" role="status" aria-label={t("composer.uploading")} /> : null}
      {status === "error" ? (
        <button
          type="button"
          disabled={locked}
          className="ibtn sm q-retry"
          data-tip={t("common.retry")}
          aria-label={t("common.retry")}
          onClick={retry}
        >
          <Icon name="reload" cls="sm" />
        </button>
      ) : null}
      <button
        type="button"
        className="ibtn sm q-remove"
        disabled={locked}
        aria-label={`${t("composer.materialRemove")} · ${name}`}
        data-tip={t("composer.materialRemove")}
        onClick={remove}
      >
        <Icon name="x" cls="xs" />
      </button>
    </div>
  );
}

export function EditFollowUp({
  item,
  workspaceId,
  target,
  close,
}: {
  item: Entry;
  workspaceId: string;
  target: string;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const compact = item.action === "compact";
  const editor = useRef<ComposerEditorHandle>(null);
  const [text, setText] = useState(item.text);
  const [tokens, setTokens] = useState(item.mentions);
  const [preview, setPreview] = useState(false);
  const [base, setBase] = useState(item);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unresolved, setUnresolved] = useState<CommandOf<"agent.followUp.edit"> | null>(null);
  const [gone, setGone] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [materials, setMaterials] = useState<DraftMaterial[]>(() =>
    restoredMaterials(item.attachments ?? [], workspaceId),
  );
  const temporary = useRef(materials);
  const updateMaterials = useCallback((change: (list: DraftMaterial[]) => DraftMaterial[]) => {
    const prev = temporary.current;
    const next = change(prev);
    revokeDraftMaterialUrls(prev.filter((mat) => !next.some((m) => m.id === mat.id)));
    temporary.current = next;
    setMaterials(next);
  }, []);
  useEffect(() => () => revokeDraftMaterialUrls(temporary.current), []);
  const locked = busy || Boolean(unresolved);
  const current = useConversationItem(item.agentId, item.id);
  const latest = current?.kind === "follow_up" ? current : undefined;
  const pending = !gone && latest?.status === "pending";
  const changed = pending && latest.revision !== base.revision;
  const agent = useHostTree((s) => s.agents.find((a) => a.id === item.agentId));
  const exec = useHostTree((s) =>
    (api.host.executorsForWorkspace?.(workspaceId) ?? s.executors).find((e) => e.id === agent?.executor),
  );
  const running = agent?.state === "running";
  const gates = composerGates(exec, { running });
  const completion = useQueueCompletions(editor, workspaceId, item.agentId, exec, !compact && !locked && !preview);
  const { live } = completion;
  const { ingestFiles, uploadMaterial, removeMaterial, attachmentInputs, pickers } = useComposerUploads({
    target: item.id,
    workspaceId,
    gates,
    live,
    materials,
    updateMaterials,
    temporary,
    locked: locked || compact,
  });
  const uploads = materials.filter((m): m is Upload => m.kind === "file" || m.kind === "image");
  const failed = uploads.find((m) => m.status === "error");
  const ready = uploads.every((m) => m.status === "ready" && m.ref);
  const refs = uploads.flatMap((m) => (m.ref ? [m.ref] : []));
  const value = text.trim();
  const hasContent = !!value || uploads.length > 0;
  const attachmentsChanged =
    uploads.length !== (base.attachments?.length ?? 0) ||
    uploads.some((m, i) => !m.ref || m.ref.id !== base.attachments?.[i]?.id);
  const textChanged = text !== base.text || !sameMentionTokens(tokens, base.mentions);
  const dirty = textChanged || attachmentsChanged;
  const canSave =
    !busy &&
    (unresolved ? live : ready && (pending ? live && !changed && (compact || hasContent) : !compact && hasContent));
  const shortcut =
    env.input.keyboardMode === "virtual"
      ? undefined
      : env.os === "macos" || env.os === "ios" || env.os === "ipados"
        ? "⌘↵"
        : "Ctrl+Enter";

  function dismiss(cancel = false) {
    if (busy) return true;
    if (completion.popup && !cancel) {
      completion.close();
      return true;
    }
    if (!dirty && !unresolved) return false;
    completion.close();
    void api.overlays
      .confirm({
        title: t("library.editor.unsavedTitle"),
        ok: t("library.editor.discard"),
        danger: true,
        focusCancel: true,
      })
      .then((discard) => {
        if (discard) close();
      });
    return true;
  }
  useDialogDismiss(dismiss);

  async function save() {
    if (!canSave) return;
    const mentions = compact
      ? []
      : textChanged
        ? completion.mentions(value, editor.current?.getTokens() ?? tokens)
        : base.mentions;
    if (!pending && !unresolved) {
      appendQueuedDraft(api.ui, target, workspaceId, value, mentions, refs);
      close();
      return;
    }
    if (!dirty && !unresolved) {
      close();
      return;
    }
    const command = unresolved ?? {
      type: "agent.followUp.edit",
      commandId: newCommandId(),
      agentId: item.agentId,
      itemId: item.id,
      revision: base.revision,
      text: value,
      mentions,
      ...(!compact && attachmentsChanged ? { attachments: refs } : {}),
    };
    setBusy(true);
    completion.close();
    const result = await runCommand(api.host, "agent.followUp.edit", command, command.commandId);
    setBusy(false);
    if (!result.error) {
      close();
      return;
    }
    setUnresolved(result.transportUnknown ? command : null);
    const code = result.receipt?.error?.code;
    if (code === "follow_up_gone") setGone(true);
    if (code === "follow_up_changed" || code === "follow_up_gone") {
      await api.host.loadConversation(item.agentId);
    }
    setError(code === "follow_up_gone" ? null : result.error);
  }
  const trigger = (kind: "@" | "/" | "#") => {
    if (!preview) return editor.current?.triggerSymbol(kind);
    setPreview(false);
    requestAnimationFrame(() => editor.current?.triggerSymbol(kind));
  };
  return (
    <form
      className="q-edit-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onFocusCapture={(event) => {
        if (completion.popup && event.target.closest(".queue-edit-footer, .composer-mode-bar")) completion.close();
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = locked || compact ? "none" : "copy";
        setDragging(!locked && !compact);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          setDragging(false);
      }}
      onDropCapture={(event) => {
        const files = Array.from(event.dataTransfer.files);
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        if (!compact && !locked) ingestFiles(files);
      }}
    >
      <div className="q-edit-composer" data-dragging={dragging || undefined}>
        <ComposerModeBar
          text={text}
          previewMode={preview}
          onChangeMode={(next) => {
            completion.close();
            setPreview(next);
            if (!next) requestAnimationFrame(() => editor.current?.focus());
          }}
          onFormat={locked ? undefined : (action) => editor.current?.format(action)}
        />
        <div className="q-writing">
          {preview ? (
            <div className="q-preview composer-pane-in">
              <UserMessageContent
                text={value}
                mentions={tokens}
                foldable={false}
                workspaceId={workspaceId}
                workspacePath={completion.workspace?.path}
                onCopy={(v) => void writeClipboardText(v)}
              />
            </div>
          ) : null}
          <ComposerEditor
            ref={editor}
            value={text}
            workspaceId={compact ? undefined : workspaceId}
            tokens={tokens}
            disabled={locked}
            autoFocus
            expanded
            enterKeyHint="enter"
            className={preview ? "is-hidden" : undefined}
            placeholder={t(compact ? "composer.ctx.compactNotePlaceholder" : "composer.input")}
            ariaLabel={t(compact ? "queue.editCompact" : "queue.edit")}
            onChange={(next, mentions) => {
              setText(next);
              setTokens(mentions);
              setError(null);
            }}
            triggerOpen={!!completion.popup}
            onTriggerChange={completion.onTriggerChange}
            {...(!compact && !locked ? { onPasteFiles: ingestFiles } : {})}
            onKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) return false;
              if (completion.onKeyDown(event)) return true;
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                if (pending && !unresolved) void save();
                return true;
              }
              return false;
            }}
          />
        </div>
        {uploads.length ? (
          <DraftMaterials className="q-attachments" count={uploads.length}>
            {uploads.map((mat) => (
              <QueueAttachment
                key={mat.id}
                material={mat}
                workspaceId={workspaceId}
                locked={locked}
                retry={() => void uploadMaterial(mat)}
                remove={() => removeMaterial(mat)}
              />
            ))}
          </DraftMaterials>
        ) : null}
        {completion.popup}
        <div className="queue-edit-footer">
          {!compact && !locked ? (
            <>
              {attachmentInputs}
              <AttachChip
                workspaceId={workspaceId}
                gates={gates}
                materialCount={uploads.length}
                {...pickers}
                insertAt={() => trigger("@")}
                insertSlash={() => trigger("/")}
                insertHash={completion.git ? () => trigger("#") : undefined}
              />
              <button
                className="ibtn"
                data-composer-mention=""
                type="button"
                data-tip={t("composer.mentionBtnTip")}
                aria-label={t("composer.mentionBtn")}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => trigger("@")}
              >
                <Icon name="at" />
              </button>
            </>
          ) : null}
          <div className="sp">
            {pending && !changed && !compact ? (
              <span className="q-edit-schedule">
                <Icon name="clock" cls="xs" />
                <span>
                  {t(
                    latest.afterTurnId !== null
                      ? "queue.subRunning"
                      : running
                        ? "queue.subHeldRunning"
                        : "queue.subHeldIdle",
                  )}
                </span>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="btn ghost"
            disabled={busy}
            onClick={() => {
              if (!dismiss(true)) close();
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={!canSave}
            aria-busy={busy || undefined}
            data-tip={pending && !locked && !preview && shortcut ? t("common.save") : undefined}
            data-kbd={pending && !locked && !preview ? shortcut : undefined}
          >
            {busy ? <span className="spin" /> : null}
            {t(unresolved ? "queue.checkReceipt" : pending || compact ? "common.save" : "queue.putBack")}
          </button>
        </div>
        {dragging ? (
          <div className="q-drop">
            <Icon name="clip" />
            {t("composer.dropHint")}
          </div>
        ) : null}
      </div>
      {!locked && (!pending || changed) ? (
        <div className="q-edit-conflict" role="status">
          <span>{t(pending ? "queue.changed" : "queue.gone")}</span>
          {changed ? (
            <>
              <div className="q-edit-latest">
                <strong>{t("queue.currentText")}</strong>
                <p>
                  <ReferenceText text={latest.text} />
                </p>
                {latest.attachments?.map((att) => (
                  <span key={att.id}>
                    <InlineFileIcon path={att.name} /> <span className="ell">{att.name}</span>
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  // Keep changes made elsewhere to parts of the message we did not edit.
                  if (!textChanged) {
                    setText(latest.text);
                    setTokens(latest.mentions);
                    if (!latest.text.trim()) setPreview(false);
                  }
                  if (!attachmentsChanged)
                    updateMaterials(() => restoredMaterials(latest.attachments ?? [], workspaceId));
                  setBase(latest);
                  setError(null);
                }}
              >
                {t("queue.keepEdit")}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {!live ? (
        <div className="notice" role="status">
          {t("file.offlineSaveHint")}
        </div>
      ) : null}
      {error || failed ? (
        <div className="notice err" role="alert">
          {error ?? failed?.error}
        </div>
      ) : null}
    </form>
  );
}
