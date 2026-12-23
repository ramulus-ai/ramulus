import { createI18n, translate } from "@ramulus/i18n";
import { describe, expect, it } from "vitest";
import type { T } from "../../i18n.tsx";
import { commandSummary, shellCommand } from "./command-summary.ts";

const i18n = createI18n("zh-CN");
const t: T = (key, values) => translate(i18n, key, values);
const label = (command: string) => commandSummary(t, command, { toolKind: "execute", title: command });

describe("local command summaries", () => {
  it("recognizes common wrapped commands without repeating arguments", () => {
    expect(label("/bin/zsh -lc 'git status --short --branch'")).toBe("检查 Git 状态");
    expect(label("git diff --stat")).toBe("查看 Git 改动");
    expect(label("cat src/EntityAvatar.tsx")).toBe("查看 EntityAvatar.tsx");
    expect(label("pnpm run test -- --verbose")).toBe("运行测试 · pnpm test");
    expect(label("cd web && pnpm --filter @project/ui build")).toBe("构建项目 · pnpm build");
    expect(label("pnpm exec vitest run src/form.test.ts --verbose")).toBe("运行测试 · vitest");
    expect(label("rg -n 'query' src/")).toBe("使用 rg 搜索");
  });

  it("marks partial summaries and avoids interpreting script bodies as separate operations", () => {
    expect(label("git status && git diff")).toBe("检查 Git 状态…");
    expect(label("node -e 'console.log(1); git diff'")).toBe("运行 node…");
    expect(label("cat > data.ts <<'EOF'\ngit diff\nEOF")).toBe("运行 cat…");
    expect(label("FOO=value pnpm test")).toBe("执行命令");
  });

  it("keeps title-only commands accessible and leaves unrelated tool inputs alone", () => {
    expect(shellCommand({ toolKind: "execute", input: null, title: "git diff --stat" })).toBe("git diff --stat");
    expect(shellCommand({ toolKind: "read", input: { path: "foo" }, title: "Read foo" })).toBeNull();
    expect(shellCommand({ toolKind: "mcp", input: { command: "git diff" }, title: "server.action" })).toBeNull();
    expect(shellCommand({ toolKind: "execute", input: { command: "", cmd: "git diff" }, title: "Run" })).toBe(
      "git diff",
    );
  });
});
