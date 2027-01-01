// Measure the displayed pixels, not the full-screen gallery or the file's
// natural size. The preview can be off-center due to its toolbar or filmstrip.
export function imageOriginTransform(stage: HTMLElement, mat: HTMLElement, thumbnail: HTMLElement) {
  if (!thumbnail.isConnected || thumbnail.closest('[inert], [aria-hidden="true"]')) return null;
  const source = thumbnail.getBoundingClientRect();
  const target = mat.getBoundingClientRect();
  const box = stage.getBoundingClientRect();
  if (!source.width || !source.height || !target.width || !target.height || !stage.offsetWidth) return null;
  if (source.right <= box.left || source.bottom <= box.top || source.left >= box.right || source.top >= box.bottom)
    return null;
  const zoom = box.width / stage.offsetWidth;
  const scale = Math.min(source.width / target.width, source.height / target.height);
  if (!zoom || scale > 1.1) return null;
  const x = (source.left + source.width / 2 - box.left - (target.left + target.width / 2 - box.left) * scale) / zoom;
  const y = (source.top + source.height / 2 - box.top - (target.top + target.height / 2 - box.top) * scale) / zoom;
  return `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
}
