import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { openDeviceInput } from "./device-input.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
afterEach(() => {
  vi.useRealTimers();
  spawn.mockReset();
});

function connection() {
  const abort = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
  });
  const sent: string[] = [];
  child.stdin.on("data", (data) => sent.push(data.toString()));
  spawn.mockReturnValue(child);
  const submit = openDeviceInput("/platform-tools/adb", ["-t", "42"], {}, abort.signal);
  return { abort, child, sent, submit };
}

it("pins a single worker and verifies liveness before every effect", async () => {
  const { abort, child, sent, submit } = connection();
  expect(spawn.mock.calls[0]?.[1].slice(0, 4)).toEqual(["-t", "42", "shell", "-T"]);
  expect(submit(["tap", "1", "2"], 1000)).toBeUndefined();
  child.stdout.write("rea");
  expect(sent).toEqual([]);
  child.stdout.write("dy\n");
  for (const [index, record] of [
    "tap 1 2",
    "motionevent DOWN 10 20",
    "motionevent MOVE 15 25",
    "motionevent UP 15 25",
    "text a%sb",
    "keyevent 4",
    "swipe 5 6 7 8 90",
  ].entries()) {
    const response = submit(record.split(" "), 1000);
    const id = index * 2 + 1;
    expect(sent.at(-1)).toBe(`${id} check\n`);
    await expect(submit(["tap", "5", "6"], 1000)).rejects.toThrow("unavailable");
    child.stdout.write(String(id));
    expect(sent).toHaveLength(id);
    child.stdout.write("\n");
    expect(sent.at(-1)).toBe(`${id + 1} ${record}\n`);
    child.stdout.write(`${id + 1}\n`);
    await expect(response).resolves.toBeUndefined();
  }
  expect(spawn).toHaveBeenCalledTimes(1);
  abort.abort();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(submit(["tap", "1", "2"], 1000)).toBeUndefined();
});

it("rejects unknown verbs, line breaks and shell syntax before writing", () => {
  const { child, sent, submit, abort } = connection();
  child.stdout.write("ready\n");
  for (const bad of [
    "text a\n2 tap 1 2",
    "tap -4 2",
    "help",
    "text a;echo",
    "text $HOME",
    "text a%b",
    "text a b",
    `text ${"a".repeat(1100)}`,
  ]) {
    expect(() => submit(bad.split(" "), 100)).toThrow("unavailable");
  }
  expect(sent).toEqual([]);
  abort.abort();
});

it.each([
  ["reordered", "unavailable"],
  ["lost", "interrupted"],
  ["stopped", "interrupted"],
  ["timeout", "interrupted"],
])("does not replay an input after a %s acknowledgement", async (mode, message) => {
  vi.useFakeTimers();
  const { child, sent, submit, abort } = connection();
  child.stdout.write("ready\n");
  const task = expect(submit(["tap", "3", "4"], 100)).rejects.toThrow(message);
  if (mode === "reordered") child.stdout.write("2\n");
  else {
    child.stdout.write("1\n");
    if (mode === "lost") child.emit("close");
    if (mode === "stopped") abort.abort();
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(101);
  }
  await task;
  expect(sent).toEqual(mode === "reordered" ? ["1 check\n"] : ["1 check\n", "2 tap 3 4\n"]);
  expect(child.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
