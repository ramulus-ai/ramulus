// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { imageOriginTransform } from "./image-origin.ts";

it("centers a fitted image on its live thumbnail despite zoom and asymmetric gallery chrome", () => {
  const stage = document.createElement("div");
  const mat = document.createElement("div");
  const thumb = document.createElement("button");
  document.body.append(thumb);
  try {
    Object.defineProperty(stage, "offsetWidth", { value: 800 });
    stage.getBoundingClientRect = () => new DOMRect(100, 50, 1000, 800);
    mat.getBoundingClientRect = () => new DOMRect(200, 150, 800, 400);
    thumb.getBoundingClientRect = () => new DOMRect(150, 100, 100, 100);
    expect(imageOriginTransform(stage, mat, thumb)).toBe("translate3d(30px, 50px, 0) scale(0.125)");
    thumb.setAttribute("inert", "");
    expect(imageOriginTransform(stage, mat, thumb)).toBeNull();
    thumb.removeAttribute("inert");
    thumb.getBoundingClientRect = () => new DOMRect(120, 910, 100, 50);
    expect(imageOriginTransform(stage, mat, thumb)).toBeNull();
    thumb.getBoundingClientRect = () => new DOMRect(150, 100, 100, 100);
    thumb.remove();
    expect(imageOriginTransform(stage, mat, thumb)).toBeNull();
  } finally {
    thumb.remove();
  }
});
