import {
  type PluginRun,
  type PluginTaskReview,
  type PluginTestTarget,
  stagedTestPaths,
  validTestTarget,
} from "@ramulus/core";
import type { PluginAccess, PluginBroker } from "./access.ts";
import { digestOf } from "./build.ts";
import { type PluginContext, reject } from "./context.ts";
import type { StagedTest, StagedTestFile } from "./scripts.ts";

export type TestSelection = {
  path: string;
  version: string;
  input: string;
  testTarget?: PluginTestTarget;
  files?: readonly import("./scripts.ts").SelectedFile[];
};
export function siblingTest(path: string) {
  return path.endsWith(".ts") ? stagedTestPaths(path)[0] : undefined;
}
export type TestApproval = Pick<PluginTaskReview, "snapshot" | "handle" | "requestDigest" | "expiresAt">;
type Scope = { access: () => PluginAccess; reviewed: TestSelection; run: PluginRun };
const snapshotOf = ({ subject, test, helpers = [] }: StagedTest) =>
  digestOf(
    JSON.stringify(["staged-ts-v1", ...[subject, test, ...helpers].map((f) => [f.path, f.version, digestOf(f.text)])]),
  );

// The operator, never the script, selects the test and helpers. No path or command
// is accepted from the guest. Only the opaque approval crosses the command log.
export class StagedTests {
  readonly #ctx: PluginContext;
  readonly #broker: PluginBroker;
  constructor(ctx: PluginContext, broker: PluginBroker) {
    this.#ctx = ctx;
    this.#broker = broker;
  }
  #intent(scope: Scope, snapshot: string) {
    return {
      capability: "task.run" as const,
      purpose: scope.run.actionId,
      resource: scope.reviewed.path,
      version: snapshot,
      payloadDigest: digestOf(JSON.stringify(["staged-ts-v1", scope.reviewed.input, snapshot])),
      dataClass: "workspace" as const,
    };
  }

  async #read(scope: Scope, signal: AbortSignal): Promise<StagedTest> {
    const read = this.#ctx.options.readSelectedFile;
    const choice = scope.reviewed.testTarget;
    const target = choice?.test ?? siblingTest(scope.reviewed.path);
    if (
      !target ||
      !read ||
      (choice && (!this.#ctx.options.scripts?.stagedModules || !validTestTarget(scope.reviewed.path, choice)))
    )
      reject("permission_denied");
    const load = async (path: string): Promise<StagedTestFile> => {
      signal.throwIfAborted();
      const intent = {
        capability: "workspace.files.read" as const,
        purpose: scope.run.actionId,
        resource: path,
        version: scope.reviewed.version,
        payloadDigest: scope.reviewed.input,
        dataClass: "workspace" as const,
      };
      const { handle } = this.#broker.issue(scope.access(), intent);
      const file = await this.#broker.consume(handle, scope.access, intent, () =>
        read(scope.run.workspaceId, path, { text: true, diff: false }, signal),
      );
      signal.throwIfAborted();
      scope.access();
      if (file.path !== path || file.text === undefined || file.diff !== undefined) reject("scope_changed");
      return { path, version: file.version, text: file.text };
    };
    const subject = await load(scope.reviewed.path);
    if (subject.version !== scope.reviewed.version) reject("scope_changed");
    const test = await load(target);
    const helpers: StagedTestFile[] = [];
    for (const file of choice?.helpers ?? []) helpers.push(await load(file));
    return { subject, test, ...(helpers.length ? { helpers } : {}) };
  }

  async review(scope: Scope, signal: AbortSignal): Promise<PluginTaskReview> {
    const files = await this.#read(scope, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
    const snapshot = snapshotOf(files);
    const { handle, expires, requestDigest } = this.#broker.issue(
      scope.access(),
      this.#intent(scope, snapshot),
      300000,
    );
    if (!requestDigest) reject("permission_denied");
    return { ...files, handle, expiresAt: expires, requestDigest, snapshot };
  }
  async matches(scope: Scope, snapshot: string, signal: AbortSignal) {
    return snapshotOf(await this.#read(scope, signal)) === snapshot;
  }
  async execute(
    scope: Scope,
    approval: TestApproval,
    session: string,
    signal: AbortSignal,
    phase: (step: "running" | "rechecking") => void,
  ) {
    const execute = this.#ctx.options.scripts?.runTest;
    if (!execute) reject("isolation_unavailable");
    const { snapshot, handle, requestDigest } = approval;
    const files = await this.#read(scope, signal);
    if (snapshotOf(files) !== snapshot) reject("scope_changed");
    this.#broker.decide(handle, requestDigest, { kind: "human", authorized: true, session }, true);
    const passed = await this.#broker.consume(handle, scope.access, this.#intent(scope, snapshot), () =>
      execute(files, signal, () => {
        signal.throwIfAborted();
        scope.access();
        phase("running");
      }),
    );
    signal.throwIfAborted();
    phase("rechecking");
    if (!(await this.matches(scope, snapshot, signal))) reject("scope_changed");
    return passed;
  }
}
