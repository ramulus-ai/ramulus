import type { HostClient } from "@ramulus/client";
import {
  type StudioCameraCommand,
  type StudioCameraConfirmation,
  type StudioProject,
  studioCameraLimits,
} from "@ramulus/core";
import { type CameraCache, type CameraJournal, cameraCache } from "./camera-cache.ts";

export type CameraFragment = { startMs: number; endMs: number; chunk: Blob };
export interface CameraSink {
  start(offsetMs: number): void;
  store(fragment: CameraFragment): Promise<void>;
  seal(success: boolean): Promise<void>;
}
export interface CameraProgress {
  confirmation?: StudioCameraConfirmation | undefined;
  pending: number;
  cacheBytes: number;
  peakCacheBytes: number;
  peakInFlightBytes: number;
  longestUnconfirmedMs: number;
  durationMs: number;
  issue?: "offline" | "space" | "full" | "interrupted" | "invalid" | undefined;
}

export const emptyProgress: CameraProgress = {
  pending: 0,
  cacheBytes: 0,
  peakCacheBytes: 0,
  peakInFlightBytes: 0,
  longestUnconfirmedMs: 0,
  durationMs: 0,
};
function closed(c: StudioCameraConfirmation) {
  return c.state === "complete" || c.state === "prefix" || c.state === "cancelled";
}
function bytes(journal?: CameraJournal) {
  return journal?.pending.reduce((n, part) => n + part.bytes, 0) ?? 0;
}

// Cache writes never wait for the network. Only one body is sent at a time,
// leaving room for the worker to deliver up to three bounded fragments.
export class CameraUpload implements CameraSink {
  private readonly cache: CameraCache;
  private readonly send: (command: StudioCameraCommand, data?: Blob) => Promise<StudioCameraConfirmation>;
  private readonly scope: { id: string; uploadId: string };
  private readonly sessionId: string;
  private readonly update: (value: CameraProgress) => void;
  private readonly pause: () => void;
  private readonly budget: number;
  private journal?: CameraJournal | undefined;
  private ack?: StudioCameraConfirmation | undefined;
  private writes: Promise<void> = Promise.resolve();
  private sending?: Promise<void> | undefined;
  private offline = false;
  private stopped = false;
  private disconnected = false;
  private writing = 0;
  private inFlight = 0;
  private progress = emptyProgress;

  constructor(
    client: Pick<HostClient, "studioCameraChunks">,
    workspace: string,
    project: StudioProject,
    update: (value: CameraProgress) => void,
    pause: () => void,
    cache?: CameraCache,
    budget: number = studioCameraLimits.offlineBytes,
  ) {
    const upload = project.cameraUpload;
    if (!upload || !client.studioCameraChunks || project.workspaceId !== workspace)
      throw new Error("studio_camera_invalid");
    this.scope = { id: project.id, uploadId: upload.uploadId };
    this.sessionId = upload.sessionId;
    this.cache = cache ?? cameraCache(workspace, project.id, upload.sessionId, upload.uploadId);
    this.send = client.studioCameraChunks.bind(client, workspace);
    this.update = update;
    this.pause = pause;
    this.budget = budget;
  }

  private notify(issue?: CameraProgress["issue"]) {
    const cacheBytes = bytes(this.journal);
    const durationMs = this.journal?.durationMs ?? 0;
    this.progress = {
      confirmation: this.ack,
      pending: this.journal?.pending.length ?? 0,
      durationMs,
      cacheBytes,
      peakCacheBytes: Math.max(this.progress.peakCacheBytes, cacheBytes),
      peakInFlightBytes: Math.max(this.progress.peakInFlightBytes, this.writing + this.inFlight),
      longestUnconfirmedMs: Math.max(this.progress.longestUnconfirmedMs, durationMs - (this.ack?.recoverableMs ?? 0)),
      issue:
        issue ??
        (this.disconnected ? "interrupted" : undefined) ??
        (this.stopped
          ? this.progress.issue
          : this.ack?.lowSpace || cacheBytes >= this.budget * 0.75
            ? "space"
            : this.offline
              ? "offline"
              : undefined),
    };
    this.update(this.progress);
  }

  private interrupt(issue: CameraProgress["issue"]) {
    if (this.stopped) return;
    this.stopped = true;
    this.notify(issue);
    if (!this.disconnected) this.pause();
  }

  private change(fn: () => Promise<void>) {
    const result = this.writes.then(fn);
    this.writes = result.catch(() => this.interrupt("full"));
    return result;
  }

  start(offsetMs: number) {
    void this.change(async () => {
      const journal = { offsetMs, count: 0, durationMs: 0, sealed: false, pending: [] };
      await this.cache.write(journal);
      this.journal = journal;
      this.kick();
    }).catch(() => {});
  }

  async store({ startMs, endMs, chunk }: CameraFragment) {
    if (
      this.stopped ||
      chunk.size > studioCameraLimits.maxBytes ||
      this.writing + chunk.size > 3 * studioCameraLimits.maxBytes
    ) {
      this.interrupt("full");
      throw new Error("studio_camera_cache");
    }
    this.writing += chunk.size;
    this.notify();
    try {
      await this.change(async () => {
        const current = this.journal;
        if (
          !current ||
          current.sealed ||
          current.count >= studioCameraLimits.maxCount ||
          bytes(current) + chunk.size > this.budget ||
          current.durationMs !== startMs
        )
          throw new Error("studio_camera_cache");
        const hash = await crypto.subtle.digest("SHA-256", await chunk.arrayBuffer());
        const sha256 = Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, "0")).join("");
        const part = { seq: current.count, bytes: chunk.size, startMs, endMs, sha256 };
        const journal = {
          ...current,
          count: current.count + 1,
          durationMs: endMs,
          pending: [...current.pending, part],
        };
        await this.cache.write(journal, { seq: part.seq, blob: chunk });
        this.journal = journal;
        this.notify();
      });
      this.kick();
    } finally {
      this.writing -= chunk.size;
    }
  }

  deviceLost() {
    if (this.disconnected || this.stopped) return;
    // Let the worker flush the last readable GOP, but never mark this take complete.
    this.disconnected = true;
    this.notify("interrupted");
    this.pause();
  }

  async seal(success: boolean) {
    await this.change(async () => {
      if (!this.journal || this.stopped) return;
      const journal = { ...this.journal, sealed: success && !this.disconnected };
      await this.cache.write(journal);
      this.journal = journal;
      if (!journal.sealed) this.interrupt("interrupted");
    }).catch(() => {});
  }

  private async accept(ack: StudioCameraConfirmation) {
    this.ack = ack;
    this.offline = false;
    await this.change(async () => {
      if (closed(ack)) {
        await this.cache.clear().catch(() => {});
        this.journal = undefined;
      } else if (this.journal?.pending.length) {
        const received = new Set(ack.received);
        const removed = this.journal.pending.filter((part) => received.has(part.seq));
        if (removed.length) {
          const journal = { ...this.journal, pending: this.journal.pending.filter((part) => !received.has(part.seq)) };
          await this.cache.write(
            journal,
            undefined,
            removed.map((part) => part.seq),
          );
          this.journal = journal;
        }
      }
      this.notify();
    });
  }

  private async drain() {
    if (!this.ack || this.offline) await this.status();
    if (this.ack?.state === "reserved" && this.journal) {
      await this.accept(
        await this.send({
          action: "init",
          ...this.scope,
          sessionId: this.sessionId,
          offsetMs: this.journal.offsetMs,
          format: "avc-fmp4",
        }),
      );
    }
    while (this.journal?.pending.length) {
      const part = this.journal.pending[0];
      if (!part) break;
      const blob = await this.cache.data(part.seq);
      if (!blob || blob.size !== part.bytes) throw new Error("studio_camera_cache");
      this.inFlight = blob.size;
      this.notify();
      try {
        const ack = await this.send({ action: "append", ...this.scope, part }, blob);
        if (!ack.received.includes(part.seq)) throw new Error("studio_camera_invalid");
        await this.accept(ack);
      } finally {
        this.inFlight = 0;
      }
    }
  }

  private kick() {
    if (this.sending || this.stopped) return;
    this.sending = this.drain()
      .catch((e) => {
        this.offline = true;
        if (e?.code === "studio_disk_space") this.interrupt("full");
        else if (e?.status === 400 || e?.status === 403 || e?.status === 413 || e?.code === "studio_camera_conflict")
          this.interrupt("invalid");
        else this.notify();
      })
      .finally(() => {
        this.sending = undefined;
        if (!this.offline && this.journal?.pending.length) this.kick();
      });
  }

  private async status() {
    const ack = await this.send({ action: "status", ...this.scope, count: this.journal?.count });
    await this.accept(ack);
    return ack;
  }

  // Read Host ownership and terminal state before opening a previous renderer's cache.
  async inspect() {
    await this.writes;
    while (this.sending) await this.sending;
    if (!this.journal) {
      const ack = await this.send({ action: "status", ...this.scope });
      if (!closed(ack)) this.journal = await this.cache.read().catch(() => undefined);
      await this.accept(ack);
      if (!this.journal || this.journal.count <= ack.received.length + ack.missing.length) return ack;
    }
    return this.status();
  }

  async finish(project: StudioProject, choice: "complete" | "prefix" | "cancel" | "abandon", reviewed = this.ack) {
    let ack = await this.inspect();
    if (closed(ack)) return ack;
    if (
      choice === "prefix" &&
      (!reviewed ||
        reviewed.uploadId !== ack.uploadId ||
        reviewed.contiguous !== ack.contiguous ||
        reviewed.recoverableMs !== ack.recoverableMs)
    )
      throw new Error("studio_version_conflict");
    if (project.id !== this.scope.id || project.version !== ack.version) throw new Error("studio_version_conflict");
    if (choice === "abandon") {
      const upload = project.cameraUpload;
      if (
        !upload ||
        upload.uploadId !== this.scope.uploadId ||
        upload.sessionId !== this.sessionId ||
        project.status !== "failed" ||
        upload.segment !== project.takes.length + 1 ||
        ack.takeId ||
        ack.screenMs ||
        !reviewed ||
        reviewed.uploadId !== ack.uploadId ||
        reviewed.version !== ack.version ||
        reviewed.recoverableMs !== ack.recoverableMs ||
        reviewed.bytes !== ack.bytes
      )
        throw new Error("studio_version_conflict");
      return this.commit({
        action: "abandon",
        ...this.scope,
        sessionId: this.sessionId,
        version: project.version,
        confirmedBytes: ack.bytes,
      });
    }
    const take = project.takes.at(-1);
    if (!take || ack.takeId !== take.id) throw new Error("studio_version_conflict");
    const target = { ...this.scope, takeId: take.id, version: project.version };
    if (choice === "complete") {
      await this.drain();
      ack = this.ack ?? ack;
      if (
        !this.journal?.sealed ||
        this.journal.count < 2 ||
        this.journal.count !== ack.contiguous ||
        this.journal.durationMs !== ack.recoverableMs
      )
        throw new Error("studio_track_missing");
    }
    const command: StudioCameraCommand =
      choice === "cancel"
        ? { action: "cancel", ...target }
        : { action: "finalize", ...target, mode: choice, count: ack.contiguous, durationMs: ack.recoverableMs };
    return this.commit(command);
  }

  private async commit(command: StudioCameraCommand) {
    let ack: StudioCameraConfirmation;
    try {
      ack = await this.send(command);
    } catch (error) {
      // Never blindly replay a finalization after a lost response.
      ack = await this.status();
      if (!closed(ack)) throw error;
    }
    if (!closed(ack)) throw new Error("studio_camera_invalid");
    await this.accept(ack);
    return ack;
  }
}
