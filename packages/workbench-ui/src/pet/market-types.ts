// Frozen prop contract between Pet destination shell (M3B) and Unified Marketplace view (M3C).
import type { PetMarketPack, PetMarketPackCategory } from "@ramulus/core";

export type PetMarketFilterCategory = PetMarketPackCategory | "all";

export interface PetMarketViewProps {
  hostId: string | null;
  petId: string | null;
  petName: string;
  initialCategory?: PetMarketFilterCategory;
  onAdopted?: (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => void;
  onOpenWizard?: (pack: PetMarketPack, target: "host_shared" | "pet_scoped") => void;
  onOpenTalk?: () => void;
  onExportedTemplate?: (packId: string) => void;
  className?: string;
}
