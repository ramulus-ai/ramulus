import {
  type StudioPictureWindow,
  type StudioTimeline,
  studioCoverPoints,
  studioPictureTimeline,
  studioTimelineEdit,
} from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useShell } from "../shell/context.ts";

import { hasScreenCover } from "./screen-paint.ts";

// Resolve the protection and clip boundaries for the current source, never one
// request per playhead tick or pointer move. Keep this separate from edits.
export function usePictureWindows(
  workspace: string,
  id: string,
  version: number,
  takeId: string | undefined,
  timeline: StudioTimeline,
  supported: boolean,
  editing: boolean,
  audition?: { timeline: StudioTimeline; origins: ReadonlyMap<string, string> },
) {
  const { host } = useShell();
  const source = audition?.timeline ?? timeline;
  const points = useMemo(() => {
    if (!takeId) return "";
    const times = new Set(studioCoverPoints(source, takeId));
    // A trim or split can land inside a picture whose presentation timestamp
    // precedes the clip. Only trust that picture after the Host verifies its
    // duration. Keep cover boundaries first within the pictureWindows limit.
    if (supported && (times.size || hasScreenCover(timeline))) {
      for (const clip of timeline.clips) {
        if (times.size >= 132_000) break;
        if (clip.take === takeId && clip.startMs > 0) times.add(clip.startMs);
      }
    }
    return [...times].sort((a, b) => a - b).join(",");
  }, [timeline, source, takeId, supported]);
  const request = useMemo(
    () =>
      !points || !takeId
        ? undefined
        : {
            workspace,
            id,
            version,
            takeId,
            points: points.split(",").map(Number),
            host,
          },
    [workspace, id, version, takeId, points, host],
  );
  const [result, setResult] = useState<{ request: NonNullable<typeof request>; windows?: StudioPictureWindow[] }>();
  const done = request && result?.request === request;
  useEffect(() => {
    if (!request || !supported || editing || done) return;
    const ac = new AbortController();
    const { host, workspace, ...input } = request;
    const timer = setTimeout(() => {
      void host.client
        .studio(workspace, { action: "pictureWindows", ...input }, ac.signal)
        .then(({ pictureWindows: windows }) => {
          if (
            !windows ||
            windows.length !== input.points.length ||
            windows.some(
              (w, i) =>
                w.ms !== input.points[i] ||
                !Number.isFinite(w.before) ||
                !Number.isFinite(w.after) ||
                w.before < 0 ||
                w.before > w.ms ||
                w.after < w.ms,
            )
          )
            throw Error("studio_invalid_media");
          if (!ac.signal.aborted) setResult({ request, windows });
        })
        .catch(() => {
          if (!ac.signal.aborted) setResult({ request });
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [request, editing, supported, done]);
  const windows = done ? result?.windows : undefined;
  const playback = useMemo(() => {
    if (!request) return timeline;
    try {
      const protectedSource = studioPictureTimeline(source, request.takeId, windows ?? []);
      if (!audition) return protectedSource;
      // A single held picture can straddle the removed word. Expand before
      // cutting, then project that protection onto both surviving pieces.
      const { effects } = studioTimelineEdit(protectedSource, timeline.clips, audition.origins);
      return { ...timeline, effects };
    } catch {
      return undefined;
    }
  }, [timeline, source, audition, request, windows]);
  return {
    playback,
    windows,
    failed: !!request && (!supported || (done && !windows) || !playback),
    retry: () => {
      setResult(undefined);
    },
  };
}
