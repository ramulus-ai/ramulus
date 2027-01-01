import { useEffect, useEffectEvent, useRef } from "react";
import { useT } from "../../i18n.tsx";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";

/** Keep an explicit button for keyboard access, failed requests and browsers without an observer. */
export function MarketContinuation({
  count,
  pending,
  failed,
  load,
}: {
  count: number;
  pending: boolean;
  failed: boolean;
  load: () => void;
}) {
  const t = useT();
  const visible = usePanelVisible();
  const target = useRef<HTMLDivElement>(null);
  const lastAutoCount = useRef<number | null>(null);
  const request = useEffectEvent(() => {
    // A sparse category can produce no new matches. Don't drain the directory in the background.
    if (!visible || pending || failed || lastAutoCount.current === count) return;
    lastAutoCount.current = count;
    load();
  });
  useEffect(() => {
    const node = target.current;
    if (
      !visible ||
      pending ||
      failed ||
      !node ||
      lastAutoCount.current === count ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) request();
      },
      { root: node.closest(".pane-body"), rootMargin: "0px 0px 600px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible, pending, failed, count]);

  return (
    <div ref={target} className="lib-mkt-load-more">
      {failed ? <span role="alert">{t("library.market.nextError")}</span> : null}
      <LoadMoreButton
        className="sm"
        icon="down"
        pending={pending}
        onClick={load}
        label={t(failed ? "library.market.retry" : "library.market.loadMore")}
      />
    </div>
  );
}
