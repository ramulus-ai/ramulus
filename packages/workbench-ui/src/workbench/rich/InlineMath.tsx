// Lazy-loaded KaTeX math renderer (block & inline) with LRU HTML cache and click-to-copy LaTeX.
import { memo, useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { attemptChunkRecovery } from "../../ui/lazy-chunk.tsx";
import { textRenderCache } from "./lru.ts";

const mathCache = textRenderCache(400, 1 * 1024 * 1024);
let cachedKatex: typeof import("katex").default | null = null;
let katexModPromise: Promise<typeof import("katex")> | null = null;
let katexCssPromise: Promise<unknown> | null = null;

async function loadKatex() {
  if (cachedKatex) return cachedKatex;
  if (!katexCssPromise) {
    katexCssPromise = import("katex/dist/katex.min.css").catch(() => {
      katexCssPromise = null;
    });
  }
  if (!katexModPromise) {
    katexModPromise = import("katex").catch((err) => {
      katexModPromise = null;
      void attemptChunkRecovery(err, "background");
      throw err;
    });
  }
  // Await KaTeX CSS alongside JS so rendered MathML+HTML never flashes unstyled/duplicated before styles apply.
  const [mod] = await Promise.all([katexModPromise, katexCssPromise]);
  cachedKatex = mod.default;
  return cachedKatex;
}

/** Returns true once KaTeX JS + CSS have finished loading into memory. */
export function isKatexLoaded(): boolean {
  return cachedKatex !== null;
}

/** Lazy-loads KaTeX only when `needed` is true, returning true once synchronous rendering is ready. */
export function useKatexReady(needed: boolean): boolean {
  const [ready, setReady] = useState(() => cachedKatex !== null);
  useEffect(() => {
    if (!needed || cachedKatex !== null) {
      if (cachedKatex !== null && !ready) setReady(true);
      return;
    }
    let alive = true;
    void loadKatex()
      .then(() => {
        if (alive) setReady(true);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [needed, ready]);
  return cachedKatex !== null || ready;
}

/** Synchronously renders LaTeX when the result is cached or KaTeX has already finished loading (zero fallback flash). */
export function renderKatexSync(tex: string, displayMode = false): string | null {
  const cacheKey = `${displayMode ? "B" : "I"}\0${tex}`;
  const cached = mathCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (!cachedKatex) return null;
  const rendered = cachedKatex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
  mathCache.set(cacheKey, rendered);
  return rendered;
}

/** Lazy-loads KaTeX + CSS and renders a LaTeX expression into cached sanitized HTML (`trust: false`). */
export async function renderKatexToHtml(tex: string, displayMode = false): Promise<string> {
  const cacheKey = `${displayMode ? "B" : "I"}\0${tex}`;
  const cached = mathCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const katex = await loadKatex();
  const rendered = katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
  mathCache.set(cacheKey, rendered);
  return rendered;
}

export const InlineMath = memo(function InlineMath({
  tex,
  displayMode = false,
  onCopy,
}: {
  tex: string;
  displayMode?: boolean;
  onCopy?: ((text: string) => void) | undefined;
}) {
  const t = useT();
  const cacheKey = `${displayMode ? "B" : "I"}\0${tex}`;
  const syncHtml = useMemo(() => renderKatexSync(tex, displayMode), [displayMode, tex]);
  const [asyncHtml, setAsyncHtml] = useState<{ key: string; html: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const html = syncHtml ?? (asyncHtml?.key === cacheKey ? asyncHtml.html : null);

  useEffect(() => {
    if (syncHtml !== null) {
      setFailed(false);
      return;
    }
    let alive = true;
    setFailed(false);
    void loadKatex()
      .then((katex) => {
        if (!alive) return;
        const rendered = katex.renderToString(tex, {
          displayMode,
          throwOnError: false,
          strict: "ignore",
          trust: false,
        });
        mathCache.set(cacheKey, rendered);
        setAsyncHtml({ key: cacheKey, html: rendered });
        setFailed(false);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [cacheKey, displayMode, syncHtml, tex]);

  const copyLatex = () => {
    if (onCopy) onCopy(tex);
    else void copyClientText(tex);
  };

  if (!displayMode) {
    if (failed || html === null) return <code className="math-fallback">${tex}$</code>;
    return (
      <span
        className="math-inline"
        title={tex}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX renderToString with trust:false
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <div className="rich-card rich-math">
      <div className="rich-math-body">
        {failed || html === null ? (
          <pre className="math-fallback-block">
            <code>{tex}</code>
          </pre>
        ) : (
          <div
            className="math-display"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX renderToString with trust:false
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
      <button
        type="button"
        className="ibtn xs rich-math-copy"
        aria-label={t("rich.math.copy")}
        data-tip={t("rich.math.copy")}
        onClick={copyLatex}
      >
        <Icon name="copy" cls="xs" />
      </button>
    </div>
  );
});
