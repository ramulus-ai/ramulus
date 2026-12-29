import { decodeDataUrlToBlob, resolveDownloadFilename } from "../rich/media-actions.ts";

// Keep the iframe free of allow-downloads. Only embedded data can be proposed for saving.
// Never resolve a workspace path, fetch a URL, or let the frame choose the destination.
const MAX_DATA_URL_CHARS = 8 * 1024 * 1024;

export function htmlDownloadBridge() {
  const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
  // Install before page scripts and remove the bootstrap from the document immediately.
  const script = `<script>(() => {
    document.currentScript.remove();
    const send = parent.postMessage.bind(parent);
    window.addEventListener("click", event => {
      if (!event.isTrusted || event.defaultPrevented) return;
      const link = event.target.closest?.("a[download]");
      if (!link || typeof link.href !== "string" || !link.href.startsWith("data:")) return;
      event.preventDefault();
      send({ ramulusFileDownload: "${id}", name: link.download, data: link.href.length <= ${MAX_DATA_URL_CHARS} ? link.href : null }, "*");
    }, true);
  })();</script>`;
  return { id, script };
}

export function embeddedDownload(name: unknown, data: unknown) {
  if (
    typeof name !== "string" ||
    name === "." ||
    name === ".." ||
    name.length > 255 ||
    /[\\/\p{Cc}\p{Cf}]/u.test(name) ||
    typeof data !== "string" ||
    data.length > MAX_DATA_URL_CHARS ||
    !data.startsWith("data:")
  )
    return null;
  const blob = decodeDataUrlToBlob(data);
  if (!blob) return null;
  const filename = resolveDownloadFilename({ fileName: name, mime: blob.type });
  return { blob, filename };
}
