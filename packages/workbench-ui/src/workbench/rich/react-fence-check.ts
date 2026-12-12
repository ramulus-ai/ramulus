// Lightweight React/JSX fence predicate split out of react-sandbox.ts so Markdown
// parsing never pulls the 53 KB offline JSX compiler & micro-React runtime into initial boot.

const REACT_LANGS = new Set(["jsx", "tsx", "react"]);

/** Returns true when the fence language indicates a React/JSX/TSX code block. */
export function isReactArtifactLang(lang: string): boolean {
  const id = lang.trim().toLowerCase().split(/[\s:]/, 1)[0] ?? "";
  return REACT_LANGS.has(id);
}

/**
 * Detects whether a `jsx` / `tsx` / `react` fenced code block defines a renderable React component
 * (contains JSX markup AND either exports/defines a component or returns JSX).
 */
export function isRenderableReactFence(lang: string, code: string): boolean {
  if (!isReactArtifactLang(lang)) return false;
  const trimmed = code.trim();
  if (trimmed.length < 12) return false;
  const hasJsx = /<[A-Za-z][A-Za-z0-9_.-]*(?:\s[\s\S]*?)?\/?>|<>[\s\S]*<\/>/.test(trimmed);
  if (!hasJsx) return false;
  const hasComponentDef =
    /\bexport\s+default\b/.test(trimmed) ||
    /\bfunction\s+[A-Z][A-Za-z0-9_]*\s*\(/.test(trimmed) ||
    /\b(?:const|let|var)\s+[A-Z][A-Za-z0-9_]*\s*(?::[^=]+)?=\s*(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|\bfunction\b)/.test(
      trimmed,
    ) ||
    /\breturn\s*\(?\s*</.test(trimmed);
  return hasComponentDef;
}
