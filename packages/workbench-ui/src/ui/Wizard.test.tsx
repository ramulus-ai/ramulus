import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardToggleList,
  WizardToggleRow,
} from "./Wizard.tsx";

const i18n = createI18n("en");

function wrap(node: React.ReactNode) {
  return <I18nProvider i18n={i18n}>{node}</I18nProvider>;
}

afterEach(cleanup);

describe("Wizard primitives", () => {
  it("marks active and reached steps in WizardRail and allows jumping back to reached steps only", () => {
    const onSelect = vi.fn();
    render(
      wrap(
        <WizardRail
          steps={[
            { id: "scope", label: "Workspaces" },
            { id: "perms", label: "Permissions" },
            { id: "share", label: "Share" },
          ]}
          current={1}
          highest={1}
          onSelect={onSelect}
        />,
      ),
    );
    const scopeBtn = screen.getByRole("button", { name: "Workspaces" });
    const permsBtn = screen.getByRole("button", { name: "Permissions" });
    const shareBtn = screen.getByRole("button", { name: "Share" });

    expect(permsBtn.getAttribute("aria-current")).toBe("step");
    expect(permsBtn.hasAttribute("disabled")).toBe(true);
    expect(shareBtn.hasAttribute("disabled")).toBe(true);
    expect(scopeBtn.hasAttribute("disabled")).toBe(false);

    fireEvent.click(scopeBtn);
    expect(onSelect).toHaveBeenCalledWith(0);
  });

  it("supports arrow-key roving selection in radio WizardOptionGroup", () => {
    function Demo() {
      const [val, setVal] = useState("a");
      return (
        <WizardOptionGroup mode="radio" label="Choice">
          <WizardOptionCard icon="folder" title="Alpha" selected={val === "a"} onSelect={() => setVal("a")} />
          <WizardOptionCard icon="server" title="Beta" selected={val === "b"} onSelect={() => setVal("b")} />
          <WizardOptionCard icon="globe" title="Gamma" selected={val === "c"} onSelect={() => setVal("c")} />
        </WizardOptionGroup>
      );
    }

    render(wrap(<Demo />));
    const alpha = screen.getByRole("radio", { name: /Alpha/ });
    const beta = screen.getByRole("radio", { name: /Beta/ });
    const gamma = screen.getByRole("radio", { name: /Gamma/ });

    expect(alpha.getAttribute("aria-checked")).toBe("true");
    alpha.focus();
    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    expect(beta.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(beta, { key: "ArrowDown" });
    expect(gamma.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(gamma, { key: "ArrowUp" });
    expect(beta.getAttribute("aria-checked")).toBe("true");
  });

  it("supports multi-select check cards and grouped switch rows", () => {
    const onToggle = vi.fn();
    function Demo() {
      const [picked, setPicked] = useState<string[]>(["ws-1"]);
      const [relay, setRelay] = useState(false);
      return (
        <>
          <WizardOptionGroup mode="check" label="Workspaces">
            <WizardOptionCard
              mode="check"
              title="Core"
              selected={picked.includes("ws-1")}
              onSelect={() => setPicked((p) => (p.includes("ws-1") ? p.filter((x) => x !== "ws-1") : [...p, "ws-1"]))}
            />
            <WizardOptionCard
              mode="check"
              title="Docs"
              selected={picked.includes("ws-2")}
              onSelect={() => setPicked((p) => (p.includes("ws-2") ? p.filter((x) => x !== "ws-2") : [...p, "ws-2"]))}
            />
          </WizardOptionGroup>
          <WizardToggleList>
            <WizardToggleRow title="Read" description="Always included" checked disabled onChange={onToggle} />
            <WizardToggleRow
              title="Allow Relay"
              description="Fallback route"
              checked={relay}
              onChange={(next) => {
                setRelay(next);
                onToggle(next);
              }}
            />
          </WizardToggleList>
        </>
      );
    }

    render(wrap(<Demo />));
    const docsCard = screen.getByRole("checkbox", { name: /Docs/ });
    expect(docsCard.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(docsCard);
    expect(docsCard.getAttribute("aria-checked")).toBe("true");

    const readSwitch = screen.getByRole("switch", { name: "Read" });
    expect(readSwitch.hasAttribute("disabled")).toBe(true);

    const relaySwitch = screen.getByRole("switch", { name: "Allow Relay" });
    expect(relaySwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(relaySwitch);
    expect(relaySwitch.getAttribute("aria-checked")).toBe("true");
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it("renders WizardHead, WizardFacts, WizardDone and WizardFooter controls", () => {
    const onBack = vi.fn();
    const onCancel = vi.fn();
    const onPrimary = vi.fn();

    render(
      wrap(
        <>
          <WizardHead title="Review setup" sub="Check details before continuing." badge="2 selected" />
          <WizardFacts
            items={[
              { label: "Host", value: "This Mac" },
              { label: "Path", value: "/dev/app", mono: true },
            ]}
          />
          <WizardDone
            icon="folder"
            title="Workspace ready"
            sub="Start an Agent whenever you are ready."
            actions={<button type="button">New Agent</button>}
          />
          <WizardFooter
            onBack={onBack}
            stepLabel="2 / 2"
            onCancel={onCancel}
            primaryType="button"
            primaryLabel="Finish"
            onPrimary={onPrimary}
          />
        </>,
      ),
    );

    expect(screen.getByText("Review setup")).toBeTruthy();
    expect(screen.getByText("2 selected")).toBeTruthy();
    expect(screen.getByText("/dev/app")).toBeTruthy();
    expect(screen.getByText("Workspace ready")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onPrimary).toHaveBeenCalledTimes(1);
  });
});
