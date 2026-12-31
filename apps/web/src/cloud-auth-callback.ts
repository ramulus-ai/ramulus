import { consumePendingOAuthPkce } from "@ramulus/client";

const invalid = {
  kind: "error",
  error: "oauth_session_expired",
} as const;

/** Link and error notifications cannot authorize a code exchange. Consume a
 * pending sign-in only after validating the shape of its entire redirect. */
export function readCloudAuthCallback(url: URL) {
  const params = url.searchParams;
  const codes = params.getAll("code");
  const linked = params.getAll("linked");
  const errors = params.getAll("error");
  const states = params.getAll("state");
  if (codes.length + linked.length + errors.length !== 1 || states.length > 1) return invalid;
  if (linked[0] === "github" || linked[0] === "google") return { kind: "linked", linked: linked[0] } as const;
  if (errors[0]?.trim()) return { kind: "error", error: errors[0].trim() } as const;
  const code = codes[0];
  if (!code || /[\s\p{Cc}]/u.test(code) || !states[0]) return invalid;
  const pkce = consumePendingOAuthPkce(states[0]);
  if (!pkce || !pkce.codeVerifier || pkce.redirectUri !== `${url.origin}/auth/callback`) return invalid;
  return { kind: "exchange", pkce, code } as const;
}
