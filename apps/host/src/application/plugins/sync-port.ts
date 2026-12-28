import type { PluginSourceBundle, PluginSyncAccount, PluginSyncItem, PluginSyncRepo } from "@ramulus/core";

export interface SyncReader {
  readonly head: string;
  readonly entries: string[];
  history(): Promise<string[]>;
  read(id: string): Promise<PluginSourceBundle | undefined>;
}
export interface SyncSession {
  readonly account: PluginSyncAccount;
  repositories(page: number): Promise<{ repositories: PluginSyncRepo[]; more: boolean }>;
  create(check: () => void): Promise<PluginSyncRepo>;
  open(repo: PluginSyncRepo, commit?: string): Promise<SyncReader>;
  commit(repo: PluginSyncRepo, head: string, items: PluginSyncItem[], check: () => void): Promise<string>;
}
export type PersonalGithub = (signal: AbortSignal) => Promise<SyncSession>;
