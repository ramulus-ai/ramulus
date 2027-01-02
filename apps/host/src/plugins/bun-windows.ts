import { win32 } from "node:path";

// Never search the workspace or the caller's PATH for a system utility.
const root = process.env.SystemRoot;
export const systemRoot = root && /^[a-z]:[\\/]/i.test(root) ? root : "C:\\Windows";
export const systemDirectory = win32.join(systemRoot, "System32");
