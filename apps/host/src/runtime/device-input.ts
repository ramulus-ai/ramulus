import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { androidInputText, NATIVE_TEXT_MAX_BYTES } from "@ramulus/core";

// The remote program is constant. Stdin is a single record of arguments,
// never shell source. Quoted fields are not expanded or evaluated again.
// Keep diagnostics and input text out of the reply and the Host log.
const INPUT = `cmd input help >/dev/null 2>&1 || exit 1
echo ready
while read -r seq op a b c d e; do
  case "$op" in
    check) echo "$seq"; continue ;;
    tap) set -- tap "$a" "$b" ;;
    motionevent) set -- motionevent "$a" "$b" "$c" ;;
    keyevent|text) set -- "$op" "$a" ;;
    swipe) set -- swipe "$a" "$b" "$c" "$d" "$e" ;;
    *) exit 1 ;;
  esac
  result=$(cmd input "$@" </dev/null 2>&1) || exit 1
  [ -z "$result" ] || exit 1
  echo "$seq"
done`;

// Bind the worker to one verified transport for one video source. The
// ordinary one-shot path stays available until the worker is ready. Once
// written, a lost acknowledgement has an unknown outcome and is never retried.
export function openDeviceInput(adb: string, transport: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const child = spawn(adb, [...transport, "shell", "-T", INPUT], {
    cwd: homedir(),
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let stopped = false;
  let ready = false;
  let sequence = 0;
  let pending: { record: string | null; resolve: () => void; reject: (error: Error) => void } | undefined;
  let buffer = "";
  let timer = setTimeout(stop, 3500);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    pending?.reject(new Error(pending.record === null ? "interrupted" : "unavailable"));
    pending = undefined;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  child.once("error", stop);
  child.once("close", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (stopped) return;
    buffer += chunk;
    if (buffer.length > 24) return stop();
    if (!buffer.endsWith("\n")) return;
    if (buffer !== `${ready ? sequence : "ready"}\n` || (ready && !pending)) return stop();
    buffer = "";
    if (pending?.record) {
      const record = pending.record;
      pending.record = null;
      child.stdin.write(`${++sequence} ${record}\n`);
      return;
    }
    clearTimeout(timer);
    ready = true;
    pending?.resolve();
    pending = undefined;
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return (args: string[], timeout: number): Promise<void> | undefined => {
    if (!ready || stopped) return undefined;
    if (pending) return Promise.reject(new Error("unavailable"));
    const record = args.join(" ");
    if (args[0] === "text") {
      const text = args[1]?.replaceAll("%s", " ");
      if (
        args.length !== 2 ||
        !text ||
        text.length > NATIVE_TEXT_MAX_BYTES ||
        args[1]?.includes(" ") ||
        !androidInputText(text)
      )
        throw new Error("unavailable");
    } else if (
      record.length > 128 ||
      !/^(?:tap \d+ \d+|swipe \d+ \d+ \d+ \d+ \d+|motionevent (?:DOWN|MOVE|UP|CANCEL) \d+ \d+|keyevent \d+)$/.test(
        record,
      )
    ) {
      throw new Error("unavailable");
    }
    // This stream cannot retarget a different transport. Require a live
    // acknowledgement on the same descriptor immediately before each effect.
    return new Promise<void>((resolve, reject) => {
      timer = setTimeout(stop, timeout);
      pending = { record, resolve, reject };
      child.stdin.write(`${++sequence} check\n`);
    });
  };
}
