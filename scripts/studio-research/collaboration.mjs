import { frameMs, sample } from "./fixture.mjs";
import { preview, reviewed } from "./privacy.mjs";

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const asset = "covered-v7";

function derivative() {
  const frames = [];
  for (let i = 60; i < 120; i++) {
    const frame = preview(sample(i), reviewed);
    if (frame.status !== "verified") throw Error("review_required");
    frames.push(frame.screen);
  }
  // The only shareable object in this simulation is a screened, silent
  // derivative. No workspace, preview tickets, project, events or source.
  return { pixels: Buffer.concat(frames), durationMs: frameMs(frames.length) };
}

export function shareTrial() {
  const { pixels, durationMs } = derivative();
  let active;
  let generation = 0;
  const comments = [];
  function allows(link, actor, content, nowMs) {
    return (
      active &&
      link === active.link &&
      active.recipient === actor &&
      active.content === content &&
      Number.isSafeInteger(nowMs) &&
      nowMs >= active.createdMs &&
      nowMs < active.expiresMs
    );
  }
  return {
    issue(actor, choice, nowMs) {
      if (
        actor !== "owner" ||
        !choice ||
        active ||
        Object.keys(choice).length !== 4 ||
        choice.recipient !== "guest" ||
        choice.content !== asset ||
        !["view", "comment"].includes(choice.right) ||
        !Number.isSafeInteger(nowMs) ||
        nowMs < 0 ||
        !Number.isSafeInteger(choice.expiresMs) ||
        choice.expiresMs <= nowMs
      )
        return null;
      // Identity only. Possession of this identifier grants no access.
      active = { ...choice, createdMs: nowMs, link: ++generation };
      return active.link;
    },
    read(link, actor, content, nowMs) {
      if (!allows(link, actor, content, nowMs)) return null;
      return { media: Buffer.from(pixels), comments: structuredClone(comments) };
    },
    comment(link, actor, content, nowMs, atMs) {
      if (!allows(link, actor, content, nowMs) || active.right !== "comment") return "denied";
      if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs >= durationMs) return "invalid_time";
      comments.push({ content, author: actor, atMs, text: "demo" });
      return "added";
    },
    revoke(actor) {
      if (actor !== "owner" || !active) return "denied";
      active = undefined;
      comments.length = 0;
      return "revoked";
    },
  };
}

export function evaluateSharing() {
  const trial = shareTrial();
  const choice = { recipient: "guest", content: asset, right: "comment", expiresMs: 5000 };
  const access = (id, actor, nowMs) => trial.read(id, actor, asset, nowMs)?.media.length ?? 0;
  const defaultBytes = access(1, "guest", 0);
  const view = trial.issue("owner", { ...choice, right: "view" }, 0);
  const viewerComment = trial.comment(view, "guest", asset, 1, 500);
  const revokeView = trial.revoke("owner");
  const link = trial.issue("owner", choice, 100);
  const audit = {
    defaultBytes,
    viewerComment,
    revokeView,
    oldLinkBytes: access(view, "guest", 100),
    strangerBytes: access(link, "other", 101),
    oldRevisionBytes: trial.read(link, "guest", "covered-v6", 102)?.media.length ?? 0,
    comment: trial.comment(link, "guest", asset, 103, 1999),
    pastEnd: trial.comment(link, "guest", asset, 104, 2000),
  };
  const copy = trial.read(link, "guest", asset, 105);
  const expired = shareTrial();
  const other = expired.issue("owner", choice, 100);
  return {
    ...audit,
    derivativeBytes: copy.media.length,
    commentBytes: bytes(copy.comments),
    expiryBytes: expired.read(other, "guest", asset, 5000)?.media.length ?? 0,
    revoke: trial.revoke("owner"),
    afterRevokeBytes: access(link, "guest", 106),
    revokedComment: trial.comment(link, "guest", asset, 107, 0),
    retainedBytes: copy.media.length,
  };
}

// Evaluate a deliberately small subset of StudioTimeline style values.
// No free-form strings, filenames, resources or generic object merge.
const style = { backdrop: "mint", motion: "smooth", cursorStyle: "classic", padding: 0.1, radius: 24 };
const packageV1 = { formatVersion: 1, style };

export function parseStyle(value) {
  if (value?.formatVersion !== 1 || Object.keys(value).length !== 2 || !value.style) return null;
  const { backdrop, motion, cursorStyle, padding, radius } = value.style;
  if (
    Object.keys(value.style).length !== 5 ||
    !["mint", "dusk"].includes(backdrop) ||
    !["smooth", "instant"].includes(motion) ||
    !["classic", "dot"].includes(cursorStyle) ||
    !Number.isFinite(padding) ||
    padding < 0 ||
    padding > 0.2 ||
    !Number.isFinite(radius) ||
    radius < 0 ||
    radius > 120
  )
    return null;
  return { backdrop, motion, cursorStyle, padding, radius };
}

export function presetTrial() {
  let version = 0;
  let current;
  return {
    publish(actor, base, payload) {
      if (actor !== "owner") return "denied";
      if (base !== version) return "conflict";
      const next = parseStyle(payload);
      if (!next) return "invalid";
      current = next;
      version++;
      return "saved";
    },
    get(actor) {
      return current && actor === "member" ? { version, style: { ...current } } : null;
    },
    withdraw(actor) {
      if (!current || actor !== "owner") return "denied";
      current = null;
      version++;
      return "withdrawn";
    },
  };
}

export function evaluatePresets() {
  const trial = presetTrial();
  const audit = {
    readerWrite: trial.publish("member", 0, packageV1),
    publish: trial.publish("owner", 0, packageV1),
    stale: trial.publish("owner", 0, packageV1),
    unknownVersion: trial.publish("owner", 1, { ...packageV1, formatVersion: 2 }),
    privateField: trial.publish("owner", 1, { ...packageV1, style: { ...style, masks: [] } }),
    stranger: trial.get("stranger"),
  };
  const copy = trial.get("member");
  const original = { backdrop: "dusk", clips: [{ id: "demo", masks: [reviewed.text], locked: true }] };
  const applied = { ...original, ...copy.style };
  const withdraw = trial.withdraw("owner");
  const history = [structuredClone(original), applied];
  const changed = history.pop();
  return {
    ...audit,
    bytes: bytes(packageV1),
    hundredBytes: bytes(Array(100).fill(packageV1)),
    applied: changed.backdrop,
    clipsPreserved: JSON.stringify(original.clips) === JSON.stringify(changed.clips),
    withdraw,
    afterWithdraw: trial.get("member"),
    retained: copy.style.backdrop,
    undo: history[0].backdrop,
  };
}
