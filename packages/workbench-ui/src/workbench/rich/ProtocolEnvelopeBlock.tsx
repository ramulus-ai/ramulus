// Calm, generous-radius rendering for Ramulus & external runtime protocol envelopes
// (`<carried_context>`, `<system-reminder>`, `<task-notification>`, `<teammate-message>`,
// `<turn_aborted>`, local CLI command wrappers, and `<!-- ramulus:human:start -->` blocks).
// Uses the shared `<Disclosure>` primitive (outline chevron, never browser black triangles).
import type { ProtocolEnvelope } from "@ramulus/core";
import { memo } from "react";
import { Icon } from "../../icons.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";

export const ProtocolEnvelopeBlock = memo(function ProtocolEnvelopeBlock({
  envelope,
  renderedBodyHtml,
}: {
  envelope: ProtocolEnvelope;
  renderedBodyHtml?: string | undefined;
}) {
  if (envelope.policy === "hide") return null;

  if (envelope.policy === "callout") {
    return (
      <div className="rm-envelope-callout" data-envelope-tag={envelope.tag}>
        <div className="rm-envelope-callout-h">
          <Icon name="shield" cls="xs" />
          <span>{envelope.label}</span>
        </div>
        {renderedBodyHtml ? (
          <div
            className="rm-envelope-callout-body"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: DOMPurify-sanitized entity-enhanced markdown
            dangerouslySetInnerHTML={{ __html: renderedBodyHtml }}
          />
        ) : (
          <div className="rm-envelope-callout-body">{envelope.body}</div>
        )}
      </div>
    );
  }

  return (
    <div className="rm-envelope-wrap" data-envelope-tag={envelope.tag}>
      <Disclosure
        variant="pill"
        className="rm-envelope-disc"
        summary={envelope.label}
        trailing={<span className="rm-envelope-tag">{envelope.tag}</span>}
      >
        <pre className="rm-envelope-body">{envelope.body || envelope.raw}</pre>
      </Disclosure>
    </div>
  );
});
