import type { CachedCompanionMessagesRecord, ClientCacheStorage } from "./local-cache.ts";

// Private write conditions never enter the stored record or the public cache API.
export const companionWrite = Symbol("companionWrite");
export type CompanionMessageWrite = Omit<CachedCompanionMessagesRecord, "scope" | "cachedAt"> & {
  [companionWrite]?: {
    deferred?: boolean;
    expireThrough?: number | undefined;
    isCurrent?: (() => boolean) | undefined;
  };
};

// Only a signed path approval may establish a bridge between generations.
// The shell can allocate its new generation inside saveBinding.
export interface MailApproval {
  owner: string;
  token: string;
  policy: string;
  current: () => boolean;
}
export const stageCompanionMail = Symbol("stageCompanionMail");
export const resumeCompanionMail = Symbol("resumeCompanionMail");
export const moveCompanionMail = Symbol("moveCompanionMail");
export type CompanionCache = ClientCacheStorage & {
  [stageCompanionMail]?: (approval: MailApproval, from: string, target: string | null) => Promise<void>;
  [resumeCompanionMail]?: (approval: MailApproval, to: string, generation: string) => void;
  [moveCompanionMail]?: (from: string, to: string) => Promise<void>;
};
