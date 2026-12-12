import { describe, expect, it } from "vitest";
import { classifyApprovalRisk } from "./approval.ts";

describe("classifyApprovalRisk", () => {
  it("classifies read operations as low risk", () => {
    const view = classifyApprovalRisk({
      title: "Read file",
      toolKind: "read",
      paths: ["/Users/demo/project/report.xlsx"],
    });
    expect(view.riskTier).toBe("read");
    expect(view.actionKind).toBe("read_file");
    expect(view.summaryKey).toBe("approval.summary.readFiles");
    expect(view.summaryParams).toEqual({ count: 1, target: "report.xlsx" });
  });

  it("classifies file edits as write tier", () => {
    const view = classifyApprovalRisk({
      title: "Edit files",
      toolKind: "edit",
      paths: ["/tmp/a.md", "/tmp/b.md"],
    });
    expect(view.riskTier).toBe("write");
    expect(view.actionKind).toBe("edit_file");
    expect(view.summaryParams).toEqual({ count: 2, target: "a.md" });
  });

  it("classifies normal shell commands as execute tier", () => {
    const view = classifyApprovalRisk({
      title: "Run command",
      toolKind: "execute",
      command: "pnpm test",
      cwd: "/Users/demo/app",
    });
    expect(view.riskTier).toBe("execute");
    expect(view.actionKind).toBe("run_command");
    expect(view.command).toBe("pnpm test");
    expect(view.cwd).toBe("/Users/demo/app");
  });

  it("escalates destructive commands and sensitive paths to high_risk", () => {
    const rmView = classifyApprovalRisk({
      title: "Execute bash",
      command: "rm -rf /tmp/build",
    });
    expect(rmView.riskTier).toBe("high_risk");

    const sshView = classifyApprovalRisk({
      title: "Read file",
      toolKind: "read",
      paths: ["/Users/demo/.ssh/id_ed25519"],
    });
    expect(sshView.riskTier).toBe("high_risk");
    expect(sshView.actionKind).toBe("system");
  });
});
