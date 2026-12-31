import { describe, expect, it } from "vitest";
import { decideLiveSpeech, LIVE_INPUT_LIMIT } from "./live-speech.ts";

const preview = (text: string, previous?: string) =>
  decideLiveSpeech({ phase: "preview", mode: "act", text, previous });
const final = (text: string, accepted?: string) => decideLiveSpeech({ phase: "final", mode: "act", text, accepted });

describe("Standard Live speech decisions", () => {
  it.each([
    "往下滚",
    "向上滑动",
    "下 滑",
    "下一页",
    "请帮我打开设置",
    "点一下菜单",
    "滚到顶部",
    "返回",
    "这里是什么？",
    "设置在哪里",
    "what is this?",
    "where is the menu",
    "Scroll up",
    "open settings",
    "Please click the menu icon",
    "go back",
    "next page",
  ])("admits a complete short command before the final: %s", (text) => {
    expect(preview(text)).toMatchObject({ action: "submit", text, interrupt: false, delayMs: expect.any(Number) });
    expect(preview(text).delayMs).toBeLessThan(100);
  });

  it.each([
    "",
    "嗯",
    "请帮我",
    "打开",
    "点",
    "往下滚然后",
    "scroll",
    "open the",
    "scroll up and",
    "打开菜单然后点删除",
    "请点击确认",
    "发给他们",
    "按下回车",
    "清空回收站",
    "点击支付",
    "购入股票",
    "delete all files in the folder",
    "open settings and reset everything",
    "send the message now",
    "click the first button",
    "type the password",
    "press enter",
    "confirm the payment",
    "submit",
  ])("does not provisionally dispatch incomplete or unbounded Act requests: %s", (text) => {
    expect(preview(text).action).toBe("wait");
  });

  it("holds explicit Act clicks for the final even when revising a scroll", () => {
    expect(preview("请点击设置按钮")).toMatchObject({ action: "wait", interrupt: false });
    expect(preview("往下滚，不对，点击帮助", "往下滚")).toMatchObject({ action: "wait", interrupt: true });
    expect(final("往下滚，不对，点击帮助", "往下滚")).toMatchObject({
      action: "submit",
      interrupt: true,
      text: "点击帮助",
    });
    expect(decideLiveSpeech({ phase: "preview", mode: "guide", text: "点击设置" }).action).toBe("submit");
  });

  it("limits positional clicks to Guide and waits for the final on an unknown mode", () => {
    for (const text of ["点左边那个", "click the right button"]) {
      expect(decideLiveSpeech({ text, phase: "preview", mode: "guide" }).action).toBe("submit");
      expect(decideLiveSpeech({ text, phase: "preview" }).action).toBe("wait");
      expect(preview(text).action).toBe("wait");
      expect(final(text)).toMatchObject({ action: "submit", text, delayMs: 0 });
    }
    expect(decideLiveSpeech({ text: "点击删除", phase: "preview", mode: "guide" }).action).toBe("wait");
  });

  it.each([
    "停",
    "暂停",
    "等一下",
    "别点",
    "不用了",
    "不要继续",
    "不对",
    "算了",
    "不要打开设置",
    "不要改成向上滚",
    "别换成打开设置",
    "No.",
    "No thanks!",
    "don't actually scroll up",
    "向下滚，停",
    "stop",
    "wait",
    "No!",
    "pause",
    "don't click it",
    "do not open settings",
    "cancel",
    "never mind",
    "open settings, no, stop clicking",
  ])("immediately freezes work on %s without starting a new task", (text) => {
    for (const phase of ["preview", "final"] as const)
      expect(decideLiveSpeech({ phase, text })).toMatchObject({ interrupt: true, action: "stop", delayMs: 0 });
  });

  it.each([
    ["向下滚", "向上滚", "向上滚"],
    ["打开设置", "返回", "返回"],
    ["向下滚", "向下滚，不对，向上滚", "向上滚"],
    ["向下滚", "别向下滚，改成向上滚", "向上滚"],
    ["open settings", "open settings\nno, go back", "go back"],
    ["scroll down", "Actually scroll up", "scroll up"],
    ["scroll down", "go back instead", "go back"],
    ["scroll down", "don't scroll down, scroll up", "scroll up"],
  ])("supersedes %s with %s immediately", (previous, text, replacement) => {
    for (const phase of ["preview", "final"] as const)
      expect(decideLiveSpeech({ phase, text, previous })).toEqual({
        action: "submit",
        text: replacement,
        interrupt: true,
        delayMs: 0,
      });
  });

  it.each([
    ["请往下滚", "请往下滚动一"],
    ["请往下滚", "请往下滚动一点"],
    ["往下滚动一下", "往下滚动一点"],
    ["往下滚动一下", "往下滚动一"],
    ["请往下滚动一下", "请往下"],
    ["请往下滚动一下", "往下"],
    ["向左滑", "向左滑动一"],
    ["打开设置", "打开设"],
    ["Scroll down", "scroll d"],
    ["open the menu", "open the"],
  ])("keeps the receipt of %s through an unstable interim %s", (previous, text) => {
    for (const accepted of [undefined, previous]) {
      expect(decideLiveSpeech({ phase: "preview", text, previous, accepted })).toMatchObject({
        action: "wait",
        interrupt: false,
      });
    }
  });

  it("never derives a new action from a homophone in a short scroll preview", () => {
    for (const text of ["请网上", "请网上滚动", "网上滚动一", "请网上滚动音", "请网上滚动一下"]) {
      expect(preview(text)).toMatchObject({ action: "wait", interrupt: false });
      expect(preview(text, "请往上滚")).toMatchObject({ action: "wait", interrupt: false });
      expect(final(text, "请往上滚")).toMatchObject({ action: "submit", text, interrupt: true });
    }
    for (const text of [
      "请网下滚动",
      "网上滚动一页",
      "网上滚动一下不对",
      "改成网上滚动",
      "网上滚动然后删除",
      "别网上滚动",
    ])
      expect(preview(text, "请往上滚")).toMatchObject({ interrupt: true });
    expect(preview("网上滚动", "往上滚一页").interrupt).toBe(true);
    expect(preview("网上滚动", "往上滑").interrupt).toBe(true);
    expect(preview("网上滚动", "打开设置").interrupt).toBe(true);
  });

  it("treats a confirmed 一点 as a distance change and interrupts immediately for explicit changes", () => {
    const previous = "请往下滚";
    expect(final("请往下滚动一点", previous)).toMatchObject({ action: "submit", interrupt: true, delayMs: 0 });
    for (const text of ["请往下滚动一页", "请往下滚动一点点", "请往上滚动一点", "不对，往下滚动一点"])
      expect(preview(text, previous)).toMatchObject({ action: "submit", interrupt: true, delayMs: 0 });
    expect(preview("往下滚动一点", "往下滚动一屏")).toMatchObject({ action: "submit", interrupt: true });
    expect(preview("请往下滚动一下不对", previous)).toMatchObject({ action: "stop", interrupt: true });
    for (const text of ["请往下滚动一下不对往下", "请往上", "请往上滚动一", "请往下滚动然后删除"])
      expect(preview(text, previous)).toMatchObject({ action: "wait", interrupt: true });
  });

  it.each([
    ["请往下滚", "请往下滚动一下不对往上", "往上滚"],
    ["请往下滚动一下", "向 下 滚，改成，向 上", "向上滚"],
    ["往上滑", "往上滑动一下，说错了，朝下", "朝下滑"],
    ["往左划", "往左划，不对，往右", "往右划"],
    ["往下滚", "往 下 滚，不 对，往 上", "往上滚"],
    ["往上滑", "往上滑说 错 了向 下", "向下滑"],
    ["往左划", "往左划，换 成，往右", "往右划"],
    ["往下滚", "往下滚改　为往 上", "往上滚"],
    ["往下滚", "往下滚改 成向 上", "向上滚"],
  ])("resolves the spoken reversal of %s as soon as its direction is clear", (firstPreview, text, expected) => {
    const input = { mode: "act", firstPreview, text } as const;
    expect(decideLiveSpeech({ ...input, phase: "preview" })).toEqual({
      action: "submit",
      text: expected,
      interrupt: true,
      delayMs: 0,
    });
    for (const final of [text, text + expected.slice(-1)]) {
      expect(
        decideLiveSpeech({ ...input, phase: "final", text: final, previous: expected, accepted: expected }).action,
      ).toBe("duplicate");
    }
  });

  it.each([
    ["往下滚", "不对往上"],
    ["往下滚", "往下滚，不对，往左"],
    ["往下滚", "往下滚，不对，往下"],
    ["往下滚", "往下滚，不对，往上看"],
    ["往下滚", "往下滚，不对，别往上"],
    ["往下滚", "往下滚，不对，往上，"],
    ["往下滚一页", "往下滚一页，不对，往上"],
    ["请往下滚", "听写往下滚不对往上"],
    ["打开菜单", "往下滚不对往上"],
  ])("never guesses a scroll after %s with ambiguous speech %s", (firstPreview, text) => {
    expect(decideLiveSpeech({ mode: "act", firstPreview, text, phase: "preview" }).action).not.toBe("submit");
  });

  it("keeps only an equivalent revised clause through changes to the spacing of a correction", () => {
    const input = {
      mode: "act",
      firstPreview: "往下滚",
      previous: "往上滚",
      previousTranscript: "往下滚不对往上",
      accepted: "往上滚",
    } as const;
    const preview = (text: string) => decideLiveSpeech({ ...input, text, phase: "preview" });
    expect(preview("往 下 滚，不 对，往")).toMatchObject({ action: "wait", interrupt: false });
    expect(preview("往下滚，不 对，往上滚动一")).toMatchObject({ action: "wait", interrupt: false });
    expect(preview("往下滚，不 对，不 对，往")).toMatchObject({ interrupt: true });
    expect(preview("往下滚，不 对，改 成，往")).toMatchObject({ interrupt: true });
    expect(preview("往下滚，不 对，别 往 上")).toMatchObject({ action: "stop", interrupt: true });
    expect(preview("往下滚 不 对")).toMatchObject({ action: "stop", interrupt: true });
    expect(preview("往下滚 不\n对 往上").action).not.toBe("submit");
    expect(decideLiveSpeech({ ...input, text: "往下滚 不 对 往 上 滚 动 一 下。", phase: "final" })).toMatchObject({
      action: "duplicate",
      interrupt: false,
    });
  });

  it("freezes on an unfinished correction or a destructive extension without executing either", () => {
    for (const text of ["Actually", "改成", "open settings and delete everything", "点击删除"])
      expect(preview(text, "open settings")).toMatchObject({ interrupt: true, action: "wait", delayMs: 0 });
    expect(final("删除这个文件")).toMatchObject({ action: "submit", text: "删除这个文件" });
    expect(final("Where is the stop button?")).toMatchObject({ action: "submit", interrupt: false });
    expect(final("Where is the cancel button?")).toMatchObject({ action: "submit", interrupt: false });
  });

  it("only suppresses a formatting variant after acceptance of the current revision", () => {
    expect(final("向 下 滚。", "向下滚")).toMatchObject({ action: "duplicate", interrupt: false });
    expect(final("  SCROLL   Down! ", "scroll down")).toMatchObject({ action: "duplicate", interrupt: false });
    expect(preview("向下滚", "向下滚")).toMatchObject({ action: "wait", interrupt: false });
    expect(decideLiveSpeech({ phase: "final", text: "向下滚", previous: "向下滚" }).action).toBe("submit");
    expect(decideLiveSpeech({ phase: "final", text: "向下滚", previous: "向上滚", accepted: "向下滚" })).toMatchObject({
      action: "submit",
      interrupt: true,
    });
    expect(final("向上滚", "向下滚")).toMatchObject({ action: "submit", interrupt: true });
    expect(final("scroll down", "scroll down 2")).toMatchObject({ action: "submit", interrupt: true });
  });

  it.each([
    ["请往下滚动一下", "请往下滚动一下吧"],
    ["往下滚动", "往下滚动一下"],
    ["往下滚", "请往下滚动一下吧"],
    ["往下滚", "向下滚动一下"],
    ["请你帮我朝上滑动", "上 滑 一下"],
    ["向左滑", "向左滑动一下"],
    ["往下滚动", "请 往下滚动 一下吧。"],
    ["请往上滑动一下吧", "往上滑动"],
    ["往下滚动一页", "请往下滚动一页吧"],
    ["scroll down", "Please scroll down."],
  ])("matches equivalent scroll requests %s and %s without rewriting the command", (previous, text) => {
    expect(preview(text)).toMatchObject({ action: "submit", text });
    expect(preview(text, previous)).toMatchObject({ action: "wait", interrupt: false });
    expect(decideLiveSpeech({ phase: "final", text, previous })).toMatchObject({
      action: "submit",
      text,
      interrupt: false,
    });
    for (const phase of ["preview", "final"] as const)
      expect(decideLiveSpeech({ phase, text, previous, accepted: previous })).toMatchObject({
        action: "duplicate",
        interrupt: false,
      });
  });

  it.each([
    ["往下滚动", "请往上滚动一下吧"],
    ["往下滚动一下", "往下滚动一点"],
    ["往下滚动一下", "往下滚动一页"],
    ["往下滚动一行", "往下滚动一屏"],
    ["往下滚动一下", "往下滚动两次"],
    ["往下滚动一下", "再往下滚动一下"],
    ["scroll down", "scroll down a little"],
    ["打开设置", "请打开设置吧"],
    ["输入往下滚动", "输入往下滚动一下"],
    ["往下滚动", "输入请往下滚动一下吧"],
    ["type scroll down", "type scroll down please"],
  ])("does not collapse %s and %s", (previous, text) => {
    expect(final(text, previous)).toMatchObject({ action: "submit", text, interrupt: true });
  });

  it.each([
    "请帮我输入不对，往下滚动一下吧",
    "请 帮 我 输 入 往 下 滚 不 对 往 上 滚",
    "键入不要滚动",
    "输入停，向上滑动",
    "把标题改成点击设置",
    "请把按钮文字改为往下滚动",
    "将说明换成不对，往上滚",
    "把 标 题 改 成 点 击 设 置",
    "please type no, scroll down",
    "write don't click it",
    "type actually open settings",
  ])("keeps correction and stop words inside dictation: %s", (text) => {
    expect(preview(text)).toMatchObject({ action: "wait", text, interrupt: false });
    expect(final(text)).toMatchObject({ action: "submit", text, interrupt: false });
    expect(preview(text, "scroll up")).toMatchObject({ action: "wait", interrupt: true });
  });

  it("never truncates an instruction or executes a prefix that fits", () => {
    const text = "向下滚".padEnd(LIVE_INPUT_LIMIT + 1, "字");
    expect(final(text)).toMatchObject({ action: "wait", interrupt: true, text });
    expect(preview(text).action).toBe("wait");
  });
});
