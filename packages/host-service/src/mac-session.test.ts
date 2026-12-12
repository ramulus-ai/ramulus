import { describe, expect, it } from "vitest";
import { hasMacSessionMismatch, parseMacSession, readMacSession } from "./mac-session.ts";

describe("macOS login sessions", () => {
  it("normalizes native decimal audit IDs and rejects non-local sessions as takeover clients", () => {
    expect(parseMacSession("[0,102241,24624]\n")).toEqual({ id: "18f61", localGui: true });
    for (const flags of [0, 0x20, 0x1010, 0x11]) {
      expect(parseMacSession(JSON.stringify([0, 101443, flags]))).toEqual({ id: "18c43", localGui: false });
    }
  });

  it("treats malformed, failed and sentinel queries as inconclusive", () => {
    for (const raw of [
      "",
      "null",
      "{}",
      "[1,23,16]",
      "[0,0,16]",
      "[0,4294967295,16]",
      '[0,"23",16]',
      "[0,23,null]",
      "[0,23,-1]",
    ]) {
      expect(parseMacSession(raw)).toBeNull();
    }
  });

  it("requires a verified local session and distinguishes old records from failed lookups", async () => {
    const session = await readMacSession();
    if (process.platform !== "darwin") expect(session).toBeNull();
    expect(await hasMacSessionMismatch(null)).toBe(false);
    expect(await hasMacSessionMismatch(session?.id)).toBe(false);
    if (!session?.localGui) {
      expect(await hasMacSessionMismatch("18c43")).toBe(false);
      expect(await hasMacSessionMismatch(undefined)).toBe(false);
    }
  });
});
