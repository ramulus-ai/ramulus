import { isAbsolute, relative, sep } from "node:path";
import type { FileContent } from "@ramulus/core";

// Both the persistent tree cursors and hot-swapped file handlers must see
// the same error class and enforce the same workspace boundaries.
export class FileAccessError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503;
  readonly code: string;
  readonly current?: FileContent | undefined;
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 503,
    message: string,
    options?: { code?: string; current?: FileContent | undefined },
  ) {
    super(message);
    this.status = status;
    this.code = options?.code ?? "file_access";
    this.current = options?.current;
  }
}

export function isHiddenEntry(name: string): boolean {
  return name === ".git" || name === ".DS_Store";
}

export function isInside(root: string, target: string): boolean {
  const back = relative(root, target);
  return back !== ".." && !back.startsWith(`..${sep}`) && !isAbsolute(back);
}
