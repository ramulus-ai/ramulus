import type { PluginInstallation, PluginRun } from "./protocol.ts";
import { type PluginFrame, type PluginNode, presentPluginFrame } from "./views.ts";

// The ordinary wire schemas have already validated sizes, types and node identity.
// New optional fields must not silently enter the paired view.
export function remotePluginInstallation(item: PluginInstallation, workspaceId: string) {
  const {
    installationId,
    workspaceId: workspace,
    generation,
    digest,
    title,
    origin,
    status,
    actions,
    entry,
    view,
    ...extra
  } = item;
  return (
    !Object.keys(extra).length &&
    workspace === workspaceId &&
    workspace !== "plugin-home" &&
    installationId !== "builtin-changes-ranking" &&
    generation > 0 &&
    !!digest &&
    !!title &&
    origin === "private" &&
    status === "active" &&
    actions.length === 1 &&
    actions[0] === "open" &&
    entry === "script" &&
    view === "open"
  );
}

const inert = new Set(["panel", "list", "stack", "text", "notice", "badge", "meter", "table"]);
function displayOnly(node: PluginNode): boolean {
  return inert.has(node.kind) && (!("children" in node) || node.children.every(displayOnly));
}

/** Host projection. No callbacks, input values, page references or action destinations cross the wire. */
export function remotePluginFrame(frame: PluginFrame): PluginFrame | undefined {
  if (frame.offlinePage) return;
  function snapshot(node: PluginNode): PluginNode {
    if ("children" in node) return { ...node, children: node.children.map(snapshot) };
    if ("event" in node || node.kind === "actionLink" || node.kind === "progress")
      return { kind: "text", key: node.key, text: node.label };
    if (node.kind === "diff") return { kind: "text", key: node.key, text: node.after };
    if (node.kind === "webView" && node.actionId) {
      const { actionId: _, ...page } = node;
      return page;
    }
    return node;
  }
  return presentPluginFrame({ ...frame, root: snapshot(frame.root) }, inert) ?? undefined;
}

/** Validate the actual response without trying to repair a more powerful or incompatible frame in the client. */
export function remotePluginRun(run: PluginRun, workspaceId: string, runId: string) {
  const {
    runId: id,
    workspaceId: workspace,
    installationId,
    generation,
    actionId,
    mode,
    status,
    frame,
    diagnostic,
    seq: _,
    ...extra
  } = run;
  if (
    Object.keys(extra).length ||
    id !== runId ||
    workspace !== workspaceId ||
    workspace === "plugin-home" ||
    installationId === "builtin-changes-ranking" ||
    actionId !== "open" ||
    mode !== "read" ||
    status === "awaitingUser" ||
    (diagnostic && Object.keys(diagnostic).some((key) => !["code", "retry", "retryAt"].includes(key)))
  )
    return false;
  if (!frame) return status !== "succeeded" || !!diagnostic;
  return (
    status === "succeeded" &&
    !frame.offlinePage &&
    frame.instance === id &&
    frame.generation === generation &&
    frame.root.kind === "panel" &&
    displayOnly(frame.root)
  );
}
