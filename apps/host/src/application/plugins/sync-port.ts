import type {
  PluginSourceBundle,
  PluginSyncAccount,
  PluginSyncItem,
  PluginSyncReply,
  PluginSyncRepo,
} from "@ramulus/core";

type HistoryPage = Pick<Extract<PluginSyncReply, { type: "browse" }>, "cursor" | "history" | "more">;

export interface SyncReader {
  readonly head: string;
  /** Whether the selected commit is the verified default branch tip. */
  readonly current: boolean;
  readonly entries: string[];
  history(cursor?: HistoryPage["cursor"]): Promise<HistoryPage>;
  read(id: string): Promise<{ remote: PluginSourceBundle; remoteKind: "file" | "directory" } | undefined>;
}
export interface SyncSession {
  readonly account: PluginSyncAccount;
  /** Reject a changed or signed-out login before returning private data or saving it locally. */
  confirmCredential(): Promise<void>;
  repositories(page: number): Promise<{ repositories: PluginSyncRepo[]; more: boolean }>;
  create(check: () => void): Promise<PluginSyncRepo>;
  open(repo: PluginSyncRepo, commit?: string): Promise<SyncReader>;
  commit(repo: PluginSyncRepo, head: string, items: PluginSyncItem[], check: () => void): Promise<string>;
}
export type PersonalGithub = (signal: AbortSignal) => Promise<SyncSession>;
