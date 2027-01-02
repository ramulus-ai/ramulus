import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { GitBranchListResult, type WorktreeSparsePlan } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import type { DestDef } from "../shell/types.ts";
import { createUiStore } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions, workspaceMenuItems } from "./actions.tsx";
import { missingFileInput } from "./WorktreeFileCheck.tsx";
import { prepareWorktreeCommand, worktreeInstallCommand } from "./WorktreeInstall.tsx";
import { scopedCheckoutInput } from "./WorktreeScopePicker.tsx";
import { openWorktreeWizard } from "./WorktreeWizard.tsx";

const commit = "a".repeat(40);
const plan: WorktreeSparsePlan = {
  commit,
  targets: ["apps/web"],
  dependencies: ["packages/ui"],
  paths: ["apps/web", "packages/ui"],
};
const stops: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

async function setup(readBranches?: () => Promise<GitBranchListResult>) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  client.gitBranches =
    readBranches ??
    (async () =>
      GitBranchListResult.parse({
        current: "main",
        defaultBranch: "main",
        local: [{ name: "main", current: true, worktreePath: "/repo" }, { name: "fix/old" }],
        remote: [],
      }));
  const choices = vi.fn(async () => ({
    commit,
    packages: [{ name: "@test/web", path: "apps/web" }],
    directories: ["scripts", "apps"],
    limited: false,
  }));
  const preview = vi.fn(async () => plan);
  client.workspaceSparseChoices = choices;
  client.workspaceSparsePlan = preview;
  const command = vi.spyOn(client, "command");
  const host = createHostStore(client);
  host.start();
  stops.push(() => host.stop());
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  await waitFor(() => expect(host.getState().connection).toBe("live"), { timeout: 10000 });
  const source = host
    .getState()
    .workspaces.find((w) => !!w.git && !w.unavailable && !w.archived && !w.git.repoSubpath)!;
  expect(source).toBeTruthy();
  function Harness() {
    const overlays = useOverlays();
    const dest = (id: DestDef["id"]): DestDef => ({
      id,
      label: "rail.workbench",
      icon: "panels",
      Crumb: () => null,
      Single: () => null,
    });
    const api = createShellApi({
      ui,
      host,
      platform: webPlatform(),
      actions: createWorkbenchActions,
      overlays,
      t: (k, v) => translate(i18n, k, v),
      dests: {
        workbench: dest("workbench"),
        computer: dest("computer"),
        companion: dest("companion"),
        history: dest("history"),
        plans: dest("plans"),
        spec: dest("spec"),
        library: dest("library"),
        magpie: dest("magpie"),
        plugins: dest("plugins"),
      },
    });
    return (
      <ShellContext.Provider value={api}>
        <button
          type="button"
          onClick={() => {
            const menu = workspaceMenuItems(api, { ...source, worktree: true, primary: false });
            const sub = menu.find((item) => item.label === "Git & Worktree")?.submenu;
            const expand = Array.isArray(sub)
              ? sub.find((item) => item.label === "Expand checkout (Experimental)")
              : null;
            expect(expand?.disabled).toBeFalsy();
            expand?.run?.();
          }}
        >
          Open checkout
        </button>
        <button type="button" onClick={() => openWorktreeWizard(api, source)}>
          Open wizard
        </button>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <OverlayProvider>
          <Harness />
        </OverlayProvider>
      </HostProvider>
    </I18nProvider>,
  );
  return { source, command, choices, preview, client, host };
}

async function mount(readBranches?: () => Promise<GitBranchListResult>) {
  const { source, command, choices, preview, client } = await setup(readBranches);
  fireEvent.click(screen.getByText("Open wizard"));
  fireEvent.change(await screen.findByRole("textbox", { name: "New branch name" }), {
    target: { value: "feat/picker" },
  });
  const advanced = screen.getByText("Advanced options").closest("summary")!;
  const disclosure = advanced.closest("details")!;
  const submit = screen.getByRole("button", { name: "Create Worktree" }) as HTMLButtonElement;
  const openOptions = async () => {
    fireEvent.click(advanced);
    await waitFor(() => expect(disclosure.open).toBe(true));
    return screen.findByRole("switch", { name: "Selective checkout (Experimental)" });
  };
  return { source, advanced, disclosure, openOptions, submit, command, choices, preview, client };
}

describe("Worktree wizard expansion", () => {
  it("uses literal package directories for checkout and repeat installation checks", () => {
    const targets = ["web", "@team/widget", "apps/web"];
    const scope = { commit, count: targets.length, selected: targets.map((path) => ({ path, pkg: true, name: null })) };
    const expected = ["./web", "./@team/widget", "apps/web"];
    expect(scopedCheckoutInput()).toEqual({});
    expect(scopedCheckoutInput(scope)).toEqual({
      sparsePackages: expected,
      expectedSparseCommit: commit,
      runBootstrap: false,
    });
    expect(prepareWorktreeCommand("w-1", commit, targets).packages).toEqual(expected);
    expect(prepareWorktreeCommand("w-1", commit, expected).packages).toEqual(expected);
    expect(worktreeInstallCommand("w-1", commit, targets).packages).toEqual(expected);
    expect(worktreeInstallCommand("w-1", commit, expected).packages).toEqual(expected);
  });
  const recipe = { manager: "pnpm" as const, lockfileBlob: "blob", command: 'pnpm --filter "{apps/web}..." install' };
  const current = { mode: "sparse" as const, coneMode: true, paths: ["packages"] };
  const verified = {
    commit,
    targets: plan.targets,
    install: recipe,
    checkedLinks: 1,
    status: "links_verified" as const,
    issues: [],
  };
  const open = () => fireEvent.click(screen.getByText("Open checkout"));
  const select = async () =>
    fireEvent.click(await screen.findByRole("checkbox", { name: /@test\/web/ }, { timeout: 10000 }));
  const add = () => screen.getByRole("button", { name: "Add folders" }) as HTMLButtonElement;
  async function prepare() {
    const context = await setup();
    const { client, source, preview, command } = context;
    client.workspaceSparseCheckout = async () => current;
    preview.mockResolvedValue({ ...plan, install: recipe });
    client.worktreeDependencies = vi.fn(async () => verified);
    command.mockImplementation(async (_type, _input, commandId) => ({
      commandId: commandId!,
      at: 1,
      status: "accepted",
      error: null,
      result: { workspaceId: source.id, sparseMode: "sparse" },
    }));
    return context;
  }
  const logo = "design/assets/brand/ramulus-app-nightly.svg";
  const warning = `new URL("../../../${logo}", import.meta.url) doesn't exist at build time, it will remain unchanged.`;
  const excluded = {
    file: logo,
    directory: "design/assets/brand",
    commit,
    currentPaths: current.paths,
    status: "excluded" as const,
  };
  const enterFile = async () => {
    const toggle = await screen.findByText("Missing a file?");
    expect(toggle.closest("details")?.open).toBe(false);
    fireEvent.click(toggle);
    const input = await screen.findByRole("textbox", { name: "Paste a file path or error message" });
    await screen.findByRole("button", { name: "Check file" });
    return input;
  };
  const checkFile = () => screen.getByRole("button", { name: "Check file" }) as HTMLButtonElement;
  it("extracts one local path from a diagnostic without guessing an importer or following traversal", () => {
    expect(missingFileInput(warning, "/repo")).toEqual({ file: logo, candidate: true });
    expect(missingFileInput(`ENOENT: no such file or directory, open '/repo/${logo}'`, "/repo")?.file).toBe(logo);
    expect(missingFileInput("Cannot find module 'C:\\src\\repo\\assets\\a.txt'", "C:\\src\\repo")?.file).toBe(
      "assets/a.txt",
    );
    for (const text of [
      "Cannot find module './foo.js'",
      "/repo-2/assets/x",
      "../assets/x",
      "x/../../y",
      "file:///repo/x",
      "a/b\nc/d",
      "a/\u202ex",
      "a/".repeat(400),
    ]) {
      expect(missingFileInput(text, "/repo")).toBeNull();
    }
  });
  it("checks a Vite warning only on request and adds the verified parent without installing", async () => {
    const { client, command, preview, source } = await prepare();
    client.workspaceSparseFile = vi.fn(async () => excluded);
    command.mockImplementation(async (_type, _input, commandId) => ({
      commandId: commandId!,
      at: 1,
      status: "accepted",
      error: null,
      result: { workspaceId: source.id, sparseMode: "sparse", checkedFile: logo },
    }));
    open();
    const input = await enterFile();
    fireEvent.change(input, { target: { value: warning } });
    expect(screen.getByDisplayValue(logo)).toBe(input);
    expect(screen.getByText("Check this path from the repository root.")).toBeTruthy();
    expect(client.workspaceSparseFile).not.toHaveBeenCalled();
    fireEvent.click(checkFile());
    await screen.findByText(excluded.directory);
    expect(client.workspaceSparseFile).toHaveBeenCalledExactlyOnceWith(source.id, logo, expect.anything());
    expect(command).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(add());
    await screen.findByText("File available. Run the original command again.");
    expect(command).toHaveBeenCalledExactlyOnceWith(
      "worktree.sparse.add",
      {
        workspaceId: source.id,
        paths: [],
        review: { file: logo, currentPaths: current.paths, commit },
      },
      expect.any(String),
    );
    expect(client.worktreeDependencies).not.toHaveBeenCalled();
  });
  it("discards stale file results when editing and keeps a package choice separate", async () => {
    const { client, command } = await prepare();
    let finish!: (value: typeof excluded) => void;
    client.workspaceSparseFile = vi.fn(
      () =>
        new Promise<typeof excluded>((resolve) => {
          finish = resolve;
        }),
    );
    open();
    await select();
    await screen.findByText("1 new folder");
    const input = await enterFile();
    fireEvent.change(input, { target: { value: logo } });
    fireEvent.click(checkFile());
    await waitFor(() => expect(client.workspaceSparseFile).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "../outside.svg" } });
    finish(excluded);
    expect(checkFile().disabled).toBe(true);
    expect(screen.queryByText(excluded.directory)).toBeNull();
    fireEvent.click(screen.getByText("Missing a file?"));
    await screen.findByText("1 new folder");
    expect(command).not.toHaveBeenCalled();
  });
  it("rechecks local state after a rejected add and never replays it", async () => {
    const { client, command } = await prepare();
    client.workspaceSparseFile = vi
      .fn()
      .mockResolvedValueOnce(excluded)
      .mockResolvedValue({ file: logo, commit, status: "local_change" });
    command.mockImplementation(async (_type, _input, commandId) => ({
      commandId: commandId!,
      at: 1,
      status: "rejected",
      result: null,
      error: { code: "sparse_ref_changed", message: "changed" },
    }));
    open();
    const input = await enterFile();
    fireEvent.change(input, { target: { value: logo } });
    fireEvent.click(checkFile());
    await screen.findByText(excluded.directory);
    fireEvent.click(add());
    await screen.findByText("The file or checkout changed. Check the file again.");
    fireEvent.click(await screen.findByRole("button", { name: "Check file" }));
    await screen.findByText(/Check local changes or deletions/);
    expect(screen.queryByText(excluded.directory)).toBeNull();
    expect(command).toHaveBeenCalledTimes(1);
    expect(client.workspaceSparseFile).toHaveBeenCalledTimes(2);
  });
  it("recovers from a failed read and never offers to add an untracked file", async () => {
    const { client, command } = await prepare();
    client.workspaceSparseFile = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ file: logo, commit, status: "untracked" });
    open();
    const input = await enterFile();
    fireEvent.change(input, { target: { value: logo } });
    fireEvent.click(checkFile());
    await screen.findByText(/Couldn’t check the file/);
    fireEvent.click(checkFile());
    await screen.findByText(/isn’t in the current commit/);
    expect(screen.queryByRole("button", { name: "Add folders" })).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });
  it("adds only uncovered folders and asks before a regular repair when preparation misses the cache", async () => {
    const { client, source, command } = await prepare();
    const check = vi
      .fn()
      .mockResolvedValueOnce({ ...verified, status: "missing_links" })
      .mockResolvedValue(verified);
    client.worktreeDependencies = check;
    open();
    await select();
    const preview = await screen.findByText("1 new folder");
    expect(preview.closest("details")?.open).toBe(false);
    expect(preview.closest("details")?.textContent).toContain("apps/web");
    expect(preview.closest("details")?.textContent).not.toContain("packages/ui");
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(add());
    await screen.findByText("Local dependency links are missing.");
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "worktree.sparse.add",
      {
        workspaceId: source.id,
        paths: [],
        sparsePackages: ["apps/web"],
        review: { commit, currentPaths: ["packages"] },
      },
    ]);
    const target = { workspaceId: source.id, commit, packages: plan.targets };
    command.mockImplementationOnce(async (_type, _input, id) => ({
      commandId: id!,
      at: 2,
      status: "accepted",
      error: null,
      result: { workspaceId: source.id, commit, status: "review_required", reason: "cache_miss" },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Install dependencies (Experimental)" }));
    await screen.findByText("Some packages need to be downloaded.");
    expect(command).toHaveBeenNthCalledWith(2, "worktree.deps.prepare", target, expect.any(String));
    expect(screen.queryByRole("dialog", { name: "Install dependencies (Experimental)" })).toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Install dependencies (Experimental)" }));
    const confirm = within(await screen.findByRole("dialog", { name: "Install dependencies (Experimental)" }));
    expect(confirm.getByText(recipe.command)).toBeTruthy();
    expect(command).toHaveBeenCalledTimes(2);
    command.mockImplementationOnce(async (_t, _i, id) => ({
      commandId: id!,
      at: 3,
      status: "accepted",
      error: null,
      result: { workspaceId: source.id, terminalId: "term-install", commit },
    }));
    client.streamTerminal = async function* () {
      yield { type: "exit", exitCode: 0 };
    };
    fireEvent.click(confirm.getByRole("button", { name: "Install dependencies (Experimental)" }));
    await screen.findByText("Local dependency links verified.");
    expect(command).toHaveBeenCalledTimes(3);
    expect(command).toHaveBeenNthCalledWith(
      3,
      "worktree.deps.install",
      { ...target, onlyIfMissing: true, offline: false, ignoreScripts: false },
      expect.any(String),
    );
    expect(command.mock.calls[2]?.[2]).not.toBe(command.mock.calls[1]?.[2]);
    expect(check).toHaveBeenCalledTimes(2);
  });
  it("can check an included package without writing Git or reinstalling", async () => {
    const { client, command } = await prepare();
    client.workspaceSparseCheckout = async () => ({ ...current, paths: ["apps", "packages"] });
    open();
    await select();
    fireEvent.click(await screen.findByRole("button", { name: "Check dependencies" }));
    await screen.findByText("Local dependency links verified.");
    expect(screen.queryByText("Install dependencies (Experimental)")).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });
  it("does not send an add for a plain folder that is already covered", async () => {
    const { client, preview, command } = await prepare();
    client.workspaceSparseCheckout = async () => ({ ...current, paths: ["scripts"] });
    preview.mockResolvedValue({ commit, targets: [], paths: ["scripts"], dependencies: [] });
    open();
    fireEvent.click(await screen.findByRole("checkbox", { name: /scripts/ }));
    await screen.findByText("Already checked out");
    expect(add().disabled).toBe(true);
    expect(command).not.toHaveBeenCalled();
    expect(client.worktreeDependencies).not.toHaveBeenCalled();
  });
  it.each(["full", "patterns"] as const)("leaves %s checkouts alone", async (mode) => {
    const { client, choices, command } = await prepare();
    client.workspaceSparseCheckout = async () => ({
      mode: mode === "full" ? "full" : "sparse",
      coneMode: false,
      paths: [],
    });
    open();
    await screen.findByText(mode === "full" ? /already contains the full/ : /Git patterns/);
    expect(choices).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });
  it("keeps the package after a stale review and requires another explicit confirmation", async () => {
    const { client, command, choices, preview } = await prepare();
    const next = "b".repeat(40);
    command.mockImplementationOnce(async (_t, _i, id) => ({
      commandId: id!,
      at: 1,
      status: "rejected",
      result: null,
      error: { code: "sparse_ref_changed", message: "stale" },
    }));
    open();
    await select();
    await screen.findByText("1 new folder");
    choices.mockResolvedValue({
      commit: next,
      packages: [{ name: "@test/web", path: "apps/web" }],
      directories: [],
      limited: false,
    });
    preview.mockResolvedValue({ ...plan, commit: next });
    client.workspaceSparseCheckout = async () => ({ ...current, paths: ["scripts"] });
    fireEvent.click(add());
    await screen.findByText("The checkout changed. Review your selection again.");
    await screen.findByText("2 new folders");
    expect(command).toHaveBeenCalledTimes(1);
    fireEvent.click(add());
    await screen.findByText("Checkout expanded");
    expect(command.mock.calls[1]?.[1]).toMatchObject({ review: { commit: next, currentPaths: ["scripts"] } });
  });
  it.each(["lost", "mismatched"])("recovers a %s receipt without replaying the expansion", async (failure) => {
    const { host, source, command } = await prepare();
    command.mockImplementationOnce(async (_t, _i, id) => {
      if (failure === "lost") throw new CommandOutcomeUnknownError(id!, "lost");
      return {
        commandId: "other-request",
        status: "accepted",
        at: 1,
        error: null,
        result: { workspaceId: source.id, sparseMode: "sparse" },
      };
    });
    host.recoverReceipt = vi.fn(async (cmd) => ({
      commandId: cmd.commandId,
      status: "accepted" as const,
      at: 1,
      error: null,
      result: { workspaceId: source.id, sparseMode: "sparse" },
    }));
    open();
    await select();
    await screen.findByText("1 new folder");
    fireEvent.click(add());
    fireEvent.click(await screen.findByRole("button", { name: "Check state" }));
    await screen.findByText("Local dependency links verified.");
    expect(host.recoverReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: command.mock.calls[0]?.[2], type: "worktree.sparse.add" }),
    );
    expect(command).toHaveBeenCalledTimes(1);
  });
  async function prepareReconciliation(sparseOutcome: "applied" | "unchanged") {
    const context = await prepare();
    const { host, command } = context;
    const unknown = {
      commandId: "",
      status: "rejected" as const,
      at: 1,
      result: { operationId: "wtop" },
      error: { code: "outcome_unknown", message: "unknown" },
    };
    command.mockImplementationOnce(async (_t, _i, id) => ({ ...unknown, commandId: id! }));
    host.recoverReceipt = async (cmd) => ({ ...unknown, commandId: cmd.commandId });
    command.mockImplementationOnce(async (_t, _i, id) => ({
      commandId: id!,
      status: "accepted",
      at: 2,
      result: { operationId: "wtop", sparseOutcome, status: "reconciled" },
      error: null,
    }));
    return context;
  }
  it.each(["present", "deleted", "different commit"] as const)(
    "verifies the reviewed file after reconciling a folder addition (%s)",
    async (state) => {
      const { client, command, source } = await prepareReconciliation("applied");
      client.workspaceSparseFile = vi
        .fn()
        .mockResolvedValueOnce(excluded)
        .mockResolvedValue({
          file: logo,
          commit: state === "different commit" ? "b".repeat(40) : commit,
          status: state === "deleted" ? "local_change" : "present",
        });
      open();
      const input = await enterFile();
      fireEvent.change(input, { target: { value: logo } });
      fireEvent.click(checkFile());
      await screen.findByText(excluded.directory);
      fireEvent.click(add());
      const checkState = await screen.findByRole("button", { name: "Check state" });
      client.workspaceSparseCheckout = async () => ({ ...current, paths: [...current.paths, excluded.directory] });
      fireEvent.click(checkState);
      if (state === "present") {
        await screen.findByText("File available. Run the original command again.");
      } else {
        await screen.findByText("The file or checkout changed. Check the file again.");
        await screen.findByRole("button", { name: "Check file" });
        expect(screen.queryByText("Checkout expanded")).toBeNull();
        expect(screen.queryByRole("button", { name: "Add folders" })).toBeNull();
      }
      expect(client.workspaceSparseFile).toHaveBeenLastCalledWith(source.id, logo);
      expect(command.mock.calls.map((c) => c[0])).toEqual(["worktree.sparse.add", "worktree.reconcile"]);
      expect(client.worktreeDependencies).not.toHaveBeenCalled();
    },
  );
  it("reconciles an unapplied write without claiming success or running an install", async () => {
    const { client, command } = await prepareReconciliation("unchanged");
    open();
    await select();
    await screen.findByText("1 new folder");
    fireEvent.click(add());
    fireEvent.click(await screen.findByRole("button", { name: "Check state" }));
    await screen.findByText("The checkout changed. Review your selection again.");
    expect(command.mock.calls.map((c) => c[0])).toEqual(["worktree.sparse.add", "worktree.reconcile"]);
    expect(client.worktreeDependencies).not.toHaveBeenCalled();
    expect(screen.queryByText("Checkout expanded")).toBeNull();
  });
  it("retries only the link check after a failed read and shows a blocking path", async () => {
    const { client, command } = await prepare();
    client.worktreeDependencies = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        ...verified,
        status: "blocked",
        issues: [{ kind: "changed_input", path: "pnpm-lock.yaml" }],
      });
    open();
    await select();
    await screen.findByText("1 new folder");
    fireEvent.click(add());
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByText("pnpm-lock.yaml");
    expect(command).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Install dependencies (Experimental)")).toBeNull();
  });
});

describe("Worktree wizard", () => {
  it.each(["prepared", "reused"])("waits for verified links without asking for confirmation (%s)", async (status) => {
    const { openOptions, submit, client, command, preview } = await mount();
    const recipe = { manager: "pnpm" as const, lockfileBlob: "blob", command: 'pnpm --filter "{apps/web}..." install' };
    preview.mockResolvedValue({ ...plan, install: recipe });
    fireEvent.click(await openOptions());
    fireEvent.click(await screen.findByRole("checkbox", { name: /@test\/web/ }));
    await screen.findByText("2 folders to check out");
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    const launch = screen.getByRole("button", { name: "Start Agent here" }) as HTMLButtonElement;
    expect(launch.disabled).toBe(false);
    const stream = vi.spyOn(client, "streamTerminal");
    let finishPrepare!: () => void;
    const preparing = new Promise<void>((resolve) => {
      finishPrepare = resolve;
    });
    let finishCheck!: () => void;
    const checking = new Promise<void>((resolve) => {
      finishCheck = resolve;
    });
    const check = vi.fn(async () => {
      await checking;
      return { commit, targets: plan.targets, status: "links_verified" as const, checkedLinks: 1, issues: [] };
    });
    client.worktreeDependencies = check;
    command.mockImplementationOnce(async (_type, input, commandId) => {
      await preparing;
      return {
        commandId: commandId!,
        at: 1,
        status: "accepted",
        error: null,
        result: { workspaceId: (input as { workspaceId: string }).workspaceId, status, commit },
      };
    });
    fireEvent.click(screen.getByRole("button", { name: "Install dependencies (Experimental)" }));
    await screen.findByText("Installing dependencies…");
    expect(screen.queryByRole("dialog", { name: "Install dependencies (Experimental)" })).toBeNull();
    expect(launch.disabled).toBe(true);
    expect(command).toHaveBeenCalledWith(
      "worktree.deps.prepare",
      { workspaceId: expect.stringMatching(/^w-wt/), commit, packages: plan.targets },
      expect.any(String),
    );
    expect(check).not.toHaveBeenCalled();
    finishPrepare();
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(launch.disabled).toBe(true);
    finishCheck();
    await screen.findByText("Dependencies ready");
    expect(check).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^w-wt/), plan.targets, expect.anything());
    expect(command.mock.calls.map(([type]) => type)).toEqual(["worktree.create", "worktree.deps.prepare"]);
    expect(stream).not.toHaveBeenCalled();
    expect(launch.disabled).toBe(false);
  });

  it("waits for the default branch through a failed read and retries without using the current checkout", async () => {
    let rejectRead!: (err: Error) => void;
    const pending = new Promise<GitBranchListResult>((_, reject) => {
      rejectRead = reject;
    });
    const read = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValue(
        GitBranchListResult.parse({
          current: "topic",
          defaultBranch: "trunk",
          local: [{ name: "topic" }],
          remote: [{ name: "origin/trunk", isRemote: true }],
        }),
      );
    const { submit, command, choices } = await mount(read);
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.closest("form")!);
    expect(command.mock.calls.some(([kind]) => kind === "worktree.create")).toBe(false);
    rejectRead(new Error("Failed to read the branch list"));
    await screen.findByText("Couldn’t load the default branch.");
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("From origin/trunk");
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    const input = command.mock.calls.find(([kind]) => kind === "worktree.create")?.[1];
    expect(input).toMatchObject({ baseRef: "origin/trunk" });
    expect(input).not.toHaveProperty("refreshBase");
    expect(choices).not.toHaveBeenCalled();
  });

  it.each(["origin/main~1", "origin/main@{yesterday}", "origin/release/v2"])(
    "uses the local ref %s without fetching when branch discovery fails",
    async (ref) => {
      const { openOptions, submit, command } = await mount(async () => {
        throw new Error("Failed to read the branch list");
      });
      await screen.findByText("Couldn’t load the default branch.");
      await openOptions();
      fireEvent.change(screen.getByRole("textbox", { name: "Base branch or ref" }), { target: { value: ref } });
      fireEvent.click(submit);
      await screen.findByText("Worktree created");
      const input = command.mock.calls.find(([kind]) => kind === "worktree.create")?.[1];
      expect(input).toMatchObject({ baseRef: ref });
      expect(input).not.toHaveProperty("refreshBase");
    },
  );

  it("preserves a local default branch whose name begins with origin/", async () => {
    const { submit, command } = await mount(async () =>
      GitBranchListResult.parse({
        current: "origin/local",
        defaultBranch: "origin/local",
        local: [{ name: "origin/local", current: true }],
        remote: [],
      }),
    );
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    const input = command.mock.calls.find(([kind]) => kind === "worktree.create")?.[1];
    expect(input).toMatchObject({ baseRef: "origin/local" });
    expect(input).not.toHaveProperty("refreshBase");
  });

  it("does not discover packages or change setup for a normal checkout", async () => {
    const { disclosure, submit, command, choices, preview } = await mount();
    expect(disclosure.open).toBe(false);
    expect(screen.queryByRole("button", { name: /^Next/ })).toBeNull();
    expect(submit.disabled).toBe(false);
    expect(choices).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    const input = command.mock.calls.find(([kind]) => kind === "worktree.create")?.[1];
    expect(input).toMatchObject({ branch: "feat/picker" });
    for (const field of ["sparsePackages", "sparsePaths", "expectedSparseCommit", "runBootstrap", "refreshBase"])
      expect(input).not.toHaveProperty(field);
  });
  it("previews the chosen directories and never sends a stale plan after a failed edit", async () => {
    const { openOptions, advanced, disclosure, submit, command, choices, preview, source } = await mount();
    const toggle = await openOptions();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(choices).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(submit.disabled).toBe(true);
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "web" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /@test\/web/ }));
    await screen.findByText("2 folders to check out");
    expect(choices).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledWith(
      source.id,
      { packages: ["apps/web"], paths: [], ref: commit },
      expect.anything(),
    );
    expect(submit.disabled).toBe(false);
    preview.mockRejectedValueOnce(new Error("directory not found"));
    fireEvent.click(screen.getByRole("checkbox", { name: "scripts" }));
    expect(submit.disabled).toBe(true);
    await screen.findByRole("alert");
    expect(submit.disabled).toBe(true);
    expect(command.mock.calls.some(([t]) => t === "worktree.create")).toBe(false);
    preview.mockResolvedValueOnce({ ...plan, paths: [...plan.paths, "scripts"] });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("3 folders to check out");
    fireEvent.click(advanced);
    await waitFor(() => expect(disclosure.open).toBe(false));
    await waitFor(() => expect(advanced.textContent).toContain("3 folders to check out"));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    expect(command.mock.calls.find(([t]) => t === "worktree.create")?.[1]).toMatchObject({
      sparsePackages: ["apps/web"],
      sparsePaths: ["scripts"],
      expectedSparseCommit: commit,
      runBootstrap: false,
    });
  });
  it("lets users return to full checkout even when the selected Host lacks a picker", async () => {
    const { openOptions, submit, command, choices } = await mount();
    const toggle = await openOptions();
    choices.mockRejectedValueOnce(new Error("Not supported"));
    fireEvent.click(toggle);
    await screen.findByRole("alert");
    expect(submit.disabled).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    expect(command.mock.calls.find(([t]) => t === "worktree.create")?.[1]).not.toHaveProperty("sparsePackages");
  });

  it("keeps incomplete selections blocked when folded and preserves the chosen base", async () => {
    const { openOptions, advanced, submit, command, choices } = await mount();
    const toggle = await openOptions();
    fireEvent.change(screen.getByRole("textbox", { name: "Base branch or ref" }), { target: { value: "release/v2" } });
    fireEvent.click(toggle);
    await screen.findByRole("searchbox");
    fireEvent.click(advanced);
    await waitFor(() => expect(advanced.textContent).toContain("Select a package or folder"));
    expect(submit.disabled).toBe(true);
    expect(command.mock.calls.some(([type]) => type === "worktree.create")).toBe(false);
    const restored = await openOptions();
    expect(restored.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(restored);
    fireEvent.click(advanced);
    await waitFor(() => expect(advanced.textContent).not.toContain("Select a package or folder"));
    expect(choices).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    const input = command.mock.calls.find(([type]) => type === "worktree.create")?.[1];
    expect(input).toMatchObject({ baseRef: "release/v2", branch: "feat/picker" });
    expect(input).not.toHaveProperty("sparsePackages");
    expect(input).not.toHaveProperty("runBootstrap");
  });

  it("can check out an existing branch without opening advanced options", async () => {
    const { disclosure, submit, command, choices } = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Existing branch" }));
    fireEvent.click(await screen.findByRole("radio", { name: "fix/old" }));
    expect(disclosure.open).toBe(false);
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    expect(command.mock.calls.find(([type]) => type === "worktree.create")?.[1]).toMatchObject({
      branch: "fix/old",
      createBranch: false,
      baseRef: null,
    });
    expect(choices).not.toHaveBeenCalled();
  });

  it("retains custom destination settings without discovering packages", async () => {
    const { openOptions, advanced, submit, command, choices } = await mount();
    await openOptions();
    fireEvent.click(screen.getByText("Name, location and icon").closest("summary")!);
    fireEvent.change(await screen.findByRole("textbox", { name: "Workspace display name" }), {
      target: { value: "Web UI" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Target directory path" }), {
      target: { value: "/repo/web-ui" },
    });
    fireEvent.click(advanced);
    await waitFor(() => expect(advanced.textContent).toContain("Web UI"));
    expect(advanced.textContent).toContain("/repo/web-ui");
    expect(choices).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await screen.findByText("Worktree created");
    expect(command.mock.calls.find(([kind]) => kind === "worktree.create")?.[1]).toMatchObject({
      name: "Web UI",
      path: "/repo/web-ui",
      branch: "feat/picker",
    });
  });
});
