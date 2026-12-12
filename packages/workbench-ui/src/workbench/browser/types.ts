import type {
  BrowserElementRect,
  BrowserHoverHit,
  BrowserInspectedElement,
  BrowserInspectionTarget,
} from "../../platform.ts";
import type { BrowserViewportPreset } from "../../state/ui-store.ts";

export type CaptureMode = "off" | "grab" | "annotate" | "draw";
export type DrawTool = "pen" | "arrow" | "rect" | "highlight";

export interface BrowserCaptureDockHandle {
  /** Imperatively move/update the hover highlight & HUD without triggering React re-renders. */
  setHoverHit(hit: BrowserHoverHit | null): void;
}

export interface DrawPoint {
  x: number;
  y: number;
}

export interface DrawStroke {
  id: string;
  tool: DrawTool;
  color: string;
  width: number;
  points: DrawPoint[];
}

export interface BrowserViewportSpec {
  id: Exclude<BrowserViewportPreset, "custom">;
  width: number | null;
  height: number | null;
  rotatable: boolean;
}

export interface SuggestedSite {
  url: string;
  title: string;
  favicon: string | null;
  host: string;
  source: "bookmark" | "history";
}

export interface OmniboxSuggestion {
  id: string;
  kind: "server" | "history" | "bookmark" | "navigate" | "search";
  title: string;
  subtitle: string;
  url: string;
  favicon?: string | null;
  live?: boolean;
}

export interface BrowserSurfaceHandle {
  navigate(url: string): void;
  goBack(): void;
  goForward(): void;
  reload(ignoreCache?: boolean): void;
  stop(): void;
  setZoom(factor: number): void;
  getGuestId(): number | null;
  inspectLocalAt(target: BrowserInspectionTarget): BrowserInspectedElement | null;
  inspectLocalHover(x: number, y: number): BrowserHoverHit | null;
  measureLocalLocked(depth: number): BrowserElementRect | null;
  captureLocalFallback?(rect?: { x: number; y: number; width: number; height: number }): Promise<{
    dataUrl: string;
    width: number;
    height: number;
  } | null>;
}

export interface BrowserLoadError {
  code: number;
  description: string;
  url: string;
}
