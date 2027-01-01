import type { ReactNode } from "react";
import type { WorkbenchPlatform } from "../../platform.ts";
import { ImageLightboxProvider } from "./ImageLightbox.tsx";
import { MediaPreviewProvider } from "./MediaPreviewOverlay.tsx";

/** Portals belong to the lifetime of the view that granted access to their bytes. */
export function MediaOverlays({ platform, children }: { platform: WorkbenchPlatform; children: ReactNode }) {
  return (
    <ImageLightboxProvider platform={platform}>
      <MediaPreviewProvider platform={platform}>{children}</MediaPreviewProvider>
    </ImageLightboxProvider>
  );
}
