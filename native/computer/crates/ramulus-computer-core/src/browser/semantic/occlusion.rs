// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Exact page occlusion for the native semantic_v2 collector.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use super::{layout_hidden, BrowserVisibility, DomIndex, FrameRef, LayoutIndex, LayoutMeta, Rect, SemanticNode};

// Keep the spatial index opt-in until paired native captures establish a win.
// Unset the variable to use the full layout scan on the next capture.
const INDEX_ENV: &str = "RAMULUS_COMPUTER_EXPERIMENTAL_SEMANTIC_INDEX";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Full,
    Indexed,
}

impl Mode {
    fn from_setting(setting: Option<&str>) -> Self {
        match setting {
            Some("1") => Self::Indexed,
            _ => Self::Full,
        }
    }
}

pub(super) fn apply(nodes: &mut [SemanticNode], dom: &DomIndex, layout: &LayoutIndex, frame: &FrameRef) {
    let mode = Mode::from_setting(std::env::var(INDEX_ENV).ok().as_deref());
    let measure = tracing::enabled!(tracing::Level::DEBUG);
    #[cfg(test)]
    let measure = measure || tests::PASSES.try_with(|_| ()).is_ok();
    if !measure {
        scan::<false>(nodes, dom, layout, mode);
        return;
    }
    let work = scan::<true>(nodes, dom, layout, mode);
    // Count main-frame events for fresh semantic reads. Child frames run their
    // own pass. Continuations and dom_refs_v1 never enter this collector.
    tracing::debug!(
        frame = frame.kind.as_str(),
        ?mode,
        nodes = nodes.len(),
        layout = layout.nodes.len(),
        targets = work.targets,
        topmost = work.topmost,
        clear_reuses = work.clear_reuses,
        index_visits = work.index_visits,
        index_entries = work.index_entries,
        index_buckets = work.index_buckets,
        bucket_probes = work.bucket_probes,
        comparisons = work.comparisons,
        branch_checks = work.branch_checks,
        ancestor_steps = work.ancestor_steps,
        occluded = work.occluded,
        build_ns = work.build_ns,
        elapsed_ns = work.elapsed_ns,
        "semantic_v2 occlusion"
    );
    #[cfg(test)]
    let _ = tests::PASSES.try_with(|passes| passes.borrow_mut().push((frame.kind, mode, work)));
}

#[derive(Debug, Default)]
struct Work {
    targets: usize,
    topmost: usize,
    clear_reuses: usize,
    index_visits: usize,
    index_entries: usize,
    index_buckets: usize,
    bucket_probes: usize,
    comparisons: usize,
    branch_checks: usize,
    ancestor_steps: usize,
    occluded: usize,
    build_ns: u64,
    elapsed_ns: u64,
}

fn occluding_style(meta: &LayoutMeta) -> bool {
    meta.styles
        .get("position")
        .is_some_and(|position| matches!(position.as_str(), "fixed" | "absolute"))
        && meta.styles.get("pointer-events").is_none_or(|value| value != "none")
        && !layout_hidden(meta)
}

#[derive(Clone, Copy, Debug)]
struct PaintedRect {
    backend: i64,
    bounds: Rect,
    paint: i64,
}

impl PaintedRect {
    fn new(backend: i64, meta: &LayoutMeta) -> Option<Self> {
        Some(Self {
            backend,
            bounds: meta.bounds?,
            paint: meta.paint_order?,
        })
    }
}

// Any covering rectangle contains the target's top-left point. Use a wildcard
// only on the axis spanning more than four cells, so a wide banner remains
// local to its rows. At most 16 references per overlay, even for huge bounds.
type Cell = (Option<i32>, Option<i32>);

#[derive(Clone, Debug, Default)]
pub(super) struct Occluders {
    overlays: Vec<PaintedRect>,
    cells: HashMap<Cell, Vec<usize>>,
}

fn cell(value: f64) -> i32 {
    (value / 128.0).floor() as i32
}

fn cells(start: f64, end: f64) -> impl Iterator<Item = Option<i32>> + Clone {
    let (first, last) = (cell(start), cell(end));
    let wide = first.abs_diff(last) >= 4;
    let last = if wide { first } else { last };
    (first..=last).map(move |n| (!wide).then_some(n))
}

impl Occluders {
    fn build<const MEASURE: bool>(layout: &LayoutIndex, work: &mut Work) -> Self {
        let started = MEASURE.then(Instant::now);
        let mut index = Self::default();
        for (&backend, meta) in &layout.nodes {
            if MEASURE {
                work.index_visits += 1;
            }
            let Some(overlay) = PaintedRect::new(backend, meta) else {
                continue;
            };
            let rect = overlay.bounds;
            if !rect.has_area() || !occluding_style(meta) {
                continue;
            }

            let id = index.overlays.len();
            index.overlays.push(overlay);
            let rows = cells(rect.y, rect.y + rect.height);
            for x in cells(rect.x, rect.x + rect.width) {
                for y in rows.clone() {
                    let bucket = index.cells.entry((x, y)).or_default();
                    let last = bucket.len();
                    bucket.push(id);
                    // The first entry bounds the entire bucket's paint order.
                    // This also puts the topmost full-page cover first without sorting.
                    if overlay.paint > index.overlays[bucket[0]].paint {
                        bucket.swap(0, last);
                    }
                    if MEASURE {
                        work.index_entries += 1;
                    }
                }
            }
        }
        if let Some(started) = started {
            work.index_buckets = index.cells.len();
            work.build_ns = started.elapsed().as_nanos() as u64;
        }
        index
    }

    fn covers<const MEASURE: bool>(
        &self,
        target: PaintedRect,
        work: &mut Work,
        mut same_branch: impl FnMut(i64, &mut Work) -> bool,
    ) -> bool {
        if self.overlays.is_empty() {
            return false;
        }
        let x = Some(cell(target.bounds.x));
        let y = Some(cell(target.bounds.y));
        for key in [(None, None), (None, y), (x, None), (x, y)] {
            if MEASURE {
                work.bucket_probes += 1;
            }
            let Some(bucket) = self.cells.get(&key) else {
                continue;
            };
            for (i, &id) in bucket.iter().enumerate() {
                let overlay = self.overlays[id];
                if MEASURE {
                    work.comparisons += 1;
                }
                if overlay.paint <= target.paint {
                    if i == 0 {
                        break;
                    }
                    continue;
                }
                if overlay.backend != target.backend
                    && overlay.bounds.covers(target.bounds)
                    && !same_branch(overlay.backend, work)
                {
                    return true;
                }
            }
        }
        false
    }
}

fn scan<const MEASURE: bool>(nodes: &mut [SemanticNode], dom: &DomIndex, layout: &LayoutIndex, mode: Mode) -> Work {
    let started = MEASURE.then(Instant::now);
    let mut work = Work::default();
    let mut visited = HashSet::new();
    let mut index = None;
    let mut clear: Option<PaintedRect> = None;
    for node in nodes {
        if node.visibility != BrowserVisibility::InViewport {
            continue;
        }
        let Some(backend) = node.backend_node_id else {
            continue;
        };
        let Some(target) = layout
            .nodes
            .get(&backend)
            .and_then(|meta| PaintedRect::new(backend, meta))
        else {
            continue;
        };
        if MEASURE {
            work.targets += 1;
        }
        if layout.highest_paint.is_some_and(|highest| target.paint >= highest) {
            if MEASURE {
                work.topmost += 1;
            }
            continue;
        }
        // The last empty geometry query is independent of DOM ancestry.
        // At the same bounds a higher paint order can only remove candidates.
        if clear.is_some_and(|prior| target.bounds == prior.bounds && target.paint >= prior.paint) {
            if MEASURE {
                work.clear_reuses += 1;
            }
            continue;
        }

        // Both searches defer the cycle-safe parent walks until an overlay
        // passes all paint, geometry and style checks. Reuse only the scratch set.
        let mut has_candidate = false;
        let mut same_branch = |other, work: &mut Work| {
            has_candidate = true;
            if MEASURE {
                work.branch_checks += 1;
            }
            for (ancestor, descendant) in [(other, backend), (backend, other)] {
                let found = dom.is_ancestor_of(ancestor, descendant, &mut visited);
                if MEASURE {
                    work.ancestor_steps += visited.len();
                }
                if found {
                    return true;
                }
            }
            false
        };

        let covered = match mode {
            Mode::Full => layout.nodes.iter().any(|(&other, meta)| {
                if MEASURE {
                    work.comparisons += 1;
                }
                other != backend
                    && meta.paint_order.is_some_and(|paint| paint > target.paint)
                    && meta.bounds.is_some_and(|r| r.has_area() && r.covers(target.bounds))
                    && occluding_style(meta)
                    && !same_branch(other, &mut work)
            }),
            Mode::Indexed => {
                let overlays = index.get_or_insert_with(|| {
                    layout
                        .occluders
                        .get_or_init(|| Occluders::build::<MEASURE>(layout, &mut work))
                });
                overlays.covers::<MEASURE>(target, &mut work, same_branch)
            }
        };
        if covered {
            node.visibility = BrowserVisibility::PageOccluded;
            if MEASURE {
                work.occluded += 1;
            }
        } else if !has_candidate {
            // An ancestor rejected for one node can cover its sibling.
            clear = Some(target);
        }
    }
    if let Some(started) = started {
        work.elapsed_ns = started.elapsed().as_nanos() as u64;
    }
    work
}

#[cfg(test)]
mod tests;
