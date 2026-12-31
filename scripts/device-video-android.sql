-- Android Perfetto, 60 Hz. Include view, gfx, sched_switch and sched_waking.
-- Attribute only the part of a long main-thread wait that overlaps a draw
-- already in progress in the same process. Keep ambiguous waits in the result.
CREATE TEMP TABLE video_slices AS
SELECT s.id, s.ts, s.ts + s.dur AS finish, s.name, t.utid, t.upid,
       t.tid = p.pid AS main, p.name AS app
FROM slice s
JOIN thread_track tr ON tr.id = s.track_id
JOIN thread t ON t.utid = tr.utid
JOIN process p ON p.upid = t.upid
WHERE s.dur > 0 AND (
  (s.name = 'postAndWait' AND t.tid = p.pid AND s.dur > 16666666)
  OR (t.tid <> p.pid AND (s.name GLOB 'DrawFrames [0-9]*' OR s.name = 'dequeueBuffer'))
);
CREATE INDEX video_by_process ON video_slices(upid, ts);
CREATE INDEX video_by_thread ON video_slices(utid, name, ts);

CREATE TEMP TABLE video_waits AS
SELECT w.id, w.app, w.upid, w.ts, w.finish - w.ts AS wait_ns, count(d.id) AS matches,
       CASE WHEN count(d.id) = 1 THEN min(d.utid) END AS renderer,
       CASE WHEN count(d.id) = 1 THEN min(w.finish, min(d.finish)) END AS stop
FROM video_slices w
LEFT JOIN video_slices d ON d.upid = w.upid AND d.name GLOB 'DrawFrames [0-9]*'
  AND d.ts < w.ts AND d.finish > w.ts
WHERE w.main
GROUP BY w.id;

-- A full scheduler trace can contain millions of unrelated state changes.
-- Thread states are disjoint, so at most one earlier state can cross the start.
CREATE TEMP TABLE video_states AS
SELECT utid, ts, ts + dur AS finish, state FROM thread_state
WHERE dur > 0 AND utid IN (SELECT renderer FROM video_waits WHERE renderer IS NOT NULL);
CREATE INDEX video_by_time ON video_states(utid, ts);

-- Clip and aggregate these independently. A sleeping thread may be inside
-- dequeueBuffer, so summing both numbers would double-count the same time.
WITH spans AS (
  SELECT w.id, s.state, min(s.finish, w.stop) - max(s.ts, w.ts) AS ns
  FROM video_waits w CROSS JOIN video_states s
  WHERE s.utid = w.renderer AND s.ts < w.stop AND s.finish > w.ts
    AND s.ts >= coalesce((
      SELECT max(prev.ts) FROM video_states prev WHERE prev.utid = w.renderer AND prev.ts <= w.ts
    ), w.ts)
), states AS (
  SELECT id, sum(ns) AS sampled_ns,
         sum(CASE WHEN state = 'Running' THEN ns ELSE 0 END) AS running_ns,
         sum(CASE WHEN state GLOB 'R*' AND state <> 'Running' THEN ns ELSE 0 END) AS runnable_ns,
         sum(CASE WHEN state = 'S' THEN ns ELSE 0 END) AS sleeping_ns,
         sum(CASE WHEN state GLOB 'D*' THEN ns ELSE 0 END) AS uninterruptible_ns
  FROM spans GROUP BY id
), buffers AS (
  SELECT w.id, sum(min(d.finish, w.stop) - max(d.ts, w.ts)) AS dequeue_ns
  FROM video_waits w JOIN video_slices d ON d.utid = w.renderer
  WHERE d.name = 'dequeueBuffer' AND d.ts < w.stop AND d.finish > w.ts
  GROUP BY w.id
)
SELECT w.app, w.upid, w.ts AS wait_start_ns, w.wait_ns, w.matches, w.stop - w.ts AS overlap_ns,
       s.sampled_ns, s.running_ns, s.runnable_ns, s.sleeping_ns, s.uninterruptible_ns, b.dequeue_ns
FROM video_waits w
LEFT JOIN states s ON s.id = w.id
LEFT JOIN buffers b ON b.id = w.id
ORDER BY w.ts, w.id;
