-- A single instrumented renderer marks each completed canvas draw with
-- preview-<capture timestamp in microseconds>. Keep trace IDs as integers.
CREATE TEMP TABLE pipeline AS
SELECT parent_id, ts, ts + dur AS finish, arg_set_id,
       extract_arg(arg_set_id, 'chrome_graphics_pipeline.step') AS step,
       extract_arg(arg_set_id, 'chrome_graphics_pipeline.surface_frame_trace_id') AS surface,
       extract_arg(arg_set_id, 'chrome_graphics_pipeline.display_trace_id') AS display
FROM slice WHERE name = 'Graphics.Pipeline' AND dur >= 0;
CREATE INDEX by_surface ON pipeline(step, surface);
CREATE INDEX by_display ON pipeline(step, display);
CREATE INDEX by_argument ON pipeline(arg_set_id);

CREATE TEMP TABLE marks AS
SELECT id, parent_id, ts, substr(name, 9) AS capture_us
FROM slice WHERE name GLOB 'preview-[0-9]*' AND substr(name, 9) NOT GLOB '*[^0-9]*';
CREATE INDEX draw_time ON marks(ts);
CREATE INDEX draw_parent ON marks(parent_id);

-- The compositor can submit the previous commit while the renderer is
-- painting the next one. Follow the main-frame ID across threads, even
-- when the draw is submitted in a later begin frame. Keep unfinished
-- slices here so their IDs still disable the legacy time-only lookup.
CREATE TEMP TABLE main_frames AS
SELECT id, name, ts, ts + dur AS finish,
       extract_arg(arg_set_id, 'main_frame_pipeline.main_frame_id') AS frame,
       extract_arg(arg_set_id, 'main_frame_pipeline.begin_frame_id.source_id') AS source,
       extract_arg(arg_set_id, 'main_frame_pipeline.begin_frame_id.sequence_number') AS sequence
FROM slice
WHERE name IN ('SendBeginMainFrame', 'ProxyMain::BeginMainFrame', 'MainFrame.Draw');
CREATE INDEX by_frame ON main_frames(frame, name);
CREATE INDEX by_draw ON main_frames(id);

CREATE TEMP TABLE spans AS
SELECT id, parent_id, name, ts, ts + dur AS finish, arg_set_id FROM slice
WHERE name IN ('Graphics.Pipeline.DrawAndSwap', 'Display::FrameDisplayed',
               'SubmitCompositorFrameToPresentationCompositorFrame', 'PipelineReporter') AND dur >= 0;
CREATE INDEX span_time ON spans(name, ts);
CREATE INDEX span_id ON spans(id);

-- WaitForPresentation is a child of the exact draw-and-swap span. It is
-- optional in some traces. Missing or duplicate markers must not create
-- or discard presentation matches.
CREATE TEMP TABLE waits AS
SELECT parent_id, min(ts) AS started FROM slice
WHERE name = 'WaitForPresentation'
GROUP BY parent_id HAVING count(*) = 1;
CREATE INDEX by_parent ON waits(parent_id);

CREATE TEMP TABLE aggregates AS
SELECT a.int_value AS surface, s.display
FROM args a CROSS JOIN pipeline s ON s.arg_set_id = a.arg_set_id
WHERE a.flat_key = 'chrome_graphics_pipeline.aggregated_surface_frame_trace_ids'
  AND s.step = 'STEP_SURFACE_AGGREGATION';
CREATE INDEX by_aggregate ON aggregates(surface);

-- CROSS JOIN keeps range lookups indexed on long traces. Only use the
-- legacy same-begin-frame rule when the trace has no main-frame IDs.
WITH candidates AS MATERIALIZED (
  SELECT m.id, g.surface, g.ts, g.finish, s.source, s.sequence
  FROM pipeline g
  CROSS JOIN main_frames d ON d.id = g.parent_id AND d.name = 'MainFrame.Draw'
  CROSS JOIN main_frames p ON p.frame = d.frame AND p.name = 'ProxyMain::BeginMainFrame'
  CROSS JOIN marks m ON m.parent_id = p.id AND m.ts BETWEEN p.ts AND p.finish
  CROSS JOIN main_frames s ON s.frame = d.frame AND s.name = 'SendBeginMainFrame'
  WHERE g.step = 'STEP_GENERATE_COMPOSITOR_FRAME' AND g.ts BETWEEN d.ts AND d.finish
    AND s.finish >= s.ts AND m.ts BETWEEN s.ts AND g.ts
    AND s.source IS NOT NULL AND s.sequence IS NOT NULL
  UNION ALL
  SELECT m.id, g.surface, g.ts, g.finish, NULL, NULL
  FROM pipeline g
  CROSS JOIN pipeline b ON b.surface = g.surface AND b.step = 'STEP_RECEIVE_BEGIN_FRAME'
  CROSS JOIN marks m ON m.ts BETWEEN b.ts AND g.ts
  WHERE g.step = 'STEP_GENERATE_COMPOSITOR_FRAME'
    AND NOT EXISTS (SELECT 1 FROM main_frames WHERE frame IS NOT NULL)
),
frames AS MATERIALIZED (
  SELECT *, count(*) OVER (PARTITION BY surface) AS pictures,
         count(*) OVER (PARTITION BY id) AS generations
  FROM candidates
),
reports AS MATERIALIZED (
  SELECT f.id, u.ts AS submitted, x.ts AS draw_swap_started, x.finish AS presented,
         (SELECT started FROM waits WHERE parent_id = x.id AND started BETWEEN x.ts AND x.finish) AS wait_started
  FROM frames f
  CROSS JOIN pipeline u ON u.surface = f.surface AND u.step = 'STEP_SUBMIT_COMPOSITOR_FRAME'
  CROSS JOIN pipeline r ON r.surface = f.surface AND r.step = 'STEP_RECEIVE_COMPOSITOR_FRAME'
  CROSS JOIN aggregates a ON a.surface = f.surface
  CROSS JOIN pipeline d ON d.display = a.display AND d.step = 'STEP_DRAW_AND_SWAP'
  CROSS JOIN spans x ON x.name = 'Graphics.Pipeline.DrawAndSwap' AND x.ts BETWEEN d.ts AND d.finish
  -- Multiple swaps can share a display time. A report only confirms its existence.
  CROSS JOIN spans y ON y.name = 'SubmitCompositorFrameToPresentationCompositorFrame'
                    AND y.ts BETWEEN f.ts AND f.finish AND y.finish = x.finish
  WHERE EXISTS (SELECT 1 FROM spans p WHERE p.name = 'Display::FrameDisplayed' AND p.ts = x.finish)
    AND f.pictures = 1 AND f.generations = 1 AND u.ts BETWEEN f.ts AND f.finish
    -- A forked partial report can have the same times as the full report.
    -- Require the original begin-frame identity and the actual display.
    AND (f.source IS NULL OR EXISTS (
      SELECT 1 FROM spans p
      WHERE p.id = y.parent_id AND p.name = 'PipelineReporter'
        AND extract_arg(p.arg_set_id, 'frame_reporter.state') = 'STATE_PRESENTED_ALL'
        AND extract_arg(p.arg_set_id, 'frame_reporter.frame_source') = f.source
        AND extract_arg(p.arg_set_id, 'frame_reporter.frame_sequence') = f.sequence
        AND extract_arg(p.arg_set_id, 'frame_reporter.display_trace_id') = d.display
    ))
),
matched AS (
  SELECT m.id, m.capture_us, m.ts AS draw_ns, count(r.id) AS matches,
         CASE WHEN count(r.id) = 1 THEN min(r.presented) END AS report_ns,
         CASE WHEN count(r.id) = 1 THEN min(r.submitted) END AS submit_ns,
         CASE WHEN count(r.id) = 1 THEN min(r.draw_swap_started) END AS draw_swap_ns,
         CASE WHEN count(r.id) = 1 THEN min(r.wait_started) END AS wait_ns
  FROM marks m LEFT JOIN reports r USING (id)
  GROUP BY m.id
)
-- Keep incomplete or ambiguous matches in the denominator. The compositor
-- can acknowledge multiple pictures at one instant, even on a 60 Hz panel.
SELECT capture_us, draw_ns, matches, report_ns,
       (report_ns - draw_ns) / 1e6 AS draw_to_report_ms,
       (report_ns - lag(report_ns) OVER (ORDER BY draw_ns, id)) / 1e6 AS report_gap_ms,
       submit_ns, draw_swap_ns, wait_ns
FROM matched ORDER BY draw_ns, id;
