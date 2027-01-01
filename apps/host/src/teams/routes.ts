import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { TEAM_ENDPOINT, TeamLogin, TeamRead, TeamUpload } from "@ramulus/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { AttachmentError, MAX_FILE_ATTACHMENT_BYTES } from "../storage/attachments.ts";
import { teamChanges, teamDiff, teamFiles, teamTree, writeTeamFile } from "./files.ts";
import type { TeamHost } from "./host.ts";
import { requireTeam, TeamFault } from "./proofs.ts";

export function teamRoutes(team: TeamHost) {
  const app = new Hono();
  const { policy, chats } = team;
  const endpoint = "/:action{challenge|session|request|upload}";
  app.use(
    endpoint,
    cors({
      origin: "*",
      allowHeaders: ["Authorization", "Content-Type", "DPoP", "X-Ramulus-Team-Upload"],
      allowMethods: ["POST", "OPTIONS"],
    }),
  );
  app.use("/:action{challenge|session}", bodyLimit({ maxSize: 196608 }));
  // A 256 KiB text save can expand sixfold under JSON escaping.
  app.use("/request", bodyLimit({ maxSize: 1600 * 1024 }));
  app.use("/upload", bodyLimit({ maxSize: MAX_FILE_ATTACHMENT_BYTES + 512 * 1024 }));
  app.onError((e, c) => {
    if (e instanceof AttachmentError) return c.json({ code: "team_attachment" }, e.status);
    if (e instanceof TeamFault) return c.json({ code: e.message }, e.status);
    if (e instanceof SyntaxError || e instanceof z.ZodError) return c.json({ code: "invalid" }, 400);
    return c.json({ code: "team_unavailable" }, 503);
  });
  app.post(endpoint, async (c) => {
    c.header("cache-control", "no-store");
    const action = c.req.param("action");
    const reg = policy.scope.registration;
    requireTeam(reg && policy.scope.enabled, 404);
    const url = `${reg.origin + TEAM_ENDPOINT}/${action}`;
    const proof = c.req.header("DPoP");
    const raw = action === "upload" ? (c.req.header("X-Ramulus-Team-Upload") ?? "") : await c.req.text();
    if (action === "challenge" || action === "session") {
      requireTeam(!c.req.header("Authorization"), 401);
      const input = TeamLogin.parse(JSON.parse(raw));
      if (action === "challenge") return c.json(policy.challenge(input));
      return c.json(await policy.login(input, raw, proof, url));
    }
    const token = c.req.header("Authorization")?.match(/^DPoP ([\w-]{43})$/)?.[1];
    requireTeam(token, 401);
    const actor = await policy.authenticate(token, proof, url, raw);
    const recheck = () => policy.check(token, actor);
    if (action === "upload") {
      requireTeam(actor.level === "collaborate");
      const { workspaceId, bodyHash, thumbSize, ...meta } = TeamUpload.parse(
        JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
      );
      const root = chats.root(workspaceId);
      const data = Buffer.from(await c.req.arrayBuffer());
      requireTeam(thumbSize < data.length && createHash("sha256").update(data).digest("base64url") === bodyHash, 400);
      recheck();
      requireTeam(root === chats.root(workspaceId), 404);
      const split = data.length - thumbSize;
      return c.json(
        await chats.upload(
          actor,
          workspaceId,
          {
            ...meta,
            width: meta.width ?? null,
            height: meta.height ?? null,
            lqip: meta.lqip ?? null,
            bytes: data.subarray(0, split),
            thumbBytes: thumbSize ? data.subarray(split) : null,
          },
          recheck,
        ),
      );
    }
    const op = TeamRead.parse(JSON.parse(raw));
    switch (op.type) {
      case "writeFile":
        return c.json(await chats.writeFile(actor, op, recheck, writeTeamFile));
      case "fileReceipt":
        return c.json(chats.fileReceipt(actor, op.commandId));
      case "attachment": {
        const { workspaceId, id } = op;
        const stored = chats.attachment(actor, workspaceId, id);
        const thumb = op.variant === "thumb" && stored.thumbPath;
        const bytes = await readFile(thumb || stored.filePath, { signal: c.req.raw.signal });
        recheck();
        chats.attachment(actor, workspaceId, id);
        return c.body(bytes, 200, {
          "Content-Type": (thumb && stored.thumbMime) || stored.ref.mime,
          "Content-Disposition": "attachment",
          "X-Content-Type-Options": "nosniff",
        });
      }
      case "command":
        return c.json(await chats.execute(actor, op.commandId, op.command, recheck));
      case "receipt":
        return c.json(chats.receipt(actor, op.commandId));
      case "snapshot": {
        const view = await chats.snapshot(actor, op.after, c.req.raw.signal);
        policy.check(token, actor);
        return c.json(view);
      }
      case "tree":
      case "changes":
      case "diff":
      case "files": {
        const root = chats.root(op.workspaceId);
        if (op.type === "diff") requireTeam(policy.scope.gitDiff);
        const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15000)]);
        const files =
          op.type === "tree"
            ? await teamTree(root, signal)
            : op.type === "changes"
              ? await teamChanges(root, signal)
              : op.type === "diff"
                ? await teamDiff(root, op.path, op.area, signal)
                : await teamFiles(root, op.path);
        policy.check(token, actor);
        requireTeam(root === chats.root(op.workspaceId), 404);
        return c.json(files);
      }
    }
  });
  return app;
}
