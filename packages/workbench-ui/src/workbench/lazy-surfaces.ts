// Shared lazy Workbench tab & inspector surfaces.
// Sharing one `deferredSurface` / `recoverableLazy` wrapper across Workbench, Companion, Right Sidebar,
// and the preload engine ensures preloaded chunks render synchronously on frame 0 everywhere.
import type { HostStore } from "@ramulus/client";
import { createElement } from "react";
import { storeBuild } from "../plugins/channel.ts";
import { deferredSurface, recoverableLazy, SurfacePending } from "../ui/lazy-chunk.tsx";
import { ThreadPanePending } from "./ThreadLoading.tsx";

export const PluginTab = storeBuild
  ? null
  : deferredSurface(() => import("../plugins/PluginTab.tsx").then((m) => ({ default: m.PluginTab })));
export const TeamTab = deferredSurface(
  () => import("./teams/TeamTab.tsx").then((m) => ({ default: m.TeamTab })),
  createElement(SurfacePending, { labelKey: "team.loading" }),
);
export const FileView = deferredSurface(
  () => import("./FileView.tsx").then((m) => ({ default: m.FileView })),
  createElement(SurfacePending, { labelKey: "file.loading" }),
);
export const DiffView = deferredSurface(
  () => import("./DiffView.tsx").then((m) => ({ default: m.DiffView })),
  createElement(SurfacePending, { labelKey: "changes.loadingDiff" }),
);
export const WorktreeDiffView = deferredSurface(
  () => import("./WorktreeDiffView.tsx").then((m) => ({ default: m.WorktreeDiffView })),
  createElement(SurfacePending, { labelKey: "changes.loadingDiff" }),
);
export const TerminalView = recoverableLazy(() => import("./TerminalView.tsx"));
export const BrowserView = deferredSurface(() => import("./BrowserView.tsx").then((m) => ({ default: m.BrowserView })));
export const DevicesView = deferredSurface(() => import("./DevicesView.tsx").then((m) => ({ default: m.DevicesView })));
export const ComputerTabView = deferredSurface(() =>
  import("../computer/ComputerTabView.tsx").then((m) => ({ default: m.ComputerTabView })),
);
export const ContextInspector = deferredSurface(() =>
  import("./ContextInspector.tsx").then((m) => ({ default: m.ContextInspector })),
);
export const GoalEditorView = deferredSurface(() =>
  import("./GoalEditorView.tsx").then((m) => ({ default: m.GoalEditorView })),
);
export const GraphView = deferredSurface(() => import("./GraphView.tsx").then((m) => ({ default: m.GraphView })));
export const ProjectDetail = deferredSurface(() =>
  import("./ProjectDetail.tsx").then((m) => ({ default: m.ProjectDetail })),
);
export const ChangesPanel = deferredSurface(
  () => import("./ChangesPanel.tsx").then((m) => ({ default: m.ChangesPanel })),
  createElement(SurfacePending, { variant: "sidebar" }),
);
export const Conversation = deferredSurface(
  () => import("./Conversation.tsx").then((m) => ({ default: m.Conversation })),
  createElement(ThreadPanePending),
);
export const preloadConversation = () => Conversation.preload();

/** Populate the local tier without starting a module download or a Host request. */
export function warmConversationCache(host: HostStore, agentId: string) {
  return host.loadConversation(agentId, { silent: true, prefetch: true, intent: "viewport" });
}

/** A finger landing on a card may be the start of a swipe. */
export function prepareConversationPress(host: HostStore, agentId: string, pointerType: string) {
  if (pointerType !== "touch" && pointerType !== "pen") return prefetchConversation(host, agentId, "commit");
  void warmConversationCache(host, agentId);
  return preloadConversation();
}

/** Start both halves of a conversation visit before the tab is selected. */
export function prefetchConversation(host: HostStore, agentId: string, intent: "hover" | "commit") {
  const surface = preloadConversation();
  void host.loadConversation(agentId, { silent: true, prefetch: true, intent });
  return surface;
}

export const NewAgentDraft = deferredSurface(() =>
  import("./NewAgent.tsx").then((m) => ({ default: m.NewAgentDraft })),
);
export const WorkbenchRight = deferredSurface(
  () => import("./Right.tsx").then((m) => ({ default: m.WorkbenchRight })),
  createElement(SurfacePending, { variant: "sidebar" }),
);
