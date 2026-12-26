// @vitest-environment happy-dom
import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { CodeBlock } from "./rich/CodeBlock.tsx";

afterEach(cleanup);

async function openChat(client: ReturnType<typeof createFixtureClient>) {
  const store = createHostStore(client);
  const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
  const input = (await screen.findByRole("textbox", { name: "消息输入" })) as HTMLElement & { editor: Editor };
  const composer = input.closest<HTMLElement>(".composer")!;
  const set = (detail: string) => fireEvent(input, new CustomEvent("ramulus:set-value", { detail }));
  return {
    store,
    composer,
    input,
    set,
    close() {
      view.unmount();
      store.stop();
      client.dispose();
    },
  };
}

describe("Conversation input safeguards", () => {
  it("only marks confirmed clipboard writes as copied", async () => {
    const write = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const view = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <CodeBlock code="echo hello" onCopy={write} />
      </I18nProvider>,
    );
    const button = view.container.querySelector(".copy-btn")!;
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.hasAttribute("data-copied")).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.getAttribute("data-copied")).toBe("true");
  });

  it("removes only the chosen context trigger and keeps subsequent paragraphs", async () => {
    const chat = await openChat(createFixtureClient({ script: false, latencyMs: 0 }));
    try {
      const { input, composer, set } = chat;
      set("/ctx Keep this draft\nSecond line");
      act(() => {
        input.editor.commands.setTextSelection(5);
      });
      await waitFor(() => expect(composer.querySelector(".trigger-pop [role=option]")).toBeTruthy());
      const option = Array.from(composer.querySelectorAll("[role=option]")).find((row) =>
        row.textContent?.includes("context"),
      );
      expect(option).toBeTruthy();
      fireEvent.click(option!);
      await waitFor(() => expect(input.editor.getText({ blockSeparator: "\n" })).toBe("Keep this draft\nSecond line"));
      expect(input.editor.state.selection.from).toBe(1);
    } finally {
      chat.close();
    }
  });

  it("resends only the selected steer’s attachments and mentions", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const read = client.conversation.bind(client);
    client.conversation = async (id, options) => {
      const page = await read(id, options);
      if (id !== "a-wiki") return page;
      const original = page.items.find((item) => item.turnId === "a-wiki-t1" && item.order === 0);
      if (original?.kind !== "user_message" || !original.attachments?.[0]) return page;
      const steer = {
        ...original,
        id: "steer-b",
        order: 100,
        text: "Use @B.md",
        mentions: [{ kind: "file" as const, ref: "B.md", label: "B.md" }],
        attachments: [{ ...original.attachments[0], id: "image-b", name: "B.svg" }],
      };
      return { ...page, items: [...page.items, steer] };
    };
    const chat = await openChat(client);
    try {
      const commands = vi.spyOn(client, "command");
      const row = () => document.querySelector<HTMLElement>('[data-msg-entry-id="steer-b"]');
      await waitFor(() => expect(row()).toBeTruthy());
      fireEvent.click(within(row()!).getByRole("button", { name: "编辑并重发" }));
      fireEvent.click(within(row()!).getByRole("button", { name: "保存并重发" }));
      await waitFor(() =>
        expect(commands).toHaveBeenCalledWith(
          "agent.create",
          expect.objectContaining({
            attachments: [expect.objectContaining({ id: "image-b" })],
            mentions: [expect.objectContaining({ ref: "B.md" })],
          }),
          expect.any(String),
        ),
      );
    } finally {
      chat.close();
    }
  });

  it("queries the same receipt after an uncertain queue withdrawal without submitting again", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const original = client.command.bind(client);
    const withdrawals: string[] = [];
    client.command = ((type, input, id) => {
      if (type !== "agent.followUp.withdraw") return original(type, input, id);
      withdrawals.push(id!);
      throw new CommandOutcomeUnknownError(id!, new Error("Interrupted"));
    }) as typeof client.command;
    const lookup = vi.fn<NonNullable<typeof client.getReceipt>>().mockResolvedValue(null);
    client.getReceipt = lookup;
    const chat = await openChat(client);
    try {
      chat.set("Queue a message");
      await waitFor(() => expect(chat.composer.querySelector(".send-alt[data-how='queue']")).toBeTruthy());
      fireEvent.click(chat.composer.querySelector(".send-alt[data-how='queue']")!);
      await waitFor(() => expect(document.querySelector(".q-withdraw-btn:not(:disabled)")).toBeTruthy());
      fireEvent.click(document.querySelector(".q-withdraw-btn")!);
      fireEvent.click(await screen.findByText("检查回执"));
      expect(await screen.findByText("尚未找到原请求回执。")).toBeTruthy();
      lookup.mockRejectedValueOnce(new Error("Lookup interrupted"));
      fireEvent.click(screen.getByText("检查回执"));
      await waitFor(() => expect(screen.queryByText("尚未找到原请求回执。")).toBeNull());
      lookup.mockResolvedValueOnce({
        commandId: withdrawals[0]!,
        status: "accepted",
        at: Date.now(),
        error: null,
        result: null,
      });
      fireEvent.click(screen.getByText("检查回执"));
      await waitFor(() => expect(screen.queryByText("检查回执")).toBeNull());
      expect(withdrawals).toHaveLength(1);
      expect(lookup.mock.calls.map(([id]) => id)).toEqual(Array(3).fill(withdrawals[0]));
    } finally {
      chat.close();
    }
  });

  it("does not claim a rejected model change succeeded", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const chat = await openChat(client);
    try {
      const command = client.command.bind(client);
      client.command = ((type, input, id) =>
        type === "agent.configure"
          ? Promise.resolve({
              commandId: id!,
              status: "rejected",
              at: Date.now(),
              result: null,
              error: { code: "busy", message: "Model rejected" },
            })
          : command(type, input, id)) as typeof client.command;
      chat.set("/model gpt-5");
      await waitFor(() => expect(chat.composer.getAttribute("data-armed-command")).toBe("model"));
      fireEvent.click(chat.composer.querySelector(".send")!);
      await waitFor(() =>
        expect(chat.composer.querySelector(".blocked-note.err")?.textContent).toContain("Model rejected"),
      );
      expect(document.body.textContent).not.toContain("已切换模型为");
    } finally {
      chat.close();
    }
  });

  it("does not automatically loop on a failed Git candidate lookup", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const chat = await openChat(client);
    try {
      const changes = vi.spyOn(chat.store, "loadWorkspaceChanges");
      vi.spyOn(client, "workspaceChanges").mockRejectedValueOnce(new Error("Git unavailable"));
      chat.set("#");
      const retry = await within(chat.composer).findByText("重试");
      expect(chat.composer.textContent).not.toContain("当前工作区没有 Git 变更");
      chat.set("#wiki");
      await waitFor(() => expect(chat.composer.querySelector(".trigger-pop .link-btn")).toBeTruthy());
      expect(changes).toHaveBeenCalledTimes(1);
      fireEvent.click(retry);
      await waitFor(() => expect(changes).toHaveBeenCalledTimes(2));
    } finally {
      chat.close();
    }
  });
});
