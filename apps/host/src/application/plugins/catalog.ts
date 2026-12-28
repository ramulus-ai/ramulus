import {
  isPluginTextAction,
  PluginAction,
  type PluginCatalog,
  type PluginChangeSlot,
  type PluginCommand,
  type PluginDetails,
  PluginInstallation,
  type PluginSupport,
  storeRanking,
} from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import { sharedTools } from "./agent-tools.ts";
import { digestOf } from "./build.ts";
import { hasPluginCapability, type PluginActor, type PluginContext, pluginSessionPolicy, reject } from "./context.ts";
import { readPreferences } from "./preferences.ts";
import {
  canShareState,
  stateChange as compareState,
  hasPrivateState,
  inspectPrivateState,
  stateCompatible,
} from "./private-state.ts";
import { clearRecent, diagnosticRef, recentRuns } from "./recent.ts";
import { clearInstallationReferences, removedPackage } from "./removal.ts";
import {
  loadProgram,
  type PluginProgram,
  primaryAction,
  programDigest,
  programSource,
  selectionCapabilities,
  stateCapabilities,
} from "./scripts.ts";
import { checkSystemTrust } from "./system-trust.ts";
export type PluginPackage = PluginProgram & {
  installation: PluginInstallation;
  subjects: string[];
  draftRevision?: number;
  installedGeneration?: number;
  /** Previous generation supplying the content after an automatic recovery. */
  restoredGeneration?: number;
  /** Host commit time. Absent on earlier activations. */
  activatedAt?: number;
  buildRef?: string;
  approvalRef?: string;
  activationRef?: string;
  /** Scope of the human's original admission. Missing on pre-update installations. */
  updateScope?: string;
};

function canRestore(current: PluginPackage, candidate: PluginPackage) {
  return !!(
    current.script &&
    candidate.script &&
    canShareState(current, candidate) &&
    current.script.runtime === candidate.script.runtime &&
    current.script.view === candidate.script.view &&
    JSON.stringify(current.installation.actions) === JSON.stringify(candidate.installation.actions) &&
    JSON.stringify(current.script.actions) === JSON.stringify(candidate.script.actions)
  );
}

export const builtinRankingId = "builtin-changes-ranking";
const ranking = "changes-ranking" as const;
const rankingDigest = digestOf(JSON.stringify(ranking));

function builtin(workspaceId: string): PluginPackage {
  return {
    installation: {
      installationId: builtinRankingId,
      workspaceId,
      generation: 1,
      digest: rankingDigest,
      origin: "builtin",
      title: "plugins.ranking",
      status: "active",
      actions: ["open", "count"],
    },
    builtin: ranking,
    subjects: [],
  };
}

export function pluginAction(pkg: PluginPackage, id: string) {
  if (!pkg.installation.actions.includes(id)) reject("not_found");
  if (pkg.script) {
    const action = pkg.script.actions.find((action) => action.id === id);
    if (!action) reject("not_found");
    return PluginAction.parse(action);
  }
  if (pkg.builtin !== "changes-ranking" || pkg.installation.origin !== "builtin" || (id !== "open" && id !== "count"))
    reject("incompatible_contract");
  const count = id === "count";
  const uses = ["workspace.changes.read"];
  const properties: Record<string, unknown> = {};
  if (count) properties.staged = { kind: "boolean" };
  else properties.includeTests = { kind: "optional", inner: { kind: "boolean" } };
  return PluginAction.parse({
    id,
    uses,
    optionalUses: [],
    effects: ["read"],
    examples: [],
    slots: count
      ? ["agent.action", "cli"]
      : ["workspace.panel", "palette", "conversation.result", "selection", "agent.action", "cli"],
    input: { kind: "object", properties },
    output: {
      kind: "object",
      properties: count
        ? { total: { kind: "integer", min: 0 } }
        : {
            rows: {
              kind: "array",
              maxItems: 100,
              items: {
                kind: "object",
                properties: {
                  path: { kind: "string" },
                  area: { kind: "enum", values: ["staged", "unstaged"] },
                  lines: { kind: "integer", min: 0 },
                },
              },
            },
            missing: { kind: "integer", min: 0 },
            truncated: { kind: "integer", min: 0 },
          },
    },
    entries: [{ kind: "builtin", id: ranking, requires: uses }],
  });
}

/** Only clients opting in to availability hints can receive a partial catalog.
 * Node kinds narrow presentation alone, never authorization. */
export type ActionAvailability = {
  textActions?: boolean;
  nodes?: ReadonlySet<string>;
  restoreStatus?: boolean;
  recoveryInfo?: boolean;
  runTrace?: boolean;
};

function missingView(pkg: PluginPackage, action: string, nodes: ReadonlySet<string>) {
  if (pkg.script) return pkg.script.view && action === "open" && !nodes.has("panel");
  return (
    action === "open" && (!nodes.has("panel") || (!nodes.has("meter") && !nodes.has("text")) || !nodes.has("toggle"))
  );
}

type GenerationChange = "system-update" | "update" | "reset" | "withdraw" | "recovery";
type OnGenerationChange = (next: PluginPackage, change: GenerationChange) => void;

export class PluginCatalogService {
  readonly #ctx: PluginContext;
  readonly #changed: OnGenerationChange | undefined;
  constructor(ctx: PluginContext, changed?: OnGenerationChange) {
    this.#ctx = ctx;
    this.#changed = changed;
  }

  guard(actor: PluginActor, pkg: PluginPackage) {
    if (pkg.installation.origin !== "builtin" && this.#ctx.safety(pkg.installation.workspaceId).enabled)
      reject("permission_denied");
    const { workspaceId, installationId, origin, digest } = pkg.installation;
    if (!this.acceptsEntry(actor, pkg)) reject("unsupported_channel");
    if (this.#ctx.repo.plugins.stateLocked(workspaceId, installationId)) reject("state_conflict");
    if (origin === "private" && programDigest(pkg) !== digest) reject("digest_mismatch");
    if (pkg.script) {
      if (origin !== "private" || pkg.installation.entry !== "script") reject("unsupported_channel");
      if (this.#ctx.options.scripts?.runtime !== pkg.script.runtime) reject("isolation_unavailable");
    } else if (pkg.installation.entry === "script") reject("digest_mismatch");
    if (
      origin !== "builtin" &&
      this.#ctx.repo.plugins.record(workspaceId, "health", `failed/${installationId}/${digest}`)
    )
      reject("health_failed");
  }
  /** A valid plan does not prove that the independent compiled bytes still
   * exist. Recheck them before changing the installed generation. */
  guardActivation(actor: PluginActor, pkg: PluginPackage) {
    this.guard(actor, pkg);
    if (pkg.script)
      loadProgram(this.#ctx.repo.plugins, pkg.installation.workspaceId, pkg.installation.installationId, pkg.script);
  }
  support(): PluginSupport {
    return {
      protocol: 1,
      sdkMajor: 1,
      sdkMinor: 2,
      hostApi: 1,
      views: [1],
      entries: [
        "builtin",
        ...(this.#ctx.options.scripts ? ["script" as const] : []),
        ...(this.#ctx.options.trusted ? ["host" as const] : []),
        ...(this.#ctx.options.operations ? ["toolRef" as const] : []),
      ],
      features: [
        "toggle",
        "area",
        "ranked-list",
        "count",
        "draft-watch",
        ...(this.#ctx.options.scheduling ? ["schedule-success-v1"] : []),
        ...(this.#ctx.options.isolateTurnHook ? ["turn-end-v1"] : []),
        ...(this.#ctx.options.personalGithub ? ["personal-github"] : []),
        ...(this.#ctx.options.directory ? ["private-directory"] : []),
        ...(this.#ctx.options.registry ? ["static-registry"] : []),
        ...(this.#ctx.options.readGithub ? ["github-source"] : []),
        ...(this.#ctx.options.verifySource ? ["private-source-bundle"] : []),
        ...(this.#ctx.options.scripts
          ? ["private-state", "stable-state-keys", "optional-steps", "view-uses", "tsx-children"]
          : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.pulls ? ["github-draft"] : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.models && this.#ctx.options.readSelectedFile
          ? ["model-review", ...(this.#ctx.options.models.delegate ? ["pi-review"] : [])]
          : []),
        ...(this.#ctx.options.scripts?.runTest && this.#ctx.options.readSelectedFile
          ? ["staged-test", ...(this.#ctx.options.scripts.stagedModules ? ["staged-modules"] : [])]
          : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.readSelectedFile ? ["staged-selection"] : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.applySelectedEdit ? ["patch-review"] : []),
      ],
      capabilities: [
        "workspace.changes.read",
        ...(this.#ctx.options.scripts && this.#ctx.options.workspaceRoot ? ["workspace.directory.read" as const] : []),
        ...(this.#ctx.options.trusted ? ["host.full" as const] : []),
        ...(this.#ctx.options.operations ? ["tool.invoke" as const, "connector.call" as const] : []),
        ...(this.#ctx.options.scripts ? stateCapabilities : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.pulls ? ["git.pr.draft" as const] : []),
        ...(this.#ctx.options.scripts && this.#ctx.options.readSelectedFile
          ? selectionCapabilities.filter(
              (cap) =>
                cap !== "workspace.directory.read" &&
                (cap !== "workspace.patch.apply" || !!this.#ctx.options.applySelectedEdit) &&
                (cap !== "model.request" || !!this.#ctx.options.models) &&
                (cap !== "agent.delegate" || !!this.#ctx.options.models?.delegate) &&
                (cap !== "task.run" || !!this.#ctx.options.scripts?.runTest),
            )
          : []),
      ],
    };
  }

  acceptsEntry(actor: PluginActor, pkg: PluginPackage) {
    const { origin, workspaceId } = pkg.installation;
    const { compiledFeatures } = pluginSessionPolicy(actor);
    if (origin === "builtin")
      return pkg.builtin === ranking && !pkg.script && storeRanking(pkg.installation, workspaceId);
    return origin === "private" && !!pkg.script && compiledFeatures.includes("private-script");
  }

  #canRead(actor: PluginActor, pkg: PluginPackage) {
    return (
      this.acceptsEntry(actor, pkg) &&
      (pkg.installation.origin === "builtin" ||
        (pkg.subjects.includes(actor.id) &&
          (!actor.upstream || actor.upstream.every((id) => pkg.subjects.includes(id)))))
    );
  }

  find(actor: PluginActor, workspace: string, id: string) {
    const stored = this.#ctx.repo.plugins.record(workspace, "installation", id);
    const pkg = stored ? (stored.data as PluginPackage) : id === builtinRankingId ? builtin(workspace) : null;
    return pkg && this.#canRead(actor, pkg) ? pkg : undefined;
  }

  lookup(actor: PluginActor, workspace: string, id: string) {
    const pkg = this.find(actor, workspace, id);
    if (!pkg || pkg.installation.status === "removed") reject("not_found");
    return pkg;
  }

  /** A tool grant never makes the recipient an author or an installation owner. */
  lookupAction(actor: PluginActor, workspace: string, id: string, action: string) {
    if (actor.kind !== "agent") return this.lookup(actor, workspace, id);
    const pkg = this.#ctx.repo.plugins.record(workspace, "installation", id)?.data as PluginPackage | undefined;
    if (!pkg) return this.lookup(actor, workspace, id);
    if (
      pkg.installation.status === "removed" ||
      !this.acceptsEntry(actor, pkg) ||
      !this.discover(actor, pkg)?.actions.includes(action)
    )
      reject("not_found");
    return pkg;
  }

  /** Optional steps are offered only after a local computation. Their own
   * leases and approval screens still decide whether each effect can run. */
  availableOptional(actor: PluginActor, action: PluginAction) {
    if (!action.optionalUses.length || actor.kind !== "operator" || actor.readOnly) return [];
    const supported = this.support().capabilities;
    return action.optionalUses.filter(
      (cap) =>
        (cap !== "task.run" || !!this.#ctx.options.scripts?.stagedModules) &&
        hasPluginCapability(actor, cap) &&
        supported.includes(cap),
    );
  }
  unavailableActions(pkg: PluginPackage) {
    const { installation, script } = pkg;
    if (!script) return [];
    if (this.#ctx.options.scripts?.runtime !== script.runtime) return installation.actions;
    const supported = new Set(this.support().capabilities);
    return installation.actions.filter((id) => {
      const action = script.actions.find((item) => item.id === id);
      return !action || action.uses.some((cap) => !supported.has(cap));
    });
  }

  // Discovery must match the live CLI grant. An Agent may still own a draft
  // or a portable action in the same installation after access is revoked.
  discover(actor: PluginActor, pkg: PluginPackage, availability?: ActionAvailability) {
    const item = this.present(pkg, availability);
    if (actor.kind !== "agent" || !pkg.script) return item;
    const entries = new Map(pkg.script.actions.map((action) => [action.id, action.entries[0]]));
    const member = this.#canRead(actor, pkg);
    const portable = member ? item.actions : sharedTools(this.#ctx, actor, pkg);
    const host = item.actions.some((id) => entries.get(id)?.kind === "host");
    if (!host && member && !item.actions.some((id) => entries.get(id)?.kind === "toolRef")) return item;
    let allowed = false;
    try {
      if (host) {
        checkSystemTrust(this.#ctx, actor, pkg);
        allowed = true;
      }
    } catch (error) {
      if (!(error instanceof CommandError) || error.code !== "permission_denied") throw error;
    }
    const actions = item.actions.filter((id) => {
      const entry = entries.get(id);
      return entry?.kind === "host" ? allowed && !entry.service : entry?.kind !== "toolRef" && portable.includes(id);
    });
    if (!actions.length) return undefined;
    const { unavailableActions, selectionActions, view, ...visible } = item;
    const selections = selectionActions?.filter((id) => actions.includes(id));
    const disabled = unavailableActions?.filter((id) => actions.includes(id));
    return {
      ...visible,
      actions,
      ...(view && actions.includes("open") ? { view } : {}),
      ...(selections?.length ? { selectionActions: selections } : {}),
      ...(disabled?.length ? { unavailableActions: disabled } : {}),
    };
  }

  present(pkg: PluginPackage, availability?: ActionAvailability) {
    const { workspaceId, installationId } = pkg.installation;
    const visible =
      availability?.recoveryInfo && pkg.restoredGeneration && pkg.installation.status === "active"
        ? { ...pkg.installation, restoredGeneration: pkg.restoredGeneration }
        : pkg.installation;
    if (this.#ctx.repo.plugins.stateLocked(workspaceId, installationId))
      return {
        ...pkg.installation,
        unavailable: "incompatible_contract" as const,
        ...(availability?.restoreStatus ? { dataLocked: true as const } : {}),
      };
    const disabled = this.unavailableActions(pkg);
    const nodes = availability?.nodes;
    const missing = nodes
      ? pkg.installation.actions.filter((id) => disabled.includes(id) || missingView(pkg, id, nodes))
      : disabled;
    if (!missing.length) return visible;
    if (availability && missing.length < pkg.installation.actions.length)
      return { ...visible, unavailableActions: missing };
    if (disabled.length < missing.length) return { ...pkg.installation, unavailable: "incompatible_contract" as const };
    return { ...pkg.installation, unavailable: "isolation_unavailable" as const };
  }

  #changeSlots(pkg: PluginPackage): PluginChangeSlot[] {
    const id = pkg.installation.actions[0];
    if (!id || programSource(pkg, [id]) !== "workspace.changes.read") return [];
    // Only a view that uses change metadata alone can run directly from a path.
    // File contents, settings and external effects require their own interaction.
    if (pkg.script && (!pkg.script.view || id !== "open")) return [];
    const action = pluginAction(pkg, id);
    if (
      action.uses.length !== 1 ||
      action.uses[0] !== "workspace.changes.read" ||
      action.optionalUses.length ||
      action.effects.some((effect) => effect !== "read")
    )
      return [];
    return action.slots.filter(
      (slot): slot is PluginChangeSlot =>
        slot === "selection" ||
        slot === "workspace.panel" ||
        (slot === "conversation.result" && action.slots.includes("selection")),
    );
  }

  list(
    actor: PluginActor,
    workspace: string,
    cursor = "",
    includeSlots = false,
    availability?: ActionAvailability,
  ): PluginCatalog {
    const items = new Map<string, PluginPackage>([[builtinRankingId, builtin(workspace)]]);
    const canManage = actor.kind === "operator" && !actor.readOnly;
    const retained: NonNullable<PluginCatalog["retained"]> = [];
    for (const row of this.#ctx.repo.plugins.records("installation", workspace)) {
      const pkg = row.data as PluginPackage;
      if (
        !this.#canRead(actor, pkg) &&
        !(actor.kind === "agent" && pkg.script && this.acceptsEntry(actor, pkg) && this.discover(actor, pkg))
      )
        continue;
      if (pkg.installation.status !== "removed" || canManage) items.set(row.id, pkg);
    }
    const page = [...items.keys()]
      .filter((key) => key > cursor)
      .sort()
      .slice(0, 51);
    const visible = page.slice(0, 50).flatMap((key) => {
      const pkg = items.get(key);
      if (!pkg) return [];
      if (pkg.installation.status === "removed") {
        const { installationId, title, generation, digest } = pkg.installation;
        const storedBytes = this.#ctx.repo.plugins.dataBytes(workspace, installationId);
        if (storedBytes) retained.push({ installationId, title, generation, digest, storedBytes });
        return [];
      }
      const discovered = this.discover(actor, pkg, availability);
      if (!discovered) return [];
      let item = discovered;
      if (
        availability?.textActions &&
        canManage &&
        pkg.script &&
        item.status === "active" &&
        !item.unavailable &&
        pkg.subjects.includes(actor.id) &&
        !this.#ctx.safety(workspace).enabled
      ) {
        const textActions = pkg.script.actions.flatMap((a) =>
          isPluginTextAction(a) &&
          a.input.kind === "string" &&
          item.actions.includes(a.id) &&
          !item.unavailableActions?.includes(a.id)
            ? [{ actionId: a.id, maxBytes: Math.min(16384, a.input.maxBytes ?? 16384) }]
            : [],
        );
        if (textActions.length) item = { ...item, textActions };
      }
      if (
        !includeSlots ||
        item.unavailable ||
        item.status !== "active" ||
        item.unavailableActions?.includes(item.actions[0] ?? "")
      )
        return [item];
      const changeSlots = this.#changeSlots(pkg);
      return [changeSlots.length ? { ...item, changeSlots, installedGeneration: pkg.installedGeneration ?? 1 } : item];
    });
    return {
      safeMode: this.#ctx.safety(workspace),
      canManage,
      ...(retained.length ? { retained } : {}),
      items: visible,
      cursor: page.length > 50 ? (page[49] ?? null) : null,
      seq: this.#ctx.changes(actor.id, workspace, -1).seq,
    };
  }

  /** Only verify the bytes of active private installations. Never start a
   * runtime, refresh an admission or execute guest code on Host startup. */
  recover(checkDraft: (workspace: string, id: string) => void) {
    const { repo } = this.#ctx;
    for (const { workspace, id } of repo.plugins.activePrivateInstallations()) {
      try {
        const pkg = repo.plugins.record(workspace, "installation", id)?.data as PluginPackage | undefined;
        if (!pkg || this.#intact(pkg)) continue;
        repo.write(() => {
          const current = repo.plugins.record(workspace, "installation", id)?.data as PluginPackage | undefined;
          if (!current || JSON.stringify(current) !== JSON.stringify(pkg) || this.#intact(current)) return;
          const item = current.installation;
          if (
            item.installationId !== id ||
            item.workspaceId !== workspace ||
            item.origin !== "private" ||
            item.status !== "active"
          )
            reject("digest_mismatch");
          try {
            checkDraft(workspace, id);
          } catch (error) {
            // Unreadable draft metadata is independent of the active program.
            // A storage or transaction error must still abort this write.
            if (!(error instanceof SyntaxError)) throw error;
            this.#ctx.options.recoveryWarning?.();
          }
          let original: PluginPackage | undefined;
          try {
            original = repo.plugins.record(workspace, "activation", `${id}.${item.generation}`)?.data as
              | PluginPackage
              | undefined;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            this.#ctx.options.recoveryWarning?.();
          }
          const health = repo.plugins.record(workspace, "health", id)?.data as
            | { digest: string; recovered: boolean }
            | undefined;
          // A second copy of the committed plan can repair a damaged head,
          // but it cannot restore grants, bypass a pin or validate a new principal.
          if (
            original &&
            !item.pinned &&
            health?.digest === item.digest &&
            !health.recovered &&
            JSON.stringify(original.installation) === JSON.stringify(item) &&
            JSON.stringify(original.subjects) === JSON.stringify(current.subjects) &&
            original.installedGeneration === current.installedGeneration &&
            original.script &&
            programDigest(original) === item.digest
          ) {
            if (this.#restore(original, this.#intact(original))) return;
          }
          this.#pause(current);
        });
      } catch {
        // A damaged record must not prevent startup or the remaining checks.
        // Invocation still verifies the plan and the referenced bytes.
        this.#ctx.options.recoveryWarning?.();
      }
    }
  }

  #intact(pkg: PluginPackage) {
    if (!pkg.script || programDigest(pkg) !== pkg.installation.digest) return false;
    const { workspaceId, installationId } = pkg.installation;
    try {
      loadProgram(this.#ctx.repo.plugins, workspaceId, installationId, pkg.script);
      return true;
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof CommandError && error.code === "digest_mismatch"))
        return false;
      throw error;
    }
  }

  *#history(pkg: PluginPackage, options: { automatic?: boolean; repairHead?: boolean } = {}) {
    const { workspaceId, installationId, generation, digest } = pkg.installation;
    if (options.repairHead) yield pkg;
    let displayed = 0;
    for (const n of this.#ctx.repo.plugins.recoveryGenerations(workspaceId, installationId, pkg.installedGeneration)) {
      if (n >= generation || n < (pkg.installedGeneration ?? 1)) continue;
      const row = this.#ctx.repo.plugins.record(workspaceId, "activation", `${installationId}.${n}`);
      if (!row) continue;
      const version = row.data as PluginPackage;
      const previous = version.installation;
      if (previous.status === "removed") break;
      if (
        !PluginInstallation.safeParse(previous).success ||
        previous.workspaceId !== workspaceId ||
        previous.installationId !== installationId ||
        previous.generation !== n ||
        previous.origin !== pkg.installation.origin ||
        previous.digest === digest ||
        previous.status !== "active" ||
        !version.script ||
        previous.entry !== "script" ||
        previous.origin !== "private" ||
        (options.automatic ? programDigest(version) !== previous.digest : !this.#intact(version))
      )
        continue;
      yield version;
      if (!options.automatic && ++displayed === 10) return;
    }
  }

  authoring(actor: PluginActor, pkg: PluginPackage) {
    const { origin, installationId: draftId, workspaceId: workspace } = pkg.installation;
    if (actor.kind !== "operator" || origin !== "private") return;
    const row = this.#ctx.repo.plugins.record(workspace, "draft", draftId);
    if (!row || !this.#ctx.mayInspect(actor, row.owner) || !this.#ctx.mayReadDraft(actor, workspace, draftId)) return;
    if (row.owner === actor.id) return { draftId };
    const agentId = row.owner.slice("agent:".length);
    if (this.#ctx.repo.agent(agentId)?.workspaceId === workspace) return { draftId, agentId };
  }

  details(
    actor: PluginActor,
    workspace: string,
    id: string,
    includeRecent = false,
    availability?: ActionAvailability,
  ): PluginDetails {
    const pkg = this.lookup(actor, workspace, id);
    const locked = this.#ctx.repo.plugins.stateLocked(workspace, id);
    const snapshot =
      !locked && hasPrivateState(pkg) ? inspectPrivateState(pkg, actor.id, this.#ctx.repo.plugins) : undefined;
    const authoring = availability?.recoveryInfo && !locked ? this.authoring(actor, pkg) : undefined;
    const history = [...this.#history(pkg)].map((previous) => {
      const stateChange = snapshot ? compareState(pkg, previous, snapshot.revision) : undefined;
      return {
        generation: previous.installation.generation,
        digest: previous.installation.digest,
        source: programSource(previous, previous.installation.actions),
        action: previous.installation.actions[0] ?? primaryAction(previous),
        ...(availability?.recoveryInfo && pkg.installation.origin === "private" && !canRestore(pkg, previous)
          ? { rollbackUnavailable: true as const }
          : {}),
        ...(stateChange ? { stateChange } : {}),
      };
    });
    const agents = pkg.subjects
      .filter((s) => s.startsWith("agent:"))
      .map((subject) => {
        const id = subject.slice(6);
        return { id, name: this.#ctx.repo.agent(id)?.title.slice(0, 512) || id };
      });
    return {
      installation: this.present(pkg, availability),
      ...(authoring ? { authoring } : {}),
      source: programSource(pkg, pkg.installation.actions),
      history,
      ...(!locked && includeRecent && actor.kind === "operator"
        ? { recent: recentRuns(this.#ctx.repo.plugins, workspace, actor.id, id, availability?.runTrace) }
        : {}),
      agents,
      storedBytes: this.#ctx.repo.plugins.dataBytes(workspace, id),
      ...snapshot?.details,
      ...(!locked ? { preferences: readPreferences(this.#ctx.repo.plugins, pkg, actor.id).values } : {}),
    };
  }

  manage(actor: PluginActor, cmd: Extract<PluginCommand, { expectedGeneration: number; installationId: string }>) {
    const { workspaceId: workspace, installationId: id, expectedGeneration: expected } = cmd;
    const pkg = this.find(actor, workspace, id);
    if (!pkg || (pkg.installation.status === "removed" && cmd.type !== "plugin.data.delete")) reject("not_found");
    const current = pkg.installation;
    if (current.generation !== expected) reject("generation_conflict");
    if (current.origin === "builtin" && cmd.type !== "plugin.enable" && cmd.type !== "plugin.disable")
      reject("permission_denied");
    if (
      this.#ctx.repo.plugins.stateLocked(workspace, id) &&
      cmd.type !== "plugin.uninstall" &&
      cmd.type !== "plugin.data.delete"
    )
      reject("state_conflict");
    let next: PluginPackage = { ...pkg, installation: { ...current, generation: expected + 1 } };
    switch (cmd.type) {
      case "plugin.enable":
      case "plugin.disable":
        if (!["active", "disabled"].includes(current.status)) reject("health_failed");
        next.installation.status = cmd.type === "plugin.enable" ? "active" : "disabled";
        break;
      case "plugin.pin":
        next.installation.pinned = cmd.pinned;
        break;
      case "plugin.rollback": {
        const candidate = [...this.#history(pkg)].find((version) => version.installation.digest === cmd.digest);
        if (!candidate || candidate.installation.generation !== cmd.generation || current.pinned)
          reject("generation_conflict");
        if (current.origin !== "private" || !canRestore(pkg, candidate)) reject("permission_denied");
        const change = hasPrivateState(pkg)
          ? compareState(pkg, candidate, inspectPrivateState(pkg, actor.id, this.#ctx.repo.plugins).revision)
          : undefined;
        if (change && !cmd.stateReview) reject("consent_expired");
        if (change?.review !== cmd.stateReview) reject("state_conflict");
        next = { ...candidate, subjects: pkg.subjects, installation: next.installation };
        delete next.restoredGeneration;
        next.installation.digest = cmd.digest;
        if (hasPrivateState(next)) inspectPrivateState(next, actor.id, this.#ctx.repo.plugins);
        if (current.status === "quarantined") next.installation.status = "disabled";
        break;
      }
      case "plugin.permission.revoke": {
        const subject = `agent:${cmd.agentId}`;
        if (!pkg.subjects.includes(subject)) reject("not_found");
        next.subjects = pkg.subjects.filter((id) => id !== subject);
        break;
      }
      case "plugin.uninstall":
        clearInstallationReferences(this.#ctx.repo.plugins, workspace, id, pkg.subjects);
        next = removedPackage(pkg, actor.id, expected + 1);
        this.#ctx.repo.plugins.recordRemoval(workspace, id, {
          generation: expected + 1,
          operator: actor.id,
          deleteData: cmd.deleteData,
        });
        break;
      case "plugin.data.delete":
        clearRecent(this.#ctx.repo.plugins, workspace, actor.id, id);
        if (current.status === "removed" && !this.#ctx.repo.plugins.dataBytes(workspace, id)) reject("not_found");
        this.#ctx.repo.plugins.deleteData(workspace, id);
        break;
    }
    if (cmd.type === "plugin.enable" || cmd.type === "plugin.rollback") this.guardActivation(actor, next);
    for (const subject of pkg.subjects) {
      if (!next.subjects.includes(subject))
        this.#ctx.notify(subject, {
          type: "plugin.access.changed",
          status: "revoked",
          workspaceId: workspace,
          resourceId: id,
          revision: expected + 1,
          commandId: cmd.commandId,
        });
    }
    return this.save(next, expected, cmd.commandId);
  }

  /** Only an invalid result produced by the package counts. Authorization failures,
   * interrupted reads, stale callbacks and user cancellation never reach this path. */
  report(actor: PluginActor, pkg: PluginPackage, ok: boolean) {
    const item = pkg.installation;
    if (item.origin === "builtin") return false;
    const { workspaceId: workspace, installationId: id, generation, digest } = item;
    const store = this.#ctx.repo.plugins;
    const current = store.record(workspace, "installation", id)?.data as PluginPackage | undefined;
    const status = store.record(workspace, "health", id)?.data as
      | { digest: string; started: number; failures: number; recovered: boolean }
      | undefined;
    if (
      !status ||
      status.digest !== digest ||
      !current ||
      current.installation.digest !== digest ||
      current.installation.status !== "active" ||
      current.installation.generation !== generation
    )
      return false;
    if (ok && status.failures === 0) return false;
    // A late failure from a revoked session cannot change an installation.
    try {
      const live = this.#ctx.actor(actor.id, workspace, "read");
      if (live.session !== actor.session || live.kind !== actor.kind || !this.#canRead(live, current)) return false;
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return false;
    }
    const age = this.#ctx.now() - status.started;
    if (age < 0 || age >= 300000) return false;
    const failures = ok ? 0 : status.failures + 1;
    if (failures < 3) {
      store.saveRecord({ workspace, kind: "health", id, owner: "*", data: { ...status, failures } });
      return false;
    }
    store.saveRecord({
      workspace,
      kind: "health",
      id: `failed/${id}/${digest}`,
      owner: "*",
      data: { generation, at: this.#ctx.now() },
    });
    // Keep current subjects and private state. Restoring an older grant is never safe.
    if (!status.recovered && !item.pinned && item.origin === "private" && this.#restore(current)) return true;
    this.#pause(current);
    return true;
  }

  #restore(current: PluginPackage, repairHead = false) {
    const { generation, workspaceId } = current.installation;
    // The reporting Agent never stands in for the approving operator.
    const owner = current.subjects.find((s) => s === "local-operator" || s.startsWith("browser:"));
    if (!owner) return false;
    let actor: PluginActor;
    try {
      actor = this.#ctx.actor(owner, workspaceId, "approve");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return false;
    }
    let chosen: PluginPackage | undefined;
    for (const prev of this.#history(current, { automatic: true, repairHead })) {
      // Automatic recovery may hide newer fields. Re-exposing retired data needs review.
      if (!canRestore(current, prev) || !stateCompatible(prev, current)) continue;
      const next: PluginPackage = {
        ...prev,
        subjects: current.subjects,
        restoredGeneration: prev.installation.generation,
        installation: { ...current.installation, generation: generation + 1, digest: prev.installation.digest },
      };
      try {
        if (hasPrivateState(next)) inspectPrivateState(next, actor.id, this.#ctx.repo.plugins);
        this.guardActivation(actor, next);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        continue;
      }
      chosen = next;
      break;
    }
    if (!chosen) return false;
    this.save(chosen, generation, newId("recovery"), "recovery");
    return true;
  }

  #pause(current: PluginPackage) {
    const { generation } = current.installation;
    this.save(
      { ...current, installation: { ...current.installation, generation: generation + 1, status: "quarantined" } },
      generation,
      newId("isolate"),
    );
  }

  initialGeneration(workspace: string, id: string, subject: string) {
    return this.#ctx.repo.plugins.initialGeneration(workspace, id, subject) ?? reject("state_conflict");
  }

  save(pkg: PluginPackage, expected: number, commandId: string, change: GenerationChange = "reset") {
    const recovered = change === "recovery";
    const { installation } = pkg;
    const { installationId: id, workspaceId: workspace, generation, status } = installation;
    const current = this.#ctx.repo.plugins.record(workspace, "installation", id)?.data as PluginPackage | undefined;
    const previous =
      current?.installation.generation ??
      (id === builtinRankingId ? 1 : this.initialGeneration(workspace, id, pkg.subjects[0] ?? ""));
    if (!current && previous && id !== builtinRankingId && pkg.subjects.length !== 1) reject("permission_denied");
    if (previous !== expected || generation !== previous + 1) reject("generation_conflict");
    // Keep the same local panel across updates and restores. An uninstall
    // ends this identity even if a reinstall uses the same draft ID.
    pkg = {
      ...pkg,
      activatedAt: this.#ctx.now(),
      activationRef: diagnosticRef(workspace, commandId),
      installedGeneration:
        !current || current.installation.status === "removed" ? generation : (current.installedGeneration ?? 1),
    };
    this.#ctx.repo.plugins.eraseRecord(workspace, "toolAccess", id);
    this.#ctx.repo.plugins.saveRecord(
      { workspace, kind: "activation", id: `${id}.${generation}`, owner: "*", data: pkg },
      true,
    );
    this.#ctx.repo.plugins.saveRecord({ workspace, kind: "installation", id, owner: "*", data: pkg });
    if (installation.origin === "private" && (status === "removed" || generation % 32 === 0))
      this.#ctx.repo.plugins.collectPrograms(workspace, id, this.#ctx.now());
    if (
      installation.origin !== "builtin" &&
      (recovered || current?.installation.digest !== installation.digest || current.installation.status === "removed")
    ) {
      this.#ctx.repo.plugins.saveRecord({
        workspace,
        kind: "health",
        id,
        owner: "*",
        data: { digest: installation.digest, started: this.#ctx.now(), failures: 0, recovered },
      });
    }
    // Retire old work in the same transaction as the new pointer and receipt.
    this.#changed?.(pkg, change);
    const audiences = installation.origin === "builtin" ? ["*"] : new Set(pkg.subjects);
    for (const actor of audiences)
      this.#ctx.notify(actor, {
        type: "plugin.installation.changed",
        workspaceId: workspace,
        resourceId: id,
        revision: generation,
        status,
        commandId,
      });
    return { installationId: id, generation: String(generation) };
  }
}
