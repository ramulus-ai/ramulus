import { Icon, ProviderLogo } from "../icons.tsx";
import type { ResolvedAgentAuth } from "./model/agent-auth.ts";

export function AccountLabel({ auth, pending }: { auth: ResolvedAgentAuth; pending: boolean }) {
  const { customCredential, billingNotice } = auth;
  return (
    <>
      {auth.reviewRequired ? (
        <Icon name="info" cls="xs" />
      ) : pending ? (
        <Icon name="clock" cls="xs" />
      ) : auth.isolatedProfile ? (
        <Icon name="shield" cls="xs" />
      ) : customCredential ? (
        <span className="conv-auth-logo">
          <ProviderLogo provider={customCredential.provider} kind={customCredential.kind} />
        </span>
      ) : (
        <Icon name={auth.effectivePool ? "bolt" : "key"} cls="xs" />
      )}
      <span className="conv-account-label">
        <span className="ell">{auth.activeLabel}</span>
        {billingNotice && <span className="conv-account-risk">{billingNotice}</span>}
      </span>
    </>
  );
}

export function handoffDescription(message: string, charge?: string) {
  if (!charge) return message;
  return (
    <>
      <div>{message}</div>
      <div className="conv-account-risk">{charge}</div>
    </>
  );
}
