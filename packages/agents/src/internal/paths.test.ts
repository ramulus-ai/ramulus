import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeDiffs } from "../claude.ts";
import { changeDiffs } from "../codex.ts";
import { parseAgyWorkspaceUris } from "./acp-discovery.ts";
import { composeTurnText, isImageAttachment, readImageBase64 } from "./attachments.ts";
import { normalizeWorkspacePath } from "./paths.ts";

describe("normalizeWorkspacePath", () => {
  it("relativizes paths inside cwd and marks paths outside cwd as external", () => {
    expect(normalizeWorkspacePath("/repo/src/app.ts", "/repo")).toEqual({ path: "src/app.ts" });
    expect(normalizeWorkspacePath("src\\ui\\Button.tsx", "/repo")).toEqual({ path: "src/ui/Button.tsx" });
    expect(normalizeWorkspacePath("/etc/hosts", "/repo")).toEqual({ path: "/etc/hosts", external: true });
    expect(normalizeWorkspacePath("../sibling/file.ts", "/repo/sub")).toEqual({
      path: "/repo/sibling/file.ts",
      external: true,
    });
  });

  it("normalizes URI-rooted Windows drive paths reported by ACP agents", () => {
    expect(
      normalizeWorkspacePath(
        "/D:/workspace/games/巷口便当铺/tests/ui-baseline/04-settings.png",
        "D:\\workspace\\games\\巷口便当铺",
      ),
    ).toEqual({ path: "tests/ui-baseline/04-settings.png" });
    expect(normalizeWorkspacePath("/C:/Users/me/.agents/skills/image-gen/SKILL.md", "D:\\repo")).toEqual({
      path: "C:/Users/me/.agents/skills/image-gen/SKILL.md",
      external: true,
    });
    expect(normalizeWorkspacePath("src\\ui\\Button.tsx", "D:/repo")).toEqual({ path: "src/ui/Button.tsx" });
    expect(normalizeWorkspacePath("/repo/src/app.ts", "D:\\repo")).toEqual({ path: "src/app.ts" });
  });

  it.each([
    ["D:\\repo", "\\d:\\REPO\\a.png", { path: "a.png" }],
    ["D:/repo", "file:///D:/repo/图%20%23%2520.png", { path: "图 #%20.png" }],
    ["D:/repo", "C:/D:/repo/a.png", { path: "a.png" }],
    ["D:/repo", "file:///C:/D:/repo/a.png", { path: "a.png" }],
    ["D:/repo", "file:///D%3A/repo/a.png", { path: "a.png" }],
    ["D:/repo", "file:///D:/repo/a%00.png", { path: "" }],
    ["D:/repo", "https://example.org/test.png", { path: "" }],
    ["D:/repo", "file:///D:/repo/a%2Fb.png", { path: "" }],
    ["/repo", "file://other/path.png", { path: "" }],
    ["D:/repo", "file:///C:/folder/a%20b.png", { path: "C:/folder/a b.png", external: true }],
    ["D:/repo", "/D:/repo/a%20b#1.png", { path: "a%20b#1.png" }],
    ["D:/repo", "/d:/repo/../other/a.ts", { path: "d:/other/a.ts", external: true }],
    ["//server/share/repo", "\\\\SERVER\\share\\repo\\a.ts", { path: "a.ts" }],
    ["\\\\server\\share\\repo", "file://server/share/repo/a%20b.ts", { path: "a b.ts" }],
    ["/repo", "/D:/repo/a.ts", { path: "/D:/repo/a.ts", external: true }],
    ["/repo", "C:/D:/file.png", { path: "C:/D:/file.png" }],
    ["/repo", "file:///repo/a%20b.ts", { path: "a b.ts" }],
  ] as const)("resolves %s and %s using the workspace path format", (cwd, raw, expected) => {
    expect(normalizeWorkspacePath(raw, cwd)).toEqual(expected);
  });
});

it("uses the same agy workspace across history, usage and tool paths", () => {
  const metadata = JSON.stringify(["file:///D:/My%20Project", "/D:/My Project", "file:///D:/invalid%2Fpath"]);
  expect(parseAgyWorkspaceUris(metadata, "D:\\My Project").map((p) => p.replaceAll("\\", "/"))).toEqual([
    "D:/My Project",
    "D:/My Project",
  ]);
  expect(parseAgyWorkspaceUris("/D:/My Project", "/repo")).toEqual(["/D:/My Project"]);
});

describe("adapter diff normalization", () => {
  it("stores Codex unified diff in patch and maps changeKind", () => {
    const diffs = changeDiffs(
      [
        { path: "/repo/src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
        { path: "/repo/src/new.ts", kind: "add", diff: "@@ -0,0 +1 @@\n+hello\n" },
        { path: "/other/file.txt", kind: "delete", diff: "@@ -1 +0,0 @@\n-gone\n" },
      ],
      "/repo",
    );
    expect(diffs).toEqual([
      { path: "src/a.ts", changeKind: "edit", oldText: null, newText: "", patch: "@@ -1 +1 @@\n-old\n+new\n" },
      { path: "src/new.ts", changeKind: "create", oldText: null, newText: "", patch: "@@ -0,0 +1 @@\n+hello\n" },
      {
        path: "/other/file.txt",
        external: true,
        changeKind: "delete",
        oldText: null,
        newText: "",
        patch: "@@ -1 +0,0 @@\n-gone\n",
      },
    ]);
  });

  it("omits invalid file URLs from diffs instead of storing empty filenames", () => {
    const path = "file:///D:/repo/img%2Fignored.png";
    expect(changeDiffs([{ path, kind: "add", diff: "+x" }], "D:/repo")).toEqual([]);
    expect(claudeDiffs("Edit", { file_path: path, old_string: "a", new_string: "b" }, "D:/repo")).toBeNull();
  });

  it("relativizes Claude MultiEdit paths and sets changeKind", () => {
    const diffs = claudeDiffs(
      "MultiEdit",
      {
        file_path: "/repo/packages/app.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d" },
        ],
      },
      "/repo",
    );
    expect(diffs).toEqual([
      { path: "packages/app.ts", changeKind: "edit", oldText: "a", newText: "b" },
      { path: "packages/app.ts", changeKind: "edit", oldText: "c", newText: "d" },
    ]);
  });
});

describe("attachment helpers", () => {
  it("reads image bytes as base64 and composes snippet context text", async () => {
    const imgPath = join(tmpdir(), `ramulus-test-${Date.now()}.png`);
    await writeFile(imgPath, Buffer.from([137, 80, 78, 71]));
    const imgAtt = {
      id: "att1",
      kind: "image" as const,
      name: "shot.png",
      mime: "image/png",
      size: 4,
      sha256: "a".repeat(64),
      filePath: imgPath,
    };
    expect(isImageAttachment(imgAtt)).toBe(true);
    expect(await readImageBase64(imgAtt)).toEqual({ data: "iVBORw==", mimeType: "image/png" });

    const text = composeTurnText("Check this", [
      imgAtt,
      {
        id: "att2",
        kind: "snippet",
        name: "snippet.ts",
        mime: "text/plain",
        size: 10,
        sha256: "b".repeat(64),
        sourcePath: "src/index.ts",
        lineStart: 10,
        lineEnd: 20,
        language: "ts",
        inlineText: "const x = 1;",
      },
    ]);
    expect(text).toContain("Check this");
    expect(text).toContain("src/index.ts:10-20");
    expect(text).toContain("const x = 1;");
  });
});
