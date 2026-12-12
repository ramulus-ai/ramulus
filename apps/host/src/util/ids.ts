import { randomBytes } from "node:crypto";

/** Short random id with a type prefix, e.g. "a-3kq9x0z1b2c4". */
export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(9)
    .toString("base64url")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "0")}`;
}
