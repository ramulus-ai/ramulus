import { createTeamServiceClient, HostRequestError } from "@ramulus/client";
import { DEFAULT_CLOUD_CONTROL_PLANE_URL } from "@ramulus/core";
import { ensureFreshCloudSession, getCloudAccountSnapshot } from "../../model/use-cloud-account.ts";

// A typed address, a Host binding alone and an invitation must never choose the destination
// of a Ramulus access token. The managed authority lives on the account API origin.
export function managedTeamService(accountId: string, sessionId?: string) {
  const current = () => {
    const { session, hostStatus } = getCloudAccountSnapshot();
    if (
      hostStatus?.enabled === false ||
      (hostStatus?.controlPlaneUrl && hostStatus.controlPlaneUrl !== DEFAULT_CLOUD_CONTROL_PLANE_URL)
    )
      throw new HostRequestError(503, "team_unavailable", "team_unavailable");
    return session?.user.id === accountId && session.sessionId === sessionId;
  };
  return createTeamServiceClient(DEFAULT_CLOUD_CONTROL_PLANE_URL, async () => {
    if (!current()) throw new HostRequestError(401, "team_auth", "team_auth");
    const session = await ensureFreshCloudSession();
    if (!session || session.user.id !== accountId || session.sessionId !== sessionId || !current())
      throw new HostRequestError(401, "team_auth", "team_auth");
    return session.accessToken;
  });
}
