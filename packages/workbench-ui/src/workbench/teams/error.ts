import { HostRequestError } from "@ramulus/client";
import type { T } from "../../i18n.tsx";
export function errorText(t: T, e: unknown) {
  if (e instanceof HostRequestError) {
    if (e.code === "team_last_admin") return t("team.last");
    if (e.code === "team_model") return t("team.modelUnavailable");
    if (e.code === "team_unknown") return t("team.unknown");
    if (e.code === "team_policy_expired") return t("team.expired");
    if (e.code === "team_root_changed") return t("team.rootChanged");
    if (e.status === 409) return t("team.conflict");
    if ([401, 403, 404].includes(e.status)) return t("team.denied");
  }
  return t("team.error");
}
