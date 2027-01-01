import { describe, expect, it } from "vitest";
import {
  buildTerminalRehydrateSequences,
  chunkTerminalData,
  createDefaultTerminalModes,
  stripTerminalDeviceQueries,
  TERMINAL_MODE_RESET_PREFIX,
  TerminalModeTracker,
  TerminalScrollback,
  terminalPlainText,
} from "./pty-vt-state.ts";

describe("pty-vt-state", () => {
  it("reads Windows PSReadLine redraws, completed lines and Unicode as plain text", () => {
    expect(terminalPlainText("PS> W\x1b[1DWr\x1b[5GWri\x1b[1;5HWrite-Host 测试💡\r\nOK\r\n")).toBe(
      "PS> Write-Host 测试💡\nOK\n",
    );
    expect(terminalPlainText("12345\x1b[3D\x1b[Kx\r\nprogress\rDone\n💡\b好")).toBe("12x\nDone\n好");
    expect(terminalPlainText("\x1b]0;title\x07\x1b[31mHi\x1b[0m\x1b[999999999G!\x1b[")).toBe("Hi!");
    expect(terminalPlainText("\x1b[2;1HOld\x1b[2;1HNew\x1b[3;1Hok\x1b]unfinished")).toBe("New\nok");
  });
  it("strips DA1/DA2/DSR/DECRQM/OSC/DCS queries while preserving normal ANSI & OSC titles", () => {
    const input = [
      "\x1b]0;vim main.ts\x07",
      "\x1b[32mhello\x1b[0m",
      "\x1b[c",
      "\x1b[0c",
      "\x1b[>0c",
      "\x1b[6n",
      "\x1b[?6n",
      "\x1b[?2004$p",
      "\x1b[>0q",
      "\x1b[?u",
      "\x1b[18t",
      "\x1b]10;?\x07",
      "\x1b]11;?\x1b\\",
      "\x1b]4;1;?\x07",
      "\x1b]52;c;?\x07",
      "\x1bP+q544e\x1b\\",
      "\x1bP$qm\x1b\\",
      "world",
    ].join("");
    expect(stripTerminalDeviceQueries(input)).toBe("\x1b]0;vim main.ts\x07\x1b[32mhello\x1b[0mworld");
  });

  it("tracks DEC private modes, modifyOtherKeys, and kitty keyboard stacks across split chunks", () => {
    const tracker = new TerminalModeTracker();
    tracker.feed("\x1b[?1049");
    tracker.feed("h\x1b[?2004h\x1b[?1h\x1b[?1004h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[>4;2m\x1b[>5u");
    const modes = tracker.snapshot();
    expect(modes).toEqual({
      alternateScreen: true,
      bracketedPaste: true,
      applicationCursor: true,
      focusReporting: true,
      cursorHidden: true,
      mouseTrackingMode: "drag",
      sgrMouseMode: true,
      sgrMousePixelsMode: false,
      modifyOtherKeys: 2,
      kittyKeyboardFlags: 5,
    });

    const seq = buildTerminalRehydrateSequences(modes);
    expect(seq).toContain("\x1b[0m\x1b[?1049h");
    expect(seq).toContain("\x1b[?2004h");
    expect(seq).toContain("\x1b[?1h");
    expect(seq).toContain("\x1b[?1004h");
    expect(seq).toContain("\x1b[?25l");
    expect(seq).toContain("\x1b[>4;2m");
    expect(seq).toContain("\x1b[?1002h");
    expect(seq).toContain("\x1b[?1006h");
    expect(seq).toContain("\x1b[>5u");

    // Exiting alt-screen restores the normal kitty stack (empty -> null)
    tracker.feed("\x1b[?1049l\x1b[?25h");
    expect(tracker.snapshot().alternateScreen).toBe(false);
    expect(tracker.snapshot().kittyKeyboardFlags).toBeNull();
    expect(tracker.snapshot().cursorHidden).toBe(false);

    // Full reset clears everything
    tracker.feed("\x1bc");
    expect(tracker.snapshot()).toEqual(createDefaultTerminalModes());
  });

  it("compacts replay to the active alt-screen frame and strips device queries without breaking cursor math", () => {
    const sb = new TerminalScrollback(4096);
    sb.append("shell line 1\r\nshell line 2\r\n");
    const beforeAlt = sb.cursor;
    sb.append("\x1b[?1049h\x1b[?2004h\x1b[6nTUI frame body\x1b[c");
    const afterAlt = sb.cursor;

    // Fresh attach gets mode rehydration + alt-screen body only, with queries stripped
    const fresh = sb.readReplay();
    expect(fresh.rehydratePrefix).toContain("\x1b[?1049h");
    expect(fresh.rehydratePrefix).toContain("\x1b[?2004h");
    expect(fresh.data).not.toContain("shell line 1");
    expect(fresh.data).not.toContain("\x1b[6n");
    expect(fresh.data).not.toContain("\x1b[c");
    expect(fresh.data).toContain("TUI frame body");
    expect(fresh.cursor).toBe(afterAlt);

    // Incremental catch-up from beforeAlt emits no redundant rehydratePrefix and strips queries
    const inc = sb.readReplay(beforeAlt);
    expect(inc.rehydratePrefix).toBe("");
    expect(inc.truncated).toBe(false);
    expect(inc.data).toContain("TUI frame body");
    expect(inc.data).not.toContain("\x1b[6n");
  });

  it("preserves normal output after BEL-terminated DCS, strips extended queries, and resets stale modes on truncated reconnect", () => {
    // Regression: BEL-terminated DCS query followed by normal text + another BEL must NOT swallow normal text!
    const dcs = "\x1bP+q544e\x07KEEP_THIS_TEXT\x07after";
    const cleaned = stripTerminalDeviceQueries(dcs);
    expect(cleaned).toBe("KEEP_THIS_TEXT\x07after");

    // Extended queries: DECID (`ESC Z`), batched OSC 4, XTWINOPS `20 t`, XTQMODKEYS `?4m`, leading-zero CPR
    const extended = "ok\x1bZ\x1b]4;0;?;1;?\x07\x1b[20t\x1b[?4m\x1b[06nend";
    expect(stripTerminalDeviceQueries(extended)).toBe("okend");

    // DECSTR (`CSI ! p`) must NOT exit alternate screen; Kitty `CSI < 0 u` pops 0 entries.
    const tracker = new TerminalModeTracker();
    tracker.feed("\x1b[?1049h\x1b[>5u");
    expect(tracker.snapshot().alternateScreen).toBe(true);
    expect(tracker.snapshot().kittyKeyboardFlags).toBe(5);
    tracker.feed("\x1b[<0u");
    expect(tracker.snapshot().kittyKeyboardFlags).toBe(5);
    const decstrRes = tracker.feed("\x1b[!p");
    expect(decstrRes.exitedAltScreen).toBe(false);
    expect(tracker.snapshot().alternateScreen).toBe(true);

    // Truncated reconnect after TUI exited must emit reset prefix to clear stale client modes.
    const small = new TerminalScrollback(64);
    small.append("\x1b[?1049h\x1b[?2004h");
    const staleCursor = small.cursor;
    small.append("\x1b[?1049l\x1b[?2004l");
    small.append("x".repeat(200));
    const reconnected = small.readReplay(staleCursor);
    expect(reconnected.truncated).toBe(true);
    expect(reconnected.rehydratePrefix).toContain("\x1b[?1049l");
    expect(reconnected.rehydratePrefix).toContain("\x1b[?2004l");
  });
});

describe("resumable PTY frames", () => {
  const limit = 32 * 1024;
  const cpr = "\x1b[6n";
  const osc = "\x1b]4;0;?;1;?\x07";
  const dcs = "\x1bP+q544e\x1b\\";

  it("resets modes and replays from the new PTY when the old cursor is ahead of the buffer", () => {
    const history = new TerminalScrollback();
    history.append("previous terminal");
    const oldCursor = history.cursor;
    history.reset();
    history.append(`NEW${cpr}`);
    expect(history.readReplay(oldCursor)).toMatchObject({
      truncated: true,
      rehydratePrefix: TERMINAL_MODE_RESET_PREFIX,
      data: "NEW",
      cursor: history.cursor,
    });
    expect([...history.replayChunks(limit, oldCursor)]).toEqual([
      { data: `${TERMINAL_MODE_RESET_PREFIX}NEW`, cursor: history.cursor },
    ]);
    expect([...history.replayChunks(limit, history.cursor)]).toEqual([]);
  });

  function checkEveryCursor(history: TerminalScrollback, since?: number) {
    const uninterrupted = history.readReplay(since);
    const expected = uninterrupted.rehydratePrefix + uninterrupted.data;
    const frames = [...history.replayChunks(limit, since)];
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.at(-1)?.cursor).toBe(history.cursor);
    const adopted = new TerminalScrollback();
    adopted.hydrate(history.text(), history.cursor, history.modes);
    let rendered = "";
    let previous = since ?? 0;
    for (const { data, cursor } of frames) {
      expect(data.length).toBeLessThanOrEqual(limit);
      expect(Buffer.from(data, "utf8").toString("utf8")).toBe(data);
      expect(cursor).toBeGreaterThan(previous);
      previous = cursor;
      rendered += data;
      for (const source of [history, adopted]) {
        const remaining = [...source.replayChunks(limit, cursor)];
        expect(rendered + remaining.map((frame) => frame.data).join("")).toBe(expected);
        expect(source.readReplay(cursor).rehydratePrefix).toBe("");
      }
    }
    expect(rendered).toBe(expected);
    return frames;
  }

  it("keeps text before a later device query when resuming at 32 Ki UTF-16 units", () => {
    const history = new TerminalScrollback();
    history.append(`${"123456\r\n".repeat(4096)}KEEP${cpr}TAIL`);
    const [first, second] = checkEveryCursor(history);
    expect(first?.cursor).toBe(limit);
    expect(second?.data).toBe("KEEPTAIL");
  });

  it("maps consecutive and trailing queries, split input, and wide glyphs on fresh and incremental reads", () => {
    const history = new TerminalScrollback();
    history.append("previous\r\n");
    const since = history.cursor;
    history.append(`${"猫".repeat(limit - 1)}\x1b[`);
    history.append(`6n${osc}🪴${"中".repeat(limit - 2)}${dcs}${"a".repeat(limit)}${cpr}${osc}`);
    checkEveryCursor(history);
    const [first, second, third] = checkEveryCursor(history, since);
    expect(first?.data.length).toBe(limit - 1);
    expect(second?.data.startsWith("🪴")).toBe(true);
    expect(third?.cursor).toBe(history.cursor);
  });

  it("charges no PTY units for mode restoration or a truncated reset before the active screen", () => {
    const history = new TerminalScrollback(limit * 3);
    history.append(`${"old".repeat(limit)}\x1b[?2004h\x1b[?1049h`);
    const start = history.cursor;
    history.append(`${cpr}${"TUI".repeat(limit - 50)}${osc}END`);
    expect(history.startOffset).toBeGreaterThan(1);
    for (const since of [undefined, 1]) {
      const prefix = history.readReplay(since).rehydratePrefix;
      expect(prefix).toContain("\x1b[?1049h");
      expect(prefix.startsWith(TERMINAL_MODE_RESET_PREFIX)).toBe(since === 1);
      const [first] = checkEveryCursor(history, since);
      expect(first?.cursor).toBe(start + cpr.length + limit - prefix.length);
    }
  });

  it("handles a truncated normal buffer, a query-only replay and unfiltered live output", () => {
    const history = new TerminalScrollback(limit * 2);
    history.append(`${"old".repeat(limit)}${"🪴".repeat(limit - 10)}${cpr}TAIL`);
    checkEveryCursor(history, 1);
    const since = history.cursor;
    history.append(osc + cpr);
    expect([...history.replayChunks(limit, since)]).toEqual([]);
    const live = `${"x".repeat(limit - 1)}🪴${osc}${cpr}`;
    const frames = [...chunkTerminalData(live, since + live.length, limit)];
    expect(frames[0]?.cursor).toBe(since + limit - 1);
    expect(frames[1]?.data).toBe(`🪴${osc}${cpr}`);
  });
});
