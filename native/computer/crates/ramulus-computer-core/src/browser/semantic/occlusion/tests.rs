// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

use std::cell::RefCell;

use serde_json::json;

use super::super::{
    build_dom_index, build_layout_index, classify_visibility, compose_accessibility_tree, parse_viewport, DomMeta,
    Viewport,
};
use super::*;
use crate::browser::store::{FrameIdentity, FrameKind};
use crate::browser::tools::GetBrowserStateTool;
use crate::tool::Tool;

// Capture only the passes made by this request, even when other tests run in parallel.
tokio::task_local! {
    pub(super) static PASSES: RefCell<Vec<(FrameKind, Mode, Work)>>;
}

#[tokio::test]
async fn semantic_v2_is_an_explicit_native_snapshot_input() {
    let fixture = crate::browser::v2_tests::fixture().await;
    let tool = GetBrowserStateTool::new(fixture.engine.clone());
    let session = "semantic-occlusion";
    let bind = tool
        .invoke(json!({"session": session, "pid": 1, "window_id": 7}))
        .await
        .structured_content
        .unwrap();
    assert_eq!(bind["status"], "ok");
    let mut request = json!({
        "session": session, "target_id": bind["target_id"], "tab_id": bind["tabs"][0]["tab_id"]
    });
    PASSES
        .scope(RefCell::default(), async {
            let legacy = tool.invoke(request.clone()).await.structured_content.unwrap();
            assert_eq!(legacy["status"], "ok");
            assert!(legacy["snapshot_id"].is_string());
            PASSES.with(|passes| assert!(passes.borrow().is_empty()));

            request["snapshot_format"] = json!("semantic_v2");
            let result = tool.invoke(request).await.structured_content.unwrap();
            assert_eq!(result["snapshot"]["format"], "semantic_v2");
            assert!(result["refs"].as_array().unwrap().iter().any(|entry| {
                entry["frame"] == "oopif" && entry["name"] == "Embedded input" && entry["visibility"] == "in_viewport"
            }));
            PASSES.with(|passes| {
                let passes = passes.borrow();
                let frames: Vec<_> = passes.iter().map(|pass| pass.0).collect();
                assert_eq!(frames, [FrameKind::Main, FrameKind::Iframe, FrameKind::Oopif]);
                // Only the OOPIF has painted bounds in this mock CDP fixture.
                let (_, mode, work) = &passes[2];
                assert_eq!(*mode == Mode::Indexed, std::env::var(INDEX_ENV).as_deref() == Ok("1"));
                assert_eq!((work.targets, work.topmost), (1, 1));
                assert_eq!((work.index_visits, work.comparisons, work.occluded), (0, 0, 0));
                eprintln!("semantic_v2 native tool, mock CDP: {passes:?}");
            });
        })
        .await;
}

#[test]
fn indexing_requires_an_explicit_opt_in() {
    for value in [None, Some(""), Some("0"), Some("true"), Some(" 1")] {
        assert_eq!(Mode::from_setting(value), Mode::Full);
    }
    assert_eq!(Mode::from_setting(Some("1")), Mode::Indexed);
}

// The pre-index predicate order, including a fresh visited set per parent walk.
// Keep this independent of the production prefilter and candidate selection.
fn full_occlusion(nodes: &mut [SemanticNode], dom: &DomIndex, layout: &LayoutIndex) -> Work {
    fn ancestor(dom: &DomIndex, ancestor: i64, mut descendant: i64, work: &mut Work) -> bool {
        let mut visited = HashSet::new();
        while visited.insert(descendant) {
            work.ancestor_steps += 1;
            let Some(parent) = dom.nodes.get(&descendant).and_then(|node| node.parent_backend_node_id) else {
                return false;
            };
            if parent == ancestor {
                return true;
            }
            descendant = parent;
        }
        false
    }

    let started = Instant::now();
    let mut work = Work::default();
    for node in nodes {
        if node.visibility != BrowserVisibility::InViewport {
            continue;
        }
        let Some(target_backend) = node.backend_node_id else {
            continue;
        };
        let Some(target) = layout.nodes.get(&target_backend) else {
            continue;
        };
        let (Some(target_bounds), Some(target_paint)) = (target.bounds, target.paint_order) else {
            continue;
        };
        work.targets += 1;
        let covered = layout.nodes.iter().any(|(&backend, overlay)| {
            work.comparisons += 1;
            if backend == target_backend {
                return false;
            }
            work.branch_checks += 1;
            if ancestor(dom, backend, target_backend, &mut work)
                || ancestor(dom, target_backend, backend, &mut work)
                || overlay.paint_order.is_none_or(|paint| paint <= target_paint)
                || !overlay
                    .styles
                    .get("position")
                    .is_some_and(|position| matches!(position.as_str(), "fixed" | "absolute"))
                || overlay
                    .styles
                    .get("pointer-events")
                    .is_some_and(|value| value == "none")
                || layout_hidden(overlay)
            {
                return false;
            }
            overlay
                .bounds
                .is_some_and(|bounds| bounds.has_area() && bounds.covers(target_bounds))
        });
        if covered {
            node.visibility = BrowserVisibility::PageOccluded;
            work.occluded += 1;
        }
    }
    work.elapsed_ns = started.elapsed().as_nanos() as u64;
    work
}

fn compare(label: &str, nodes: &[SemanticNode], dom: &DomIndex, layout: &LayoutIndex) -> (Work, Work) {
    let mut reference = nodes.to_vec();
    let baseline = full_occlusion(&mut reference, dom, layout);
    let mut full = nodes.to_vec();
    let mut indexed = nodes.to_vec();
    let scan_work = scan::<true>(&mut full, dom, layout, Mode::Full);
    let index_work = scan::<true>(&mut indexed, dom, layout, Mode::Indexed);
    assert!(scan_work.comparisons <= baseline.comparisons);
    assert_eq!(scan_work.clear_reuses, index_work.clear_reuses);
    assert_eq!(scan_work.targets, baseline.targets);
    assert!(scan_work.ancestor_steps <= baseline.ancestor_steps);
    assert_eq!(scan_work.targets, index_work.targets);
    assert_eq!(scan_work.occluded, index_work.occluded);
    for ((actual, candidate), expected) in full.iter().zip(indexed).zip(reference) {
        assert_eq!(
            actual.visibility, expected.visibility,
            "{label} full {:?}",
            expected.backend_node_id
        );
        assert_eq!(
            candidate.visibility, expected.visibility,
            "{label} indexed {:?}",
            expected.backend_node_id
        );
    }
    eprintln!(
        "{label} layout={} original={baseline:?} full={scan_work:?} indexed={index_work:?}",
        layout.nodes.len()
    );
    (scan_work, index_work)
}

#[test]
fn dense_semantic_occlusion_agrees_with_full_scan_across_viewports() {
    for size in [1_000_i64, 10_000] {
        let mut dom = DomIndex::default();
        let mut layout = LayoutIndex::default();
        let mut ax = Vec::new();
        for i in 0..size {
            let mut meta = LayoutMeta {
                bounds: Some(Rect {
                    x: ((i % 32) * 16) as f64 - 128.0,
                    y: ((i / 32) * 16) as f64,
                    width: 15.0,
                    height: 15.0,
                }),
                paint_order: Some(i),
                ..Default::default()
            };
            if i % 3 == 2 {
                meta.styles.insert("position".into(), "absolute".into());
            }
            if i >= size - 4 {
                meta.styles.insert("position".into(), "fixed".into());
                meta.bounds = Some(Rect {
                    x: -2048.0,
                    y: -20.0,
                    width: 1950.0,
                    height: 6000.0,
                });
                if i == size - 2 {
                    meta.styles.insert("pointer-events".into(), "none".into());
                }
                if i == size - 3 {
                    meta.styles.insert("visibility".into(), "hidden".into());
                }
                if i == size - 4 {
                    meta.paint_order = None;
                }
            } else {
                ax.push(json!({"nodeId":i.to_string(),"backendDOMNodeId":i,"role":{"value":"button"}}));
            }
            dom.nodes.insert(
                i,
                DomMeta {
                    parent_backend_node_id: (i == 0).then_some(size - 1),
                    ..Default::default()
                },
            );
            layout.nodes.insert(i, meta);
        }
        let tree = json!({"nodes":ax});
        for y in [0.0, 256.0] {
            let viewport = Viewport {
                rect: Some(Rect {
                    x: -128.0,
                    y,
                    width: 512.0,
                    height: 15.0,
                }),
            };
            let document = compose_accessibility_tree(&tree, &dom, &layout, &viewport, FrameRef::main_unproven());
            let layout = LayoutIndex {
                nodes: layout.nodes.clone(),
                ..Default::default()
            };
            let mut input = document.nodes.clone();
            for node in &mut input {
                let id = node.backend_node_id.unwrap();
                node.visibility = classify_visibility(dom.nodes.get(&id), layout.nodes.get(&id), &viewport);
            }
            let (full, indexed) = compare(&format!("dense y={y}"), &input, &dom, &layout);
            assert_eq!(full.targets, 32);
            // Only the first button fits completely. On row zero it belongs to the overlay.
            assert_eq!(full.occluded, if y == 0.0 { 0 } else { 1 });
            assert_eq!(indexed.index_visits, size as usize);
            assert!(indexed.comparisons + indexed.index_visits + indexed.index_entries < full.comparisons / 2);
            // Check the uninstrumented index against the normal entry point too.
            scan::<false>(&mut input, &dom, &layout, Mode::Indexed);
            assert_eq!(document.nodes.len(), input.len());
            for (actual, expected) in document.nodes.iter().zip(input) {
                assert_eq!(actual.visibility, expected.visibility);
            }
        }
    }
}

#[test]
fn occluders_are_local_to_the_document_even_when_frame_ids_collide() {
    let viewport = Viewport {
        rect: Some(Rect {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        }),
    };
    let ax = json!({"nodes":[{"nodeId":"1","backendDOMNodeId":1,"role":{"value":"button"}}]});
    let mut layout = LayoutIndex::default();
    for id in [1, 2] {
        layout.nodes.insert(
            id,
            LayoutMeta {
                paint_order: Some(id),
                bounds: Some(Rect {
                    x: 125.0,
                    y: 127.0,
                    width: 30.0,
                    height: 35.0,
                }),
                styles: HashMap::from([("position".into(), "fixed".into())]),
                ..Default::default()
            },
        );
    }
    let mut document =
        compose_accessibility_tree(&ax, &DomIndex::default(), &layout, &viewport, FrameRef::main_unproven());
    assert_eq!(document.nodes[0].visibility, BrowserVisibility::PageOccluded);
    let mut child_layout = LayoutIndex::default();
    child_layout.nodes.insert(1, layout.nodes[&1].clone());
    let child = FrameRef {
        kind: FrameKind::Oopif,
        oopif_target_id: Some("nested".into()),
        identity: Some(FrameIdentity {
            frame_id: "inner".into(),
            loader_id: "loader".into(),
        }),
    };
    document.extend(compose_accessibility_tree(
        &ax,
        &DomIndex::default(),
        &child_layout,
        &viewport,
        child,
    ));
    let page = document.page(0, 10, None, None);
    assert_eq!(page.omissions.page_occluded, 1);
    assert_eq!(page.selected.len(), 1);
    assert_eq!(page.selected[0].frame.oopif_target_id.as_deref(), Some("nested"));
}

fn fixed(bounds: Rect, paint: i64) -> LayoutMeta {
    LayoutMeta {
        bounds: Some(bounds),
        paint_order: Some(paint),
        styles: HashMap::from([("position".into(), "fixed".into())]),
        ..Default::default()
    }
}

fn targets(count: usize) -> Vec<SemanticNode> {
    (0..count)
        .map(|id| SemanticNode {
            ax_id: id.to_string(),
            backend_node_id: Some(id as i64),
            role: "button".into(),
            visibility: BrowserVisibility::InViewport,
            frame: FrameRef::main_unproven(),
            parent_ax_id: None,
            child_ax_ids: vec![],
            name: None,
            value: None,
            states: Default::default(),
            actions: vec![],
            document_order: id,
        })
        .collect()
}

const SCREEN: Rect = Rect {
    x: 0.0,
    y: 0.0,
    width: 1024.0,
    height: 768.0,
};

fn layers(size: usize, paint: impl Fn(i64) -> i64) -> LayoutIndex {
    let mut layout = LayoutIndex::default();
    for id in 0..size as i64 {
        layout.nodes.insert(id, fixed(SCREEN, paint(id)));
    }
    layout
}

#[test]
fn every_layer_is_a_visible_target_and_a_potential_cover() {
    for size in [1_000, 10_000] {
        let layout = layers(size, |id| id);
        let nodes = targets(size);
        let (full, indexed) = compare("stack", &nodes, &DomIndex::default(), &layout);
        assert_eq!(full.targets, size);
        assert_eq!(indexed.occluded, size - 1);
        assert_eq!(indexed.index_visits, size);
        assert_eq!((indexed.index_buckets, indexed.index_entries), (1, size));
        assert_eq!(indexed.comparisons, size);
        assert_eq!(indexed.branch_checks, size - 1);
    }
}

#[test]
fn a_covering_parent_of_one_node_can_obscure_its_sibling_at_the_same_bounds() {
    let mut dom = DomIndex::default();
    dom.nodes.insert(
        0,
        DomMeta {
            parent_backend_node_id: Some(2),
            ..Default::default()
        },
    );
    let layout = layers(3, |id| if id == 2 { 1 } else { 0 });
    let (full, indexed) = compare("same bounds", &targets(2), &dom, &layout);
    for work in [full, indexed] {
        assert_eq!((work.clear_reuses, work.occluded, work.branch_checks), (0, 1, 2));
    }
    // The absence of a higher overlay does not apply to a lower target.
    let layout = layers(2, |id| 1 - id);
    let (full, indexed) = compare("lower", &targets(2), &DomIndex::default(), &layout);
    for work in [full, indexed] {
        assert_eq!((work.clear_reuses, work.occluded), (0, 1));
    }
}

#[test]
fn repeated_bounds_only_scan_opposing_partial_covers_once() {
    // Two opposing partial covers must never be combined into one.
    let nodes = targets(16);
    for size in [1_000, 10_000] {
        let mut layout = LayoutIndex::default();
        for id in 0..size {
            let meta = if id < nodes.len() {
                fixed(SCREEN, 0)
            } else {
                fixed(
                    Rect {
                        x: if id % 2 == 0 { 0.25 } else { -0.25 },
                        ..SCREEN
                    },
                    1,
                )
            };
            layout.nodes.insert(id as i64, meta);
        }
        let (full, indexed) = compare("partial", &nodes, &DomIndex::default(), &layout);
        assert_eq!((full.comparisons, full.clear_reuses), (size, nodes.len() - 1));
        assert_eq!(indexed.comparisons, full.comparisons);
        assert_eq!(indexed.index_entries, size);
        assert_eq!((indexed.occluded, indexed.ancestor_steps), (0, 0));
    }
}

#[test]
fn broad_banners_and_columns_remain_local_on_the_short_axis() {
    let mut layout = LayoutIndex::default();
    for id in 0..1_000 {
        let offset = (id / 2) as f64 * 128.0;
        let rect = if id % 2 == 0 {
            Rect {
                x: -1e20,
                y: offset,
                width: 2e20,
                height: 10.0,
            }
        } else {
            Rect {
                x: offset,
                y: -1e20,
                width: 10.0,
                height: 2e20,
            }
        };
        layout.nodes.insert(id, fixed(rect, id));
    }
    let (full, indexed) = compare("bands", &targets(32), &DomIndex::default(), &layout);
    assert_eq!((full.comparisons, indexed.comparisons), (32_000, 32));
    assert_eq!(indexed.index_entries, 1_000);
    assert_eq!(indexed.occluded, 0);
}

#[test]
fn the_four_cell_limit_is_inclusive_and_independent_per_axis() {
    // Start just before zero, then cover a target in the last cell exactly.
    // Moving the end from cell 2 to cell 3 changes an axis to a wildcard.
    for (right, bottom, entries) in [
        (256.5, 256.5, 16),
        (384.5, 256.5, 4),
        (256.5, 384.5, 4),
        (384.5, 384.5, 1),
    ] {
        let target = Rect {
            x: right - 0.5,
            y: bottom - 0.5,
            width: 0.5,
            height: 0.5,
        };
        let cover = Rect {
            x: -0.5,
            y: -0.5,
            width: right + 0.5,
            height: bottom + 0.5,
        };
        let mut layout = LayoutIndex::default();
        layout.nodes.insert(
            0,
            LayoutMeta {
                bounds: Some(target),
                paint_order: Some(0),
                ..Default::default()
            },
        );
        layout.nodes.insert(1, fixed(cover, 1));
        let (_, indexed) = compare("cell limit", &targets(1), &DomIndex::default(), &layout);
        assert_eq!(
            (indexed.index_entries, indexed.comparisons, indexed.occluded),
            (entries, 1, 1)
        );
    }
}

#[test]
fn tied_paint_order_skips_the_rest_of_a_full_bucket() {
    for size in [1_000, 10_000] {
        let layout = layers(size, |_| 0);
        let mut nodes = targets(size);
        let dom = DomIndex::default();
        // Compare a subset with the original allocation-heavy implementation.
        let (full, indexed) = compare("tied", &nodes[..16], &dom, &layout);
        assert_eq!((full.comparisons, indexed.comparisons), (size, 1));
        assert_eq!(full.clear_reuses, 15);
        let all = scan::<true>(&mut nodes, &dom, &layout, Mode::Indexed);
        assert_eq!((all.comparisons, all.clear_reuses), (1, size - 1));
        assert_eq!((all.index_visits, all.occluded, all.branch_checks), (0, 0, 0));
    }
}

#[test]
fn parsed_layout_skips_all_topmost_nodes_even_at_distinct_bounds() {
    for size in [1_000, 10_000] {
        let ids: Vec<_> = (0..size).collect();
        let bounds: Vec<_> = (0..size).map(|i| [i, 0, 8, 8]).collect();
        let doc = json!({"documents":[{"nodes":{"backendNodeId":ids},"layout":{
            "nodeIndex":ids, "bounds":bounds, "paintOrders":vec![7;size]
        }}],"strings":[]});
        let layout = build_layout_index(&doc, &json!({}));
        for mode in [Mode::Full, Mode::Indexed] {
            let mut nodes = targets(size);
            let work = scan::<true>(&mut nodes, &DomIndex::default(), &layout, mode);
            assert_eq!((work.targets, work.topmost), (size, size));
            assert_eq!(
                (work.comparisons, work.index_visits, work.clear_reuses, work.occluded),
                (0, 0, 0, 0)
            );
            assert!(nodes.iter().all(|n| n.visibility == BrowserVisibility::InViewport));
            eprintln!("parsed topmost layout={size} mode={mode:?} {work:?}");
        }
    }
}

// Keep the original full-scan control, with no precomputed paint bound and
// distinct positions in the same bucket. This forces all 100M comparisons.
#[test]
#[ignore = "N07 all-target quadratic full scan"]
fn all_targets_tied_paint_order_work_counts() {
    for size in [1_000, 10_000] {
        let mut layout = layers(size, |_| 0);
        for (&id, meta) in &mut layout.nodes {
            meta.bounds.as_mut().unwrap().x += id as f64 / size as f64;
        }
        let dom = DomIndex::default();
        let mut nodes = targets(size);
        let mut indexed_nodes = nodes.clone();
        let full = scan::<true>(&mut nodes, &dom, &layout, Mode::Full);
        let indexed = scan::<true>(&mut indexed_nodes, &dom, &layout, Mode::Indexed);
        assert_eq!(full.comparisons, size * size);
        assert_eq!((indexed.index_visits, indexed.comparisons), (size, size));
        for (a, b) in nodes.iter().zip(&indexed_nodes) {
            assert_eq!(a.visibility, BrowserVisibility::InViewport);
            assert_eq!(a.visibility, b.visibility);
        }
        eprintln!("all tied layout={size} full={full:?} indexed={indexed:?}");
    }
}

#[test]
fn scrolled_local_frames_share_the_index_but_check_their_own_dom_branches() {
    let dom = build_dom_index(&json!({
        "nodeType": 9, "frameId": "main", "children": [
            {"nodeType": 1, "nodeName": "IFRAME", "backendNodeId": 3, "contentDocument": {
                "nodeType": 9, "frameId": "inner", "children": [
                    {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 0}
                ]
            }},
            {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 1},
            {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 2, "shadowRoots": [
                {"nodeType": 11, "shadowRootType": "open", "children": [
                    {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 4}
                ]}
            ]}
        ]
    }));
    let metrics = json!({
        "cssContentSize": {"width": 1024},
        "cssVisualViewport": {"pageX": 128, "pageY": 256, "clientWidth": 40, "clientHeight": 50}
    });
    // At 2x scale the frame starts in a negative cell and exactly covers
    // button 1. Button 2 protrudes by 0.25 CSS pixels and contains overlay 4.
    let layout = build_layout_index(
        &json!({
            "strings": ["block", "visible", "1", "auto", "default", "static", "fixed", "absolute", "none", "0"],
            "documents": [
                {"contentWidth": 2048, "nodes": {"backendNodeId": [1, 2, 3, 4, 6, 7]},
                 "layout": {
                    "nodeIndex": [0, 1, 2, 3, 4, 5],
                    "bounds": [[256.5,512,2,2], [257,512,2,2], [-0.5,511.5,259,32], [257,512,2,2],
                               [0,0,2048,2048], [0,0,2048,2048]],
                    "paintOrders": [1,1,9,10,11,12],
                    "styles": [[0,1,2,3,4,5], [0,1,2,3,4,5], [0,1,2,3,4,6], [0,1,2,3,4,7],
                               [0,1,2,8,4,6], [0,1,9,3,4,6]]
                 }},
                {"nodes": {"backendNodeId": [0]}, "layout": {
                    "nodeIndex": [0], "bounds": [[256.5,512,2,2]], "paintOrders": [1]
                }}
            ]
        }),
        &metrics,
    );
    let nodes = targets(3);
    let (full, main) = compare("main", &nodes[1..], &dom, &layout);
    // A lower target still needs to be checked even when the highest
    // painted layer is transparent. The fixed layer below it covers button 1.
    assert_eq!(layout.highest_paint, Some(12));
    assert_eq!((full.topmost, main.topmost), (0, 0));
    assert!(full.comparisons > 0 && full.occluded == 1);
    let (_, inner) = compare("iframe", &nodes[..1], &dom, &layout);
    assert_eq!((main.index_visits, inner.index_visits), (7, 0));
    assert_eq!((inner.build_ns, inner.index_entries, inner.index_buckets), (0, 0, 0));
    assert_eq!((main.occluded, inner.occluded), (1, 0));
    assert_eq!((main.branch_checks, inner.branch_checks), (2, 1));

    // Exercise the same layout through AX composition and DOM supplementation.
    let viewport = parse_viewport(&metrics);
    let compose = |kind, frame_id: &str| {
        compose_accessibility_tree(
            &json!({"nodes":[]}),
            &dom,
            &layout,
            &viewport,
            FrameRef {
                kind,
                oopif_target_id: None,
                identity: Some(FrameIdentity {
                    frame_id: frame_id.into(),
                    loader_id: "loader".into(),
                }),
            },
        )
    };
    let mut document = compose(FrameKind::Main, "main");
    document.extend(compose(FrameKind::Iframe, "inner"));
    let page = document.page(0, 10, None, None);
    assert_eq!(page.omissions.page_occluded, 1);
    assert_eq!(page.selected.len(), 2);
    assert!(page.selected.iter().any(|node| node.backend_node_id == Some(0)));
    assert!(page.selected.iter().any(|node| node.backend_node_id == Some(2)));
}

#[test]
fn missing_target_evidence_never_builds_an_index() {
    let mut layout = LayoutIndex::default();
    layout.nodes.insert(0, fixed(SCREEN, 1));
    layout.nodes.insert(
        1,
        LayoutMeta {
            paint_order: None,
            ..fixed(SCREEN, 1)
        },
    );
    layout.nodes.insert(
        2,
        LayoutMeta {
            bounds: None,
            ..fixed(SCREEN, 1)
        },
    );
    let mut nodes = targets(5);
    nodes[0].visibility = BrowserVisibility::NearViewport;
    nodes[3].backend_node_id = None;
    let (_, indexed) = compare("missing", &nodes, &DomIndex::default(), &layout);
    assert_eq!((indexed.targets, indexed.index_visits, indexed.comparisons), (0, 0, 0));
    assert!(layout.occluders.get().is_none());
}

#[test]
fn cyclic_parents_terminate_without_suppressing_an_unrelated_cover() {
    let mut dom = DomIndex::default();
    for id in [0, 1] {
        dom.nodes.insert(
            id,
            DomMeta {
                parent_backend_node_id: Some(1 - id),
                ..Default::default()
            },
        );
    }
    let mut layout = LayoutIndex::default();
    layout.nodes.insert(0, fixed(SCREEN, 0));
    layout.nodes.insert(2, fixed(SCREEN, 1));
    let (full, indexed) = compare("cycle", &targets(1), &dom, &layout);
    assert_eq!((full.ancestor_steps, indexed.ancestor_steps), (3, 3));
    assert_eq!(indexed.occluded, 1);
}
