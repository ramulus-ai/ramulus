// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("./boot.ts", () => ({ runDesktopBoot: vi.fn(async () => true) }));

it("avoids document-wide style invalidation from startup selectors", () => {
  const styles = readFileSync(join(import.meta.dirname, "startup.css"), "utf8");
  expect(styles).toContain("html[data-booting]");
  expect(styles).not.toMatch(/(?:html|:root)\b[^{}]*:has\(/);
});

it("keeps startup styles until the Workbench replaces the shell", async () => {
  const markup = readFileSync(join(import.meta.dirname, "index.html"), "utf8");
  const page = new DOMParser().parseFromString(markup.replace(/<link[^>]*>/g, ""), "text/html");
  expect(page.documentElement.hasAttribute("data-booting")).toBe(true);
  const root = document.importNode(page.getElementById("root")!, true);
  document.body.append(root);
  document.documentElement.setAttribute("data-booting", "");
  await import("./main.ts");

  root.append(document.createElement("div"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.documentElement.hasAttribute("data-booting")).toBe(true);
  root.replaceChildren(document.createElement("main"));
  await vi.waitFor(() => expect(document.documentElement.hasAttribute("data-booting")).toBe(false));
});
