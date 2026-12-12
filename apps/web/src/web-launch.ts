import { encodeHostInvitation, parseHostInviteInput } from "@ramulus/client";

const REMOTE_PATH_RE = /^\/(?:invite|app|remote)(?:\/|$)/i;

interface SavedLayoutPaneLike {
  kind?: unknown;
  id?: unknown;
  tabs?: unknown;
  act?: unknown;
  a?: SavedLayoutPaneLike;
  b?: SavedLayoutPaneLike;
}

function findSavedPane(node: SavedLayoutPaneLike | undefined, targetId: string): SavedLayoutPaneLike | null {
  if (!node || typeof node !== "object") return null;
  if (node.kind === "pane") return node.id === targetId ? node : null;
  return findSavedPane(node.a, targetId) ?? findSavedPane(node.b, targetId);
}

export type SavedActiveTarget = { kind: "agent"; id: string } | { kind: "pet"; id: string };

function readGroupActiveKey(group: { root?: SavedLayoutPaneLike; focus?: unknown } | undefined): string | null {
  if (!group?.root || typeof group.focus !== "string") return null;
  const pane = findSavedPane(group.root, group.focus);
  if (!pane || !Array.isArray(pane.tabs)) return null;
  const act = typeof pane.act === "number" && pane.act >= 0 ? pane.act : 0;
  const activeKey = pane.tabs[act] ?? pane.tabs[0];
  return typeof activeKey === "string" ? activeKey : null;
}

/** Reads the previously focused `agent:<id>` or `pet:<id>` tab from persisted Workbench UI state for cold-boot prefetch. */
export function readSavedActiveTarget(storageKey: string): SavedActiveTarget | null {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const state = (parsed.state && typeof parsed.state === "object" ? parsed.state : parsed) as {
      dest?: unknown;
      active?: unknown;
      selectedPetRef?: { petId?: unknown } | null;
      groups?: Record<string, unknown>;
    };
    const dest = typeof state.dest === "string" ? state.dest : "workbench";
    const parseKey = (key: string | null | undefined): SavedActiveTarget | null => {
      if (typeof key !== "string") return null;
      if (key.startsWith("agent:") && key.length > 6) return { kind: "agent", id: key.slice(6) };
      if (key.startsWith("pet:") && key.length > 4) {
        const petId = key.slice(4).split(":")[0];
        if (petId) return { kind: "pet", id: petId };
      }
      return null;
    };
    const asGroup = (val: unknown): { root?: SavedLayoutPaneLike; focus?: unknown } | undefined =>
      val && typeof val === "object" ? (val as { root?: SavedLayoutPaneLike; focus?: unknown }) : undefined;
    if (dest === "pet") {
      for (const [groupKey, groupVal] of Object.entries(state.groups ?? {})) {
        if (groupKey === "pet" || groupKey.startsWith("pet@")) {
          const hit = parseKey(readGroupActiveKey(asGroup(groupVal)));
          if (hit) return hit;
        }
      }
      const selectedPetId =
        typeof state.selectedPetRef?.petId === "string" && state.selectedPetRef.petId.trim()
          ? state.selectedPetRef.petId.trim()
          : null;
      if (selectedPetId) return { kind: "pet", id: selectedPetId };
    }
    const wbHit = parseKey(readGroupActiveKey(asGroup(state.groups?.workbench)));
    if (wbHit) return wbHit;
    const legacyPaneId = typeof state.groups?.activePaneId === "string" ? state.groups.activePaneId : null;
    const legacyPanes =
      state.groups?.panes && typeof state.groups.panes === "object"
        ? (state.groups.panes as Record<string, { active?: unknown }>)
        : undefined;
    const legacyActive = (legacyPaneId ? legacyPanes?.[legacyPaneId]?.active : undefined) ?? state.active;
    return parseKey(typeof legacyActive === "string" ? legacyActive : null);
  } catch {
    /* ignore restricted or corrupt storage */
  }
  return null;
}

/** Reads the previously focused `agent:<id>` tab from persisted Workbench UI state for cold-boot prefetch. */
export function readSavedActiveAgentId(storageKey: string): string | null {
  const target = readSavedActiveTarget(storageKey);
  return target?.kind === "agent" ? target.id : null;
}

export interface WebRemoteModeDetection {
  remote: boolean;
  initialInvite: string | null;
}

export function extractInviteFromLocation(loc: Pick<Location, "href" | "pathname" | "search" | "hash">): string | null {
  const fullParsed = parseHostInviteInput(loc.href);
  if (fullParsed.kind === "invitation") {
    return encodeHostInvitation(fullParsed.invitation);
  }
  const rawHash = loc.hash.replace(/^#/, "").trim();
  if (rawHash) {
    const hashCandidate = rawHash.startsWith("invite=")
      ? rawHash.slice("invite=".length)
      : rawHash.startsWith("token=")
        ? rawHash.slice("token=".length)
        : rawHash;
    let decoded = hashCandidate;
    try {
      decoded = decodeURIComponent(hashCandidate);
    } catch {
      // Keep raw candidate if not URI-encoded
    }
    const parsedHash = parseHostInviteInput(decoded);
    if (parsedHash.kind === "invitation") {
      return encodeHostInvitation(parsedHash.invitation);
    }
    if (!decoded.startsWith("ramulus-invite:")) {
      const prefixed = parseHostInviteInput(`ramulus-invite:${decoded}`);
      if (prefixed.kind === "invitation") {
        return encodeHostInvitation(prefixed.invitation);
      }
    }
  }
  return null;
}

export function detectWebRemoteMode(
  loc: Pick<Location, "href" | "pathname" | "search" | "hash"> = window.location,
  doc: Pick<Document, "querySelector"> = document,
  envMode = import.meta.env.VITE_RAMULUS_WEB_MODE as string | undefined,
): WebRemoteModeDetection {
  const initialInvite = extractInviteFromLocation(loc);
  const metaRemote =
    doc.querySelector('meta[name="ramulus-web-mode"]')?.getAttribute("content")?.trim().toLowerCase() === "remote";
  const envRemote = envMode?.trim().toLowerCase() === "remote";
  const pathRemote = REMOTE_PATH_RE.test(loc.pathname);
  return {
    remote: Boolean(initialInvite || metaRemote || envRemote || pathRemote),
    initialInvite,
  };
}
