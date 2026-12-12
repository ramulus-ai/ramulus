import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeDiffs } from "../claude.ts";
import { changeDiffs } from "../codex.ts";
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
