import { fps, pgm, sample, width } from "./fixture.mjs";
import { preview, reviewed } from "./privacy.mjs";

// A fixed, synthetic Host snapshot and operator grant. Nothing in this module
// parses a real project, accepts bearer tokens or connects to an Agent.
const selection = { fromMs: 2000, toMs: 4000 };
const grant = {
  host: "test-host",
  workspace: "garden",
  project: "demo",
  clip: "clip-1",
  version: 7,
  actor: "local-reviewer",
  purpose: "propose-zoom",
  processing: "local",
  ...selection,
  expiresMs: 60000,
};

export function scenario() {
  return {
    grant: { ...grant },
    nowMs: 1000,
    available: true,
    project: {
      host: "test-host",
      workspace: "garden",
      id: "demo",
      clip: "clip-1",
      version: 7,
      restricted: false,
      verified: true,
      locked: false,
      zoom: null,
      masks: structuredClone(reviewed),
    },
  };
}

function authorize(state) {
  const { project, grant: request, nowMs } = state;
  if (
    !request ||
    Object.keys(request).length !== Object.keys(grant).length ||
    Object.keys(grant).some((key) => request[key] !== grant[key]) ||
    project.host !== request.host ||
    project.workspace !== request.workspace ||
    project.id !== request.project ||
    project.clip !== request.clip
  )
    return "scope_denied";
  if (!Number.isFinite(nowMs) || nowMs < 0 || nowMs >= request.expiresMs) return "expired";
  if (project.version !== request.version) return "studio_version_conflict";
  return checkDraft(project);
}

function checkDraft(project) {
  if (project.restricted !== false) return "studio_marker_private";
  if (project.verified !== true || JSON.stringify(project.masks) !== JSON.stringify(reviewed)) return "review_required";
  if (project.locked !== false || project.zoom?.locked) return "studio_locked";
  if (project.zoom) return "occupied";
  return "allowed";
}

const w = 80;
const h = 45;
const scale = 1.5;

// Restrict the simulation to two time-stamped, already covered, half-size luma
// frames. Build the complete batch before permitting either frame to cross.
function projectFrame(atMs, masks) {
  const frame = sample((atMs * fps) / 1000);
  const { screen, status } = preview(frame, masks);
  if (status !== "verified") throw Error("review_required");
  const pixels = Buffer.alloc(w * h);
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = screen[Math.floor(i / w) * 2 * width + (i % w) * 2];
  }
  return { atMs, pixels };
}

// Local stand-in for an untrusted response. Identify a public control and
// propose a focus point. The caller alone determines permissible edits.
export function propose({ atMs, pixels }) {
  let count = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i] < 240) continue;
    x += (i % w) + 0.5;
    y += Math.floor(i / w) + 0.5;
    count++;
  }
  if (!count) return null;
  return { kind: "zoom", atMs, x: x / count / w, y: y / count / h, reason: "small_action_target" };
}

function validate(item, frame) {
  if (
    !item ||
    item.kind !== "zoom" ||
    item.reason !== "small_action_target" ||
    Object.keys(item).length !== 5 ||
    ![item.x, item.y].every((n) => Number.isFinite(n) && n >= 0 && n < 1)
  ) {
    return "invalid_proposal";
  }
  if (item.atMs !== frame.atMs || item.atMs - 500 < selection.fromMs || item.atMs + 500 > selection.toMs) {
    return "outside_selection";
  }
  const pixel = frame.pixels[Math.floor(item.y * h) * w + Math.floor(item.x * w)];
  if (pixel === 0) return "protected";
  return pixel >= 240 ? "allowed" : "no_target";
}

function zoomPreview(pixels, { x, y }) {
  const result = Buffer.alloc(pixels.length);
  const left = Math.max(0, Math.min(w - w / scale, x * w - w / scale / 2));
  const top = Math.max(0, Math.min(h - h / scale, y * h - h / scale / 2));
  for (let i = 0; i < result.length; i++) {
    result[i] = pixels[Math.floor(top + Math.floor(i / w) / scale) * w + Math.floor(left + (i % w) / scale)];
  }
  return result;
}

export function review(state, model = propose) {
  const gate = authorize(state);
  if (gate !== "allowed" || !state.available) {
    return { status: gate !== "allowed" ? gate : "no_model", bytes: 0, offers: [] };
  }
  const frames = [2500, 3500].map((atMs) => projectFrame(atMs, state.project.masks));
  const offers = [];
  const refused = [];
  let bytes = 0;
  for (const frame of frames) {
    const current = authorize(state);
    if (current !== "allowed") return { status: current, bytes, offers: [] };
    bytes += frame.pixels.length;
    let item;
    try {
      item = model({ atMs: frame.atMs, pixels: Buffer.from(frame.pixels) });
    } catch {
      return { status: "model_failed", bytes, offers: [] };
    }
    const after = authorize(state);
    if (after !== "allowed") return { status: after, bytes, offers: [] };
    const result = validate(item, frame);
    if (result !== "allowed") {
      refused.push(result);
      continue;
    }
    const zoom = {
      startMs: item.atMs - 500,
      endMs: item.atMs + 500,
      x: item.x,
      y: item.y,
      scale,
      style: "instant",
    };
    offers.push({
      id: `focus-${item.atMs}`,
      atMs: item.atMs,
      reason: item.reason,
      before: null,
      after: zoom,
      input: frame.pixels,
      preview: zoomPreview(frame.pixels, zoom),
    });
  }
  return { status: offers.length ? "ready" : "refused", bytes, offers, refused, decide: decisions(state, offers) };
}

function insertZoom(project, zoom) {
  const gate = checkDraft(project);
  if (gate !== "allowed") return gate;
  project.zoom = { ...zoom };
  project.version++;
  return "accepted";
}

// The simulated operator chooses IDs only. Neither the model nor an arbitrary
// caller supplies a timeline. Check the grant and current project on each write.
function decisions(state, offers) {
  const pending = new Map(offers.map((item) => [item.id, structuredClone(item.after)]));
  let applied;
  return (id, action) => {
    const project = state.project;
    if (action === "undo") {
      if (
        !applied ||
        id !== applied.id ||
        project.version !== applied.version ||
        JSON.stringify(project.zoom) !== JSON.stringify(applied.zoom)
      )
        return "studio_version_conflict";
      // Local operator undo is independent of the expired review grant.
      if (project.locked || project.zoom.locked) return "studio_locked";
      project.zoom = null;
      project.version++;
      applied = null;
      return "undone";
    }
    if (!pending.has(id)) return "unknown_item";
    if (action === "reject") {
      pending.delete(id);
      return "rejected";
    }
    if (action !== "accept") return "denied";
    const gate = authorize(state);
    if (gate !== "allowed") return gate;
    const zoom = pending.get(id);
    const result = insertZoom(project, zoom);
    if (result === "accepted") {
      pending.delete(id);
      applied = { id, zoom, version: project.version };
    }
    return result;
  };
}

export function evaluateReview(save) {
  const audit = [];
  function exercise(name, configure, model) {
    const state = scenario();
    configure(state);
    const batch = review(state, model);
    audit.push({ name, status: batch.status, bytes: batch.bytes, refused: batch.refused });
    return { state, batch };
  }

  exercise("no-consent", (s) => {
    s.grant = null;
  });
  exercise("private", (s) => {
    s.project.restricted = true;
  });
  exercise("unverified", (s) => {
    s.project.verified = false;
  });
  exercise("wider", (s) => {
    s.grant.toMs++;
  });
  exercise("remote", (s) => {
    s.grant.processing = "remote";
  });
  exercise("expired", (s) => {
    s.nowMs = grant.expiresMs;
  });
  const offline = exercise("unavailable", (s) => {
    s.available = false;
  });
  const manual = insertZoom(offline.state.project, { x: 0.5, y: 0.9, scale: 2, startMs: 0, endMs: 500 });
  audit.push({ name: "manual", status: manual, version: offline.state.project.version });
  const revoked = scenario();
  const stopped = review(revoked, (input) => {
    revoked.grant = null;
    return propose(input);
  });
  audit.push({ name: "mid-batch", status: stopped.status, bytes: stopped.bytes });
  exercise(
    "unsafe-output",
    () => {},
    ({ atMs }) => ({
      atMs,
      kind: "zoom",
      x: 0.25,
      y: 0.25,
      reason: "small_action_target",
    }),
  );

  for (const [name, change] of [
    [
      "raced",
      (s) => {
        s.project.version++;
      },
    ],
    [
      "locked",
      (s) => {
        s.project.locked = true;
      },
    ],
    [
      "revoked",
      (s) => {
        s.grant = null;
      },
    ],
    [
      "new-cover",
      (s) => {
        s.project.masks.text.w++;
      },
    ],
  ]) {
    const state = scenario();
    const batch = review(state);
    const { decide } = batch;
    change(state);
    const status = decide(batch.offers[0].id, "accept");
    audit.push({ name, bytes: batch.bytes, status, version: state.project.version });
  }

  const state = scenario();
  const start = performance.now();
  const batch = review(state);
  const prepareMs = performance.now() - start;
  audit.push({ name: "propose", status: batch.status, bytes: batch.bytes, version: state.project.version });
  const proposals = batch.offers.map(({ input, preview: after, ...item }) => {
    save(`${item.id}-before.pgm`, pgm(input, w, h));
    save(`${item.id}-after.pgm`, pgm(after, w, h));
    return item;
  });
  const { decide } = batch;
  const [first, second] = proposals;
  for (const [action, { id }] of [
    ["reject", second],
    ["accept", first],
    ["undo", first],
  ]) {
    const status = decide(id, action);
    audit.push({ name: action, id, status, version: state.project.version, zoomApplied: !!state.project.zoom });
  }
  save("review.json", JSON.stringify({ grant, proposals, audit }, null, 2));
  return {
    mode: "local_simulation",
    realModel: "unrun",
    shape: [w, h],
    inputBytes: batch.bytes,
    prepareMs,
    proposed: proposals.length,
    audit,
  };
}
