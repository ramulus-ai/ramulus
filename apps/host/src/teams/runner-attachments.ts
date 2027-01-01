import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamAttachment } from "@ramulus/core";
import { MAX_FILE_ATTACHMENT_BYTES, resolveAttachmentExtension } from "../storage/attachments.ts";
import { requireTeam } from "./proofs.ts";

// The signed turn identifies each blob by size and digest. Stream in bounded
// lines over the existing socket, without sharing Host paths or mounting dataDir.
export async function sendRunnerAttachments(socket: Socket, paths: readonly string[], signal: AbortSignal) {
  for (const path of paths) {
    for await (const chunk of createReadStream(path, { signal, highWaterMark: 48 * 1024 })) {
      if (!socket.write(`${chunk.toString("base64")}\n`)) await once(socket, "drain", { signal });
    }
  }
}

export async function stageRunnerAttachments(refs: readonly TeamAttachment[], lines: AsyncIterator<string>) {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-turn-"));
  const close = () => rm(dir, { force: true, recursive: true });
  try {
    const attachments = [];
    for (const [index, ref] of refs.entries()) {
      requireTeam(ref.size > 0 && ref.size <= MAX_FILE_ATTACHMENT_BYTES);
      const ext = resolveAttachmentExtension(ref.kind, ref.mime, ref.name, true);
      const filePath = join(dir, `${index}.${ext}`);
      const file = await open(filePath, "wx", 0o600);
      try {
        const hash = createHash("sha256");
        let remaining = ref.size;
        while (remaining) {
          const line = await lines.next();
          requireTeam(!line.done && line.value.length <= 65536);
          const bytes = Buffer.from(line.value, "base64");
          requireTeam(bytes.length && bytes.length <= remaining);
          remaining -= bytes.length;
          hash.update(bytes);
          await file.writeFile(bytes);
        }
        requireTeam(hash.digest("hex") === ref.sha256);
        attachments.push({ ...ref, filePath });
      } finally {
        await file.close();
      }
    }
    return { attachments, close };
  } catch (error) {
    await close();
    throw error;
  }
}
