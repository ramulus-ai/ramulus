import { loadShareClient, readShareLink } from "./share-viewer-link.ts";

// Decide before importing a shell. Even a malformed share link must not dial a Host.
if (/^\/s(?:\/|$)/i.test(location.pathname)) {
  const shareId = /^\/s\/([A-Za-z0-9_-]{6,64})\/?$/i.exec(location.pathname)?.[1] ?? "";
  void import("./ShareViewer.tsx").then(({ mountShareViewer }) => {
    const root = document.getElementById("root");
    if (!root) throw new Error("Missing #root mount element");
    mountShareViewer(root, shareId);
  });
  // Overlap a usable link's SDK download with React. The reader checks the latest hash
  // and reuses the browser's module map before starting any Cloud request.
  if (readShareLink(shareId, location.hash).key) void loadShareClient();
} else {
  void import("./main.tsx");
}
