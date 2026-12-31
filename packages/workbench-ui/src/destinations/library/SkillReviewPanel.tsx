import type { SkillContentReview } from "@ramulus/core";
import { useT } from "../../i18n.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";

export function SkillReviewPanel({ review }: { review?: SkillContentReview | undefined }) {
  const t = useT();
  if (!review) return <span className="dim">{t("library.inspect.unchecked")}</span>;
  return (
    <div className="lib-review-update">
      {!review.findings.length && review.checked ? (
        <span className="dim">{t("library.inspect.clear", { count: review.checked })}</span>
      ) : null}
      {review.findings.map((f) => (
        <div className="lib-review-update" key={f.file + f.line + f.code}>
          <strong>
            {t(`library.inspect.${f.code}`)}
            {f.introduced ? ` · ${t("library.inspect.introduced")}` : ""}
          </strong>
          <code>
            {f.file}:{f.line} · {f.excerpt}
          </code>
        </div>
      ))}
      {review.calls.map((c) => (
        <span key={c.name}>
          {t("library.inspect.calls", { name: c.name })}{" "}
          <code>
            {c.file}:{c.line}
          </code>
        </span>
      ))}
      {review.unchecked.length ? (
        <span className="dim">
          {t("library.inspect.unchecked")} · {review.unchecked.join(", ")}
        </span>
      ) : null}
      {review.changed.length ? (
        <Disclosure summary={t("library.inspect.changed")}>
          <div className="lib-review-update">
            {review.changed.map((file) => (
              <code key={file}>{file}</code>
            ))}
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}
