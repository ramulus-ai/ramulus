import { Editor } from "@tiptap/core";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon, type IconName } from "../../icons.tsx";
import { extensions, readDocument } from "./document.ts";
import "./editor.css";

export interface Entry {
  x: number;
  y: number;
  scroll: number;
  touch: boolean;
}
export default function MarkdownEditor({
  entry,
  value,
  onChange,
  onExit,
  onComposition,
}: {
  entry: Entry;
  value: string;
  onChange: (s: string) => void;
  onExit: (top: number) => void;
  onComposition: (busy: boolean) => void;
}) {
  const t = useT();
  const root = useRef<HTMLFieldSetElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor>();
  const [panel, setPanel] = useState<"" | "insert" | "link" | "image">("");
  const [address, setAddress] = useState("");
  const [parked, park] = useState(false);
  const [touch, setTouch] = useState(entry.touch || window.innerWidth < 720);
  const [, refresh] = useState(0);
  const last = useRef(value);
  const composing = useRef(false);
  const callbacks = useRef({ onChange, onExit, onComposition });
  callbacks.current = { onChange, onExit, onComposition };
  const exit = useCallback(() => callbacks.current.onExit(mount.current?.parentElement?.scrollTop ?? 0), []);
  useLayoutEffect(() => {
    const el = mount.current;
    if (!el) return;
    const session = readDocument(last.current);
    const view = new Editor({
      element: el,
      extensions,
      content: session.content,
      enableContentCheck: true,
      editorProps: {
        attributes: { class: "doc-content-body", spellcheck: "true" },
        handleDOMEvents: {
          compositionstart: () => {
            composing.current = true;
            callbacks.current.onComposition(true);
            return false;
          },
          compositionend: () => {
            composing.current = false;
            callbacks.current.onComposition(false);
            return false;
          },
        },
      },
      onUpdate: ({ editor }) => {
        last.current = session.write(editor.state.doc);
        callbacks.current.onChange(last.current);
      },
      onTransaction: () => refresh((n) => n + 1),
    });
    session.bind(view.state.doc);
    setEditor(view);
    if (el.parentElement) el.parentElement.scrollTop = entry.scroll;
    const pos = view.view.posAtCoords({ left: entry.x, top: entry.y })?.pos;
    view.commands.setTextSelection(pos ?? view.state.doc.content.size);
    view.view.focus();
    const viewport = window.visualViewport;
    function adjust() {
      const surface = root.current;
      if (!surface || !viewport) return;
      const bottom = surface.getBoundingClientRect().bottom;
      const inset = Math.max(0, bottom - viewport.height - viewport.offsetTop);
      surface.style.setProperty("--md-inset", `${inset}px`);
      if (view.isFocused && !view.isDestroyed) view.view.dispatch(view.state.tr.scrollIntoView());
    }
    viewport?.addEventListener("resize", adjust);
    viewport?.addEventListener("scroll", adjust);
    adjust();
    function outside(e: Event) {
      if (e.target instanceof window.Node && !root.current?.contains(e.target) && !composing.current) exit();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      viewport?.removeEventListener("resize", adjust);
      viewport?.removeEventListener("scroll", adjust);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      view.destroy();
      callbacks.current.onComposition(false);
    };
  }, [entry, exit]);
  useLayoutEffect(() => {
    if (value !== last.current) exit();
  }, [value, exit]);
  function button(
    label: string,
    child: IconName | "B" | "I" | "S" | "H" | "1." | "☑",
    run: () => unknown,
    active = false,
    disabled = false,
  ) {
    return (
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={() => {
          setPanel("");
          run();
        }}
      >
        {child === "B" ? (
          <b>B</b>
        ) : child === "I" ? (
          <i>I</i>
        ) : child === "S" ? (
          <s>S</s>
        ) : child === "H" || child === "1." || child === "☑" ? (
          child
        ) : (
          <Icon name={child} />
        )}
      </button>
    );
  }
  const chain = () => {
    if (!editor) throw new Error("Missing editor");
    if (parked) return editor.chain();
    return editor.chain().focus(undefined, { scrollIntoView: false });
  };
  const menu = (name: typeof panel) => {
    setAddress(name === "link" ? (editor?.getAttributes("link").href ?? "") : "");
    setPanel(panel === name ? "" : name);
  };
  const level = Number(editor?.getAttributes("heading").level ?? 0);
  const valid = /^(https?:\/\/|mailto:|#|\.{0,2}\/|[\w-]+[./])[^\s]+$/i.test(address);
  useLayoutEffect(() => {
    if (!editor || touch) return;
    const surface = root.current;
    const controls = surface?.querySelector<HTMLElement>(".md-controls");
    if (!surface || !controls) return;
    const parent = surface,
      bar = controls;
    function place() {
      if (!editor || editor.isDestroyed) return;
      const box = parent.getBoundingClientRect();
      const selected = !editor.state.selection.empty && !panel;
      if (!selected) {
        bar.style.removeProperty("bottom");
        return;
      }
      const rect = editor.view.coordsAtPos(editor.state.selection.from);
      const below = rect.top - box.top < bar.offsetHeight + 16;
      const y = below ? rect.bottom + 8 : rect.top - bar.offsetHeight - 8;
      bar.style.bottom = `${Math.max(8, Math.min(box.height - bar.offsetHeight - 8, box.bottom - y - bar.offsetHeight))}px`;
    }
    place();
    editor.on("selectionUpdate", place);
    parent.addEventListener("scroll", place, true);
    return () => {
      editor.off("selectionUpdate", place);
      parent.removeEventListener("scroll", place, true);
      bar.style.removeProperty("bottom");
    };
  }, [editor, touch, panel]);
  const toolbar = editor && (
    <>
      {button(t("composer.fmtBold"), "B", () => chain().toggleBold().run(), editor.isActive("bold"))}
      {button(t("md.italic"), "I", () => chain().toggleItalic().run(), editor.isActive("italic"))}
      {button(t("md.strike"), "S", () => chain().toggleStrike().run(), editor.isActive("strike"))}
      {button(
        t("md.heading"),
        "H",
        () =>
          level >= 3
            ? chain().setParagraph().run()
            : chain()
                .setHeading({ level: (level + 1) as 1 | 2 | 3 })
                .run(),
        level > 0,
      )}
      {button(t("composer.fmtList"), "list", () => chain().toggleBulletList().run(), editor.isActive("bulletList"))}
      {button(t("md.tasks"), "☑", () => chain().toggleTaskList().run(), editor.isActive("taskList"))}
      {button(t("composer.fmtCode"), "code", () => chain().toggleCode().run(), editor.isActive("code"))}
      {button(t("md.link"), "link", () => menu("link"), panel === "link" || editor.isActive("link"))}
      {button(t("md.ordered"), "1.", () => chain().toggleOrderedList().run(), editor.isActive("orderedList"))}
      {button(t("composer.fmtQuote"), "quote", () => chain().toggleBlockquote().run(), editor.isActive("blockquote"))}
      {button(t("composer.fmtFence"), "article", () => chain().toggleCodeBlock().run(), editor.isActive("codeBlock"))}
      {button(t("md.image"), "image", () => menu("image"), panel === "image" || editor.isActive("image"))}
      {button(t("common.undo"), "undo", () => chain().undo().run(), false, !editor.can().undo())}
      {button(t("md.redo"), "redo", () => chain().redo().run(), false, !editor.can().redo())}
    </>
  );
  const slash = editor?.isActive("paragraph") && editor.state.selection.$from.parent.textContent === "/";
  const insert = panel === "insert" || (!panel && slash && !composing.current);
  function prepare() {
    const c = chain();
    if (editor && slash)
      c.deleteRange({ from: editor.state.selection.$from.start(), to: editor.state.selection.$from.end() });
    setPanel("");
    return c;
  }
  return (
    <fieldset
      aria-label={t("md.document")}
      className="preview-body doc-viewer md-editor"
      ref={root}
      data-touch={touch}
      onKeyDown={(e) => {
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (panel) {
            setPanel("");
            editor?.commands.focus();
          } else exit();
        }
      }}
    >
      <div
        className="preview-scroll doc-scroll"
        onPointerDown={(e) => {
          park(false);
          setTouch(innerWidth < 720 || e.pointerType !== "mouse" || matchMedia("(pointer:coarse)").matches);
          setPanel("");
        }}
      >
        <div className="fv-md prose preview-document" ref={mount} />
      </div>
      {editor && (
        <div className="md-controls">
          {insert ? (
            <div className="md-options">
              <button type="button" onClick={() => prepare().toggleHeading({ level: 2 }).run()}>
                {t("md.heading")}
              </button>
              <button type="button" onClick={() => prepare().toggleTaskList().run()}>
                {t("md.tasks")}
              </button>
              <button type="button" onClick={() => prepare().toggleCodeBlock().run()}>
                {t("composer.fmtFence")}
              </button>
              <button type="button" onClick={() => prepare().insertTable({ rows: 3, cols: 3 }).run()}>
                {t("md.table")}
              </button>
              {editor.isActive("table") && (
                <>
                  <button type="button" onClick={() => prepare().addRowAfter().run()}>
                    {t("md.row")}
                  </button>
                  <button type="button" onClick={() => prepare().addColumnAfter().run()}>
                    {t("md.column")}
                  </button>
                  <button type="button" onClick={() => prepare().deleteRow().run()}>
                    {t("md.removeRow")}
                  </button>
                  <button type="button" onClick={() => prepare().deleteColumn().run()}>
                    {t("md.removeColumn")}
                  </button>
                </>
              )}
            </div>
          ) : (
            panel && (
              <form
                className="md-options"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!valid) return;
                  if (panel === "image")
                    prepare()
                      .setImage({ src: address, alt: address.split("/").at(-1) ?? "" })
                      .run();
                  else if (editor.state.selection.empty && !editor.isActive("link"))
                    prepare()
                      .insertContent({
                        type: "text",
                        text: address,
                        marks: [{ type: "link", attrs: { href: address } }],
                      })
                      .run();
                  else chain().extendMarkRange("link").setLink({ href: address }).run();
                  setPanel("");
                }}
              >
                <input
                  className="input"
                  aria-label={t("md.address")}
                  placeholder={t("md.address")}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
                <button type="submit" disabled={!valid}>
                  {t("common.confirm")}
                </button>
                {panel === "link" && editor.isActive("link") && (
                  <button
                    type="button"
                    onClick={() => {
                      chain().extendMarkRange("link").unsetLink().run();
                      setPanel("");
                    }}
                  >
                    {t("md.unlink")}
                  </button>
                )}
                {button(t("common.cancel"), "x", () => editor.commands.focus())}
              </form>
            )
          )}
          <div
            className="md-bar"
            role="toolbar"
            aria-label={t("composer.fmtToolbar")}
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="md-format">{toolbar}</div>
            {button(t("md.insert"), "plus", () => menu("insert"), insert)}
            {touch &&
              button(
                t("md.keyboard"),
                "keyboard",
                () => {
                  if (parked) editor.view.focus();
                  else editor.commands.blur();
                  park(!parked);
                },
                parked,
              )}
            {button(t("common.close"), "check", exit)}
          </div>
        </div>
      )}
    </fieldset>
  );
}
