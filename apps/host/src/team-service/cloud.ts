import { CloudApiError, type CloudClient } from "@ramulus/client";
import { TeamFault } from "../teams/proofs.ts";
import type { TeamAuthentication } from "./service.ts";

export function cloudTeamAuthentication(cloud: Pick<CloudClient, "getAccount">): TeamAuthentication {
  return async (token) => {
    try {
      const { user } = await cloud.getAccount(token, AbortSignal.timeout(8000));
      return { account: user.id, name: user.displayName.slice(0, 100) };
    } catch (error) {
      // Only a rejected credential requires signing in again. An outage grants no access.
      if (error instanceof CloudApiError && error.status === 401) return null;
      if (error instanceof CloudApiError && error.status === 403) throw new TeamFault(403, "team_account_denied");
      throw new TeamFault(503, "team_unavailable");
    }
  };
}
