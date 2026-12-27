import { type StudioPictureWindow, type StudioTimeline, studioCoverPoints, studioPictureTimeline } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useShell } from "../shell/context.ts";

// Resolve only the protection boundaries for the current source, never one
// request per playhead tick or pointer move. Keep this separate from edits.
export function usePictureWindows(
  workspace: string,
  id: string,
  version: number,
  takeId: string | undefined,
  timeline: StudioTimeline,
  supported: boolean,
  editing: boolean,
) {
  const { host } = useShell();
  const points = useMemo(() => (takeId ? studioCoverPoints(timeline, takeId).join(",") : ""), [timeline, takeId]);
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
            windows.some((w, i) => w.ms !== input.points[i] || w.before > w.ms || w.after < w.ms)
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
      return studioPictureTimeline(timeline, request.takeId, windows ?? []);
    } catch {
      return undefined;
    }
  }, [timeline, request, windows]);
  return {
    playback,
    windows,
    failed: !!request && (!supported || (done && !windows) || !playback),
    retry: () => {
      setResult(undefined);
    },
  };
}
