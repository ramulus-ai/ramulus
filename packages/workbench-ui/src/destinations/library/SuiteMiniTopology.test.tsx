import type { SuitePackage } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { SuiteMiniTopology } from "./SuiteMiniTopology.tsx";

afterEach(cleanup);

function renderTopo(node: React.ReactElement, locale: "zh-CN" | "en" = "en") {
  return render(<I18nProvider i18n={createI18n(locale)}>{node}</I18nProvider>);
}

describe("<SuiteMiniTopology>", () => {
  it("layers multi-stage DAGs cleanly into 3 columns and routes skip-edges separately", () => {
    const orchestration: SuitePackage["orchestration"] = {
      schemaVersion: 1,
      mode: "pipeline-dag",
      entryProfile: "coordinator",
      worktreePolicy: "optional",
      delegationRules: [
        {
          fromProfile: "coordinator",
          toProfiles: ["researcher", "builder", "writer"],
          allowedScopes: ["same-workspace", "sibling-worktree"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "coordinator",
          toProfiles: ["reviewer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "builder",
          toProfiles: ["reviewer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "writer",
          toProfiles: ["reviewer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
      ],
      acceptanceGates: [],
    };

    const { container } = renderTopo(
      <SuiteMiniTopology
        orchestration={orchestration}
        profiles={[
          { name: "coordinator", archetype: "planner" },
          { name: "researcher", archetype: "scout" },
          { name: "builder", archetype: "builder" },
          { name: "writer", archetype: "chronicler" },
          { name: "reviewer", archetype: "critic" },
        ]}
        selectedRole="coordinator"
        onSelectRole={vi.fn()}
      />,
    );

    const coord = screen.getByRole("button", { name: "coordinator" });
    const builder = screen.getByRole("button", { name: "builder" });
    const reviewer = screen.getByRole("button", { name: "reviewer" });

    const leftOf = (el: HTMLElement) => Number.parseFloat(el.style.left);
    expect(leftOf(coord)).toBeLessThan(leftOf(builder));
    expect(leftOf(builder)).toBeLessThan(leftOf(reviewer));

    // Skip edge coordinator -> reviewer should be marked .is-skip
    const skipEdges = container.querySelectorAll(".suite-topo-edge.is-skip");
    expect(skipEdges.length).toBe(1);
  });

  it("avoids false cross-host styling, separates adjacent human-gate badges, and spotlights hovered lineage", () => {
    const onSelect = vi.fn();
    const orchestration: SuitePackage["orchestration"] = {
      schemaVersion: 1,
      mode: "council",
      entryProfile: "coordinator",
      worktreePolicy: "none",
      delegationRules: [
        {
          fromProfile: "coordinator",
          toProfiles: ["researcher", "reviewer"],
          allowedScopes: ["same-workspace", "cross-host"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "coordinator",
          toProfiles: ["builder", "writer"],
          allowedScopes: ["same-workspace", "sibling-worktree"],
          defaultGate: "human",
          requireExplicitReport: true,
        },
      ],
      acceptanceGates: [],
    };

    const { container } = renderTopo(
      <SuiteMiniTopology
        orchestration={orchestration}
        profiles={[
          { name: "coordinator", archetype: "planner" },
          { name: "researcher", archetype: "scout" },
          { name: "reviewer", archetype: "critic" },
          { name: "builder", archetype: "builder" },
          { name: "writer", archetype: "chronicler" },
        ]}
        rolePreviews={[
          { role: "coordinator", resolvedExecutor: "codex" },
          { role: "reviewer", resolvedExecutor: "claude", heterogeneousWith: "builder" },
        ]}
        selectedRole="coordinator"
        onSelectRole={onSelect}
      />,
    );

    // Optional cross-host as secondary scope should NOT paint edges as cross-host dashed
    expect(container.querySelectorAll('.suite-topo-edge[data-scope="cross-host"]').length).toBe(0);

    // Adjacent human gate badges (builder & writer) must never collide
    const gates = [...container.querySelectorAll<HTMLElement>(".suite-topo-edge-gate")];
    expect(gates.length).toBe(2);
    const p0 = { x: Number.parseFloat(gates[0]!.style.left), y: Number.parseFloat(gates[0]!.style.top) };
    const p1 = { x: Number.parseFloat(gates[1]!.style.left), y: Number.parseFloat(gates[1]!.style.top) };
    expect(Math.hypot(p0.x - p1.x, p0.y - p1.y)).toBeGreaterThanOrEqual(20);

    // Clicking a node calls onSelectRole and hovering spotlights connected lineage
    const reviewerBtn = screen.getByRole("button", { name: "reviewer" });
    fireEvent.mouseEnter(reviewerBtn);
    expect(screen.getByRole("button", { name: "writer" }).className).toContain("is-dim");
    expect(screen.getByRole("button", { name: "coordinator" }).className).toContain("is-lit");

    fireEvent.click(reviewerBtn);
    expect(onSelect).toHaveBeenCalledWith("reviewer");
  });

  it("keeps hovered role active when moving from stage to inspector and clears on card leave", () => {
    const onOverride = vi.fn();
    const orchestration: SuitePackage["orchestration"] = {
      schemaVersion: 1,
      mode: "hub-spoke",
      entryProfile: "coordinator",
      worktreePolicy: "optional",
      delegationRules: [
        {
          fromProfile: "coordinator",
          toProfiles: ["builder", "reviewer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
      ],
      acceptanceGates: [],
    };

    const { container } = renderTopo(
      <SuiteMiniTopology
        orchestration={orchestration}
        profiles={[
          { name: "coordinator", archetype: "planner" },
          { name: "builder", archetype: "builder" },
          { name: "reviewer", archetype: "critic" },
        ]}
        rolePreviews={[
          { role: "coordinator", resolvedExecutor: "claude" },
          { role: "builder", resolvedExecutor: "codex" },
          { role: "reviewer", resolvedExecutor: "claude" },
        ]}
        selectedRole="coordinator"
        onSelectRole={vi.fn()}
        onOverrideRole={onOverride}
      />,
    );

    const card = container.querySelector<HTMLElement>(".suite-topo-card")!;
    const stage = container.querySelector<HTMLElement>(".suite-topo-stage")!;
    const reviewerBtn = screen.getByRole("button", { name: "reviewer" });

    fireEvent.mouseEnter(reviewerBtn);
    const overrideBtn = container.querySelector<HTMLButtonElement>(".suite-topo-ins-exec.is-btn");
    expect(overrideBtn).not.toBeNull();
    // Leaving the node or stage toward the inspector must NOT clear the hovered role
    fireEvent.mouseLeave(reviewerBtn, { relatedTarget: stage });
    fireEvent.mouseLeave(stage, { relatedTarget: overrideBtn });

    fireEvent.click(overrideBtn!);
    expect(onOverride).toHaveBeenCalledWith(overrideBtn, "reviewer");

    // Leaving the outer card clears hover spotlight cleanly
    fireEvent.mouseLeave(card);
    expect(card.dataset.spotlight).toBeUndefined();
  });

  it("prevents sticky touch dimming, expands bounds for back-edges/multi-skip-edges, and localizes node titles", () => {
    const orchestration: SuitePackage["orchestration"] = {
      schemaVersion: 1,
      mode: "pipeline-dag",
      entryProfile: "coordinator",
      worktreePolicy: "optional",
      delegationRules: [
        {
          fromProfile: "coordinator",
          toProfiles: ["builder", "reviewer", "writer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "builder",
          toProfiles: ["reviewer", "writer"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
        {
          fromProfile: "reviewer",
          toProfiles: ["builder"],
          allowedScopes: ["same-workspace"],
          defaultGate: "auto",
          requireExplicitReport: true,
        },
      ],
      acceptanceGates: [],
    };

    const { container } = renderTopo(
      <SuiteMiniTopology
        orchestration={orchestration}
        profiles={[
          { name: "coordinator", archetype: "planner" },
          { name: "builder", archetype: "builder" },
          { name: "reviewer", archetype: "critic" },
          { name: "writer", archetype: "chronicler" },
        ]}
        selectedRole="coordinator"
        onSelectRole={vi.fn()}
      />,
      "zh-CN",
    );

    // Localized Chinese display title appears on the node while preserving accessible slug
    const coordBtn = screen.getByRole("button", { name: "coordinator" });
    expect(coordBtn.textContent).toContain("协调");

    // Multiple skip edges + back edge expand SVG viewBox beyond the rightmost node edge
    const svg = container.querySelector<SVGSVGElement>(".suite-topo-edges-svg")!;
    const svgWidth = Number(svg.getAttribute("width"));
    const reviewerBtn = screen.getByRole("button", { name: "reviewer" });
    const reviewerRight = Number.parseFloat(reviewerBtn.style.left) + Number.parseFloat(reviewerBtn.style.width);
    expect(svgWidth).toBeGreaterThan(reviewerRight + 16);

    // Touch tap must not leave sticky hover spotlight dimming the canvas
    fireEvent.pointerDown(reviewerBtn, { pointerType: "touch" });
    fireEvent.mouseEnter(reviewerBtn);
    expect(container.querySelector<HTMLElement>(".suite-topo-card")?.dataset.spotlight).toBeUndefined();
    expect(coordBtn.className).not.toContain("is-dim");
  });
});
