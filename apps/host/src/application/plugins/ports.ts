import type {
  LibraryPluginEntry,
  PluginCapability,
  PluginChanges,
  PluginDraft,
  PluginEvent,
  PluginInstallation,
  PluginProposal,
  PluginWorkspaceChange,
} from "@ramulus/core";

export interface PluginFileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface PluginFileOperations {
  resolveWorkspaceDirectory(root: string, rel?: string): Promise<{ root: string; abs: string; rel: string }>;
  resolveMutationTarget(root: string, rel: string): Promise<{ root: string; abs: string; rel: string }>;
  readWorkspaceTree(
    root: string,
    options?: { maxFiles?: number; maxDepth?: number; signal?: AbortSignal },
  ): Promise<{ tree: { files: string[]; truncated: boolean }; etag: string }>;
  readText(root: string, rel: string): Promise<{ text: string | null; truncated: boolean; version: string }>;
  lstat(path: string): Promise<PluginFileStat | null>;
  readDirectory(path: string): Promise<string[]>;
  applyWorkspaceChange(root: string, change: PluginWorkspaceChange, check: () => void): Promise<void>;
}

/** JSON metadata on a committed Library generation. Never sent to an Agent. */
export interface BundleMember {
  key: string;
  id: string;
  revision: number;
  name: string;
  resourceDigest: string;
  skillDigest?: string;
  retired?: boolean;
  paused?: boolean;
}

export interface BundleVersion {
  record: LibraryPluginEntry;
  digest: string;
  members: BundleMember[];
  removed?: boolean;
}

export interface SkillDelivery {
  name: string;
  before: string | null;
  after: string | null;
}

export interface PendingDelivery extends SkillDelivery {
  id: string;
  generation: number;
  status: "pending" | "needsAttention";
}

export interface BundleHead extends BundleVersion {
  generation: number;
}

export interface PluginStateKey {
  installation: string;
  workspace: string;
  subject: string;
  key: string;
}

export interface PluginRemoval {
  generation: number;
  operator: string;
  deleteData: boolean;
  draftOwner?: string;
}

export interface PluginStateValue {
  revision: number;
  value: string;
}

/** All mutations join the calling Host transaction. No implicit filesystem effects. */
export type PluginRecordKind =
  | "nativeObject"
  | "nativeSwap"
  | "nativeDeferred"
  | "agentSource"
  | "queuedSource"
  | "automation"
  | "turnHook"
  | "draftScope"
  | "runScope"
  | "safety"
  | "sync"
  | "toolAccess"
  | "deviceAccess"
  | "hostTrust"
  | "hostBudget"
  | "health"
  | "activity"
  | "buildHistory"
  | "draft"
  | "revision"
  | "source"
  | "upload"
  | "build"
  | "program"
  | "installation"
  | "proposal"
  | "operation"
  | "run"
  | "recent"
  | "activation"
  | "approval"
  | "effect";
export interface PluginRecord {
  workspace: string;
  owner: string;
  kind: PluginRecordKind;
  id: string;
  data: unknown;
}
type WithoutSeq<T> = T extends PluginEvent ? Omit<T, "seq"> : never;
export type PluginUpdate = WithoutSeq<PluginEvent>;

export interface PluginRunAudit {
  at: number;
  actor: "operator" | "agent" | "device";
  digest: string;
  capabilities: readonly PluginCapability[];
  preview: boolean;
  commandId?: string;
}

export type DraftSummary = Pick<PluginDraft, "draftId" | "title" | "revision" | "status" | "progress"> & {
  sourceCredit?: PluginInstallation["sourceCredit"];
  modifiedSinceImport?: true;
};

export type RegistryDraft = Pick<PluginDraft, "draftId" | "title" | "revision" | "sourceDigest"> & {
  sourceOrigin: unknown;
  registryRevision: number | null;
  scope: Pick<PluginRecord, "data" | "owner"> | null;
};

export interface PluginStore {
  /** Connection-local change stamp for installation, system trust and safety records. */
  trustRevision(): string;
  /** Authorship is Host-wide. A workspace scopes execution, never the draft quota. */
  draftSummaries(workspace: string, owner: string, personalOnly?: boolean): DraftSummary[];
  draftScopes(owner: string): { draftId: string; scope: Pick<PluginRecord, "data" | "owner"> | null }[];
  registryDrafts(owner: string): RegistryDraft[];
  countDrafts(workspace: string, owner: string): number;
  latestProposal(
    workspace: string,
    owner: string,
    draft: string,
    generation: number,
    now: number,
  ): PluginProposal | null;
  expireApprovals(draftId: string, now: number): void;
  collectApprovals(workspace: string, now: number): void;
  hasAgentActivity(): boolean;
  saveRun(row: PluginRecord, now: number, initial?: PluginRunAudit): void;
  collectRuns(now: number, before: number, live: ReadonlySet<string>): boolean;
  usage(workspace: string, kind: PluginRecordKind, owner: string): { count: number; bytes: number };
  /** Unprojected head, for preserving or retiring a draft's sample inside a write transaction only. */
  draftHead(id: string): PluginRecord | null;
  /** Host definitions are projected into the requested execution context. Runs and grants stay local to it. */
  record(workspace: string, kind: PluginRecordKind, id: string): PluginRecord | null;
  records(kind: PluginRecordKind, workspace?: string, idPrefix?: string): PluginRecord[];
  hasOtherEffect(workspace: string, id: string): boolean;
  pending(kind: "run" | "effect" | "draft"): PluginRecord[];
  expireUploads(workspace: string, owner: string, now: number): void;
  collectDraft(
    workspace: string,
    owner: string,
    id: string,
    oldest: number,
    protectedRevisions: readonly number[],
    now: number,
  ): number[];
  saveRecord(record: PluginRecord, insertOnly?: boolean): void;
  eraseRecord(workspace: string, kind: PluginRecordKind, id: string): void;
  deleteDraft(workspace: string, owner: string, draftId: string, now: number): void;
  activePrivateInstallations(): { workspace: string; id: string }[];
  recoveryGenerations(workspace: string, installation: string, since?: number): Iterable<number>;
  collectOwnerPrograms(workspace: string, owner: string, now: number): void;
  collectPrograms(workspace: string, installation: string, now: number): void;
  /** For an absent installation only. Null means the prior owner or history cannot be verified. */
  initialGeneration(workspace: string, installation: string, subject: string): number | null;
  stateLocked(workspace: string, installation: string): boolean;
  dataBytes(workspace: string, installation: string): number;
  /** Management covers every context, including archived workspaces and locked journals. */
  dataScopes(installation: string): string[];
  totalDataBytes(installation: string): number;
  recordRemoval(workspace: string, installation: string, removal: PluginRemoval): void;
  deleteData(workspace: string, installation: string): void;
  deleteAllData(installation: string): void;
  /** Draft and installation events are shared by default. Pass false for a
   * local grant change, or true for an access change affecting the whole Host. */
  notify(audience: string, update: PluginUpdate, global?: boolean): number;
  changes(workspace: string, audience: string, since: number, includeAgentEvents?: boolean): PluginChanges;
  bundles(): BundleHead[];
  bundle(name: string): BundleHead | null;
  deliveredBundles(name: string, beforeGeneration: number): BundleHead[];
  referencesNativeObject(digest: string): boolean;
  pendingNativeObjects(before: number): PluginRecord[];
  activateBundle(previous: number, version: BundleVersion, deliveries: readonly SkillDelivery[]): number;
  skillRevision(entryId: string, revision: number): string | null;
  skillProjection(entryId: string, revision: number): string | null;
  hasSkillDigest(entryId: string, digest: string): boolean;
  pendingDeliveries(): PendingDelivery[];
  finishDelivery(item: PendingDelivery, result: "delivered" | "needsAttention"): void;
  privateFields(scope: Omit<PluginStateKey, "key">): Array<PluginStateValue & { key: string }>;
  state(key: PluginStateKey): PluginStateValue | null;
  setState(key: PluginStateKey, expectedRevision: number, value: string): number;
}
