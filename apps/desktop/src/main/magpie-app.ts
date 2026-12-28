import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const requirement =
  'anchor apple generic and identifier "com.yetone.magpie" and certificate leaf[subject.OU] = "LY7MVTUDZG"';

async function verifyMagpie(bundle: string) {
  await run("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, bundle], {
    timeout: 5000,
    maxBuffer: 65536,
  });
}

export async function magpieApp(
  action: unknown,
  native: {
    platform: string;
    applicationForProtocol: (protocol: string) => Promise<{ path: string }>;
    openPath: (path: string) => Promise<string>;
    verify?: (bundle: string) => Promise<void>;
  },
) {
  if (native.platform !== "darwin" || (action !== "check" && action !== "open")) return false;
  try {
    const { path } = await native.applicationForProtocol("magpie:");
    if (!isAbsolute(path) || !path.endsWith(".app")) return false;
    await (native.verify ?? verifyMagpie)(path);
    return action === "check" || (await native.openPath(path)) === "";
  } catch {
    return false;
  }
}
