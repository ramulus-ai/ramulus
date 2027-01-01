// @vitest-environment happy-dom

import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import type { ItemOf } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider, useConversation } from "../host.tsx";
import { I18nProvider, useT } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { FollowUpQueue } from "./FollowUpQueue.tsx";

const agentId = "a-wiki";
const target = "agent:a-wiki";
const i18n = createI18n("zh-CN");
const $ = (query: string) => document.querySelector<HTMLElement>(query);
const find = (query: string) =>
  waitFor(() => {
    const el = $(query);
    if (!el) throw new Error(`Missing ${query}`);
    return el;
  });
const save = () => $(".queue-edit-footer .primary") as HTMLButtonElement;
const setText = (input: HTMLElement, detail: string) =>
  fireEvent(input, new CustomEvent("ramulus:set-value", { detail }));
const closed = () => waitFor(() => expect($(".queue-editor")).toBeNull());
const pick = (name: string) =>
  fireEvent.change($(".queue-editor input[type=file]:not([accept])")!, {
    target: { files: [new File(["# title"], name, { type: "text/markdown" })] },
  });

async function setup() {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client);
  const commands = vi.spyOn(client, "command");
  const edits = () => commands.mock.calls.filter(([type]) => type === "agent.followUp.edit");
  const entry = () => {
    const item = store.getState().conversations[agentId]?.items.find((i) => i.kind === "follow_up");
    if (!item || item.kind !== "follow_up") throw new Error("Missing queue item");
    return item;
  };
  const dispose = () => {
    store.stop();
    client.dispose();
  };
  onTestFinished(dispose);
  store.start();
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  await store.loadConversation(agentId);
  const ui = createUiStore(null);
  ui.getState().set(() => ({ drafts: { [target]: "另一条草稿" } }));
  const draft = () => ui.getState().drafts[target];
  const files = () => ui.getState().draftMaterials[target];
  function Queue() {
    const api = { host: store, ui, platform: webPlatform(), overlays: useOverlays(), t: useT() } as ShellApi;
    const items = useConversation(agentId)?.items;
    return (
      <ShellContext.Provider value={api}>
        <FollowUpQueue
          agentId={agentId}
          workspaceId="w-main"
          items={items?.filter((i): i is ItemOf<"follow_up"> => i.kind === "follow_up" && i.status === "pending") ?? []}
          running
          readOnly={false}
          canContinue={false}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Queue />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  const queue = async (compact = false) => {
    await act(async () => {
      if (compact) await client.command("agent.compact", { agentId, instructions: "保留接口" });
      else await client.command("agent.send", { agentId, mode: "queue", text: "初稿", mentions: [] });
    });
    await find(".queue-dock .q-edit-btn");
    return entry();
  };
  const open = async (double = false) => {
    if (double) fireEvent.doubleClick(await find(".queue-dock .q-text"));
    else fireEvent.click(await find(".queue-dock .q-edit-btn"));
    return find(".queue-editor .composer-editor");
  };
  return { client, queue, open, draft, files, entry, edits };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("queued message editor", () => {
  it("uses one multiline Markdown editor for short and long messages without borrowing the draft", async () => {
    const { queue, open, draft, edits, entry } = await setup();
    const original = await queue();
    const input = await open(true);
    expect(input.textContent).toContain(original.text);
    const markdown = `## Summary\n\n**Review** ${"long paragraph ".repeat(12).trimEnd()}`;
    setText(input, markdown);
    fireEvent.click($(".queue-editor .rich-seg button:last-child")!);
    expect((await find(".q-preview strong")).textContent).toBe("Review");
    fireEvent.click($(".queue-editor .rich-seg button:first-child")!);
    expect($(".queue-editor .composer-editor")).toBe(input);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await closed();
    expect(edits()).toHaveLength(1);
    expect(edits()[0]?.[1]).toMatchObject({ text: markdown, revision: original.revision, itemId: original.id });
    expect(edits()[0]?.[1]).not.toHaveProperty("attachments");
    expect(entry().text).toBe(markdown);
    const reopened = await open();
    expect(reopened.textContent).toContain("**Review**");
    fireEvent.click($(".queue-edit-footer .ghost")!);
    await closed();
    expect(draft()).toBe("另一条草稿");
  });

  it("preserves linked Agent and file labels across edit, preview, save and reopen", async () => {
    const { queue, open, entry } = await setup();
    await queue();
    const text = "请 [审阅](ramulus://agent/a-wiki) 查看 ramulus://file/w-main/src/App.tsx#L18-L24。";
    setText(await open(), text);
    expect((await find(".queue-editor .is-file .im-lbl")).textContent).toBe("App.tsx:18-24");
    fireEvent.click($(".queue-editor .rich-seg button:last-child")!);
    expect((await find(".q-preview .is-agent .im-lbl")).textContent).toBe("审阅");
    fireEvent.click($(".queue-editor .rich-seg button:first-child")!);
    fireEvent.click(save());
    await closed();
    expect(entry().text).toBe(text);
    expect((await find(".q-text .is-file")).dataset.ramulusHref).toBe("ramulus://file/w-main/src/App.tsx#L18-L24");
    expect($(".q-text .is-agent .logo")).toBeTruthy();
    expect($(".q-text")?.textContent).not.toContain("ramulus://");
    const input = await open();
    expect(input.querySelector(".is-file .rm-ficon")).toBeTruthy();
    expect(input.querySelector(".is-agent .im-lbl")?.textContent).toBe("审阅");
  });

  it("accepts a reference with Enter and keeps the selected token through saving and reopening", async () => {
    const { queue, open, entry, edits } = await setup();
    await queue();
    const input = await open();
    fireEvent.click($(".queue-editor .rich-seg button:last-child")!);
    await find(".q-preview");
    fireEvent.click($(".queue-edit-footer [data-composer-mention]")!);
    await find('.queue-editor .tp-body [role="option"]');
    fireEvent.keyDown(input, { key: "Enter" });
    const token = await find(".queue-editor .inline-material");
    expect(edits()).toHaveLength(0);
    const ref = token.dataset.tokenRef;
    expect(ref).toBeTruthy();
    fireEvent.click(save());
    await closed();
    expect(entry().mentions).toContainEqual(expect.objectContaining({ ref }));
    await open();
    expect($(".queue-editor .inline-material")?.dataset.tokenRef).toBe(ref);
  });

  it("retries a failed upload, saves attachments alone and supports preserving and clearing refs", async () => {
    const { client, queue, open, entry, edits, draft } = await setup();
    const upload = vi.spyOn(client, "uploadAttachment").mockRejectedValueOnce(new Error("Upload failed"));
    await queue();
    const input = await open();
    setText(input, "");
    expect(save().disabled).toBe(true);
    pick("notes.md");
    const retry = await find(".q-attachment[data-status=error] button:not(.q-remove)");
    expect(save().disabled).toBe(true);
    fireEvent.click(retry);
    await find(".q-attachment[data-status=ready]");
    fireEvent.click(save());
    await closed();
    expect(entry().text).toBe("");
    expect(entry().attachments).toMatchObject([{ name: "notes.md" }]);
    const saved = entry().attachments;
    const reopened = await open();
    expect($(".q-attachment")?.textContent).toContain("notes.md");
    setText(reopened, "有附件");
    fireEvent.click(save());
    await closed();
    expect(edits().at(-1)?.[1]).not.toHaveProperty("attachments");
    expect(entry().attachments).toEqual(saved);
    await open();
    fireEvent.click($(".q-attachment .q-remove")!);
    fireEvent.click(save());
    await closed();
    expect(edits().at(-1)?.[1]).toMatchObject({ attachments: [] });
    expect(entry().attachments).toEqual([]);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(draft()).toBe("另一条草稿");
  });

  it("confirms a dirty cancel and never updates the queue or the main input on discard", async () => {
    const { queue, open, draft, files, entry, edits } = await setup();
    await queue();
    const input = await open();
    setText(input, "修改");
    pick("local.md");
    await find(".q-attachment[data-status=ready]");
    fireEvent.click($(".queue-edit-footer .ghost")!);
    fireEvent.click(await screen.findByText("放弃修改"));
    await closed();
    expect(entry().text).toBe("初稿");
    expect(entry().attachments).toBeUndefined();
    expect(edits()).toHaveLength(0);
    expect(draft()).toBe("另一条草稿");
    expect(files()).toBeUndefined();
  });

  it("requires review on a competing edit and keeps the other writer's attachment on text-only changes", async () => {
    const { queue, open, entry, client, edits } = await setup();
    const { id: itemId, revision } = await queue();
    const input = await open();
    setText(input, "本地修改");
    const remote = await client.uploadAttachment!("w-main", {
      kind: "file",
      name: "remote.md",
      mime: "text/markdown",
      data: new Blob(["remote"]),
    });
    await act(async () => {
      await client.command("agent.followUp.edit", {
        agentId,
        itemId,
        revision,
        text: "远端修改",
        mentions: [],
        attachments: [remote],
      });
    });
    expect((await find(".q-edit-latest")).textContent).toContain("remote.md");
    expect(save().disabled).toBe(true);
    const nextRevision = entry().revision;
    fireEvent.click($(".q-edit-conflict button")!);
    expect($(".q-attachment")?.textContent).toContain("remote.md");
    fireEvent.click(save());
    await closed();
    expect(edits().at(-1)?.[1]).toMatchObject({ revision: nextRevision, text: "本地修改" });
    expect(edits().at(-1)?.[1]).not.toHaveProperty("attachments");
    expect(entry().attachments).toEqual([remote]);
  });

  it("recovers a departed entry only by explicit choice and appends it to the existing draft", async () => {
    const { queue, open, draft, files, edits, client } = await setup();
    const { id: itemId } = await queue();
    const input = await open();
    setText(input, "改成这样");
    pick("recover.md");
    await find(".q-attachment[data-status=ready]");
    await act(async () => {
      await client.command("agent.followUp.withdraw", { agentId, itemId });
    });
    await find(".q-edit-conflict");
    expect(save().textContent).toBe("放回输入框");
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(draft()).toBe("另一条草稿");
    fireEvent.click(save());
    await closed();
    expect(draft()).toContain("另一条草稿");
    expect(draft()).toContain("改成这样");
    expect(files()).toMatchObject([{ name: "recover.md", status: "ready" }]);
    expect(edits()).toHaveLength(0);
  });

  it("rechecks the same command and payload after an unknown outcome", async () => {
    const { queue, open, edits, client, entry } = await setup();
    await queue();
    const input = await open();
    setText(input, "需要回执");
    vi.mocked(client.command).mockRejectedValueOnce(new CommandOutcomeUnknownError("edit", new Error("lost")));
    fireEvent.click(save());
    await waitFor(() => expect(save().textContent).toBe("检查回执"));
    fireEvent.click(save());
    await closed();
    expect(edits()).toHaveLength(2);
    expect(edits()[1]).toEqual(edits()[0]);
    expect(entry().text).toBe("需要回执");
  });

  it("lets a compact note be cleared, without exposing file or reference controls", async () => {
    const { queue, open, entry, edits } = await setup();
    await queue(true);
    await waitFor(() => expect(entry().action).toBe("compact"));
    const input = await open();
    expect($(".queue-editor input[type=file]")).toBeNull();
    expect($(".queue-editor [data-composer-mention]")).toBeNull();
    setText(input, "");
    fireEvent.click(save());
    await closed();
    expect(edits()[0]?.[1]).toMatchObject({ text: "", mentions: [] });
    expect(edits()[0]?.[1]).not.toHaveProperty("attachments");
  });
});
