import { type PluginProposal, type PluginVersionChanges, pluginDirectorySource, pluginLockPath } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { hashSource } from "./community-files.ts";
import { DependencyChanges, SourceDependencies, VersionChanges } from "./VersionChanges.tsx";

afterEach(cleanup);

function show(element: ReactElement, locale: "en" | "zh-CN" = "en") {
  const i18n = createI18n(locale);
  return render(element, { wrapper: ({ children }) => <I18nProvider i18n={i18n}>{children}</I18nProvider> });
}

const library = { name: "tools", version: "1.2.0", license: "MIT" } as const;
async function bundle(value: number, mismatch = false) {
  const source = `export const value = ${value}`;
  const entry = "index.ts";
  const files = [{ path: entry, sha256: mismatch ? "0".repeat(64) : await hashSource(source) }];
  const lock = {
    format: 1,
    sdkMajor: 1,
    compiler: "6.0.3",
    target: "ES2022",
    packages: [{ ...library, source: "bundle", entry, files }],
  };
  return pluginDirectorySource(
    "demo",
    [
      { path: "plugin.ts", source: "export const title = 'Demo'" },
      { path: pluginLockPath, source: JSON.stringify(lock) },
      { path: "vendor/tools/index.ts", source },
    ],
    hashSource,
  );
}

it("distinguishes bundled dependencies from changed contents at the same version", async () => {
  const [from, to] = await Promise.all([bundle(1), bundle(2)]);
  const view = show(<SourceDependencies to={from} />);
  await view.findByText("Bundled dependencies");
  expect(view.getByText("tools")).toBeTruthy();
  expect(view.queryByText("Added")).toBeNull();

  view.rerender(<SourceDependencies from={from} to={to} />);
  expect(view.queryByText("Bundled dependencies")).toBeNull();
  await view.findByText("Contents changed at the same version");
  expect(view.getByText("Changed")).toBeTruthy();
  expect(view.getAllByText(/1\.2\.0 · MIT/)).toHaveLength(2);

  view.rerender(<SourceDependencies from={to} to={to} />);
  await waitFor(() => expect(view.container.textContent).toBe(""));
});

it("clears stale source results and reports a lock mismatch instead of an empty comparison", async () => {
  const [good, bad] = await Promise.all([bundle(1), bundle(2, true)]);
  const view = show(<SourceDependencies to={good} />, "zh-CN");
  view.rerender(<SourceDependencies to={bad} />);
  await view.findByText("无法核对依赖，请检查锁文件");
  expect(view.queryByText("tools")).toBeNull();
  view.rerender(<SourceDependencies to={good} />);
  expect(view.queryByText(/检查锁文件/)).toBeNull();
  await view.findByText("随包依赖");
});

it("labels additions and removals and keeps full digests available behind their prefixes", () => {
  const before = { ...library, digest: "a".repeat(64) };
  const after = { ...library, name: "helpers", digest: "b".repeat(64) };
  const view = show(<DependencyChanges changes={[{ before }, { after }]} />);
  expect(view.container.textContent).toMatch(/Removed\s*tools/);
  expect(view.container.textContent).toMatch(/Added\s*helpers/);
  for (const { digest } of [before, after]) expect(view.getByTitle(digest).textContent).toBe(digest.slice(0, 10));
  view.rerender(<DependencyChanges changes={null} />);
  expect(view.getByText("Couldn’t compare dependencies. Check the lockfile.")).toBeTruthy();
  view.rerender(<DependencyChanges changes={[]} />);
  expect(view.container.textContent).toBe("");
});

const proposal: PluginProposal = {
  proposalId: "review",
  workspaceId: "w",
  draftId: "demo",
  revision: 2,
  digest: "f".repeat(64),
  expectedGeneration: 1,
  expiresAt: 100,
  requestedActions: ["inspect", "help"],
  entry: "script",
  source: "state",
};

it("shows permission changes per action, including optional access becoming required", () => {
  const changes: PluginVersionChanges = {
    hasBaseline: true,
    actions: [
      {
        id: "inspect",
        before: { required: ["state.read"], optional: ["workspace.diff.read"] },
        after: { required: ["state.read", "workspace.diff.read"], optional: [] },
      },
      { id: "edit", before: { required: ["workspace.patch.propose"], optional: [] } },
      { id: "help", after: { required: [], optional: [] } },
    ],
    dependencies: [],
  };
  const { container } = show(<VersionChanges proposal={{ ...proposal, changes }} />, "zh-CN");
  expect(container.textContent).toMatch(/新增\s*inspect · 必需 · 读取所选差异/);
  expect(container.textContent).toMatch(/移除\s*inspect · 可选 · 读取所选差异/);
  expect(container.textContent).toMatch(/移除\s*edit · 提出文件修改/);
  expect(container.textContent).toMatch(/新增\s*help · 无需额外权限/);
  expect(container.textContent).not.toContain("读取此插件的私人设置");
});

it("only claims unchanged access for a compared update, never a fresh or unavailable comparison", () => {
  const comparison = { ...proposal, changes: { hasBaseline: true, actions: [], dependencies: [] } };
  const view = show(<VersionChanges proposal={comparison} />);
  expect(view.getByText("Permissions for selected actions are unchanged")).toBeTruthy();
  view.rerender(
    <VersionChanges
      proposal={{ ...comparison, expectedGeneration: 0, changes: { ...comparison.changes, hasBaseline: false } }}
    />,
  );
  expect(view.container.textContent).toBe("");
  // A removed installation can leave a generation fence even with no retained data.
  const reinstall = {
    ...proposal,
    retainedBytes: 0,
    changes: {
      hasBaseline: false,
      actions: [],
      dependencies: [{ after: { ...library, digest: "b".repeat(64) } }],
    },
  };
  view.rerender(<VersionChanges proposal={{ ...reinstall, retainedBytes: undefined }} />);
  expect(view.container.textContent).not.toContain("unchanged");
  view.rerender(<VersionChanges proposal={reinstall} />);
  expect(view.getByText("Bundled dependencies")).toBeTruthy();
  expect(view.queryByText("Permissions for selected actions are unchanged")).toBeNull();
  view.rerender(<VersionChanges proposal={proposal} />);
  expect(view.container.textContent).toBe("");
});
