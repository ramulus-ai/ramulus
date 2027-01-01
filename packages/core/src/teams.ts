// Public team protocol. Personal pairing and the ordinary Host command surface stay separate.
import { z } from "zod";
import { AttachmentRef, PermissionOption, QuestionSpec, RequestAnswer } from "./agent-protocol.ts";
import { HostIdentity, isLoopbackHostname } from "./host-access.ts";

export const TEAM_PROTOCOL = "team.v1";
export const TEAM_POLICY_SECONDS = 900;
export const TEAM_REFRESH_SECONDS = 300;
export const TEAM_SHARING = "/api/team/sharing";
export const TEAM_ENDPOINT = "/api/team";
export const TeamId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const TeamOrigin = z
  .string()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.origin === value &&
        (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname)))
      );
    } catch {
      return false;
    }
  });
export const TeamName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u);
const Revision = z.number().int().nonnegative();
export const TeamLevel = z.enum(["none", "read", "collaborate"]);
export type TeamLevel = z.infer<typeof TeamLevel>;
export const TeamKey = z.strictObject({
  kty: z.literal("OKP"),
  crv: z.literal("Ed25519"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type TeamKey = z.infer<typeof TeamKey>;
export const TeamMember = z.object({ memberId: TeamId, name: TeamName, role: z.enum(["admin", "member"]) });
export type TeamMember = z.infer<typeof TeamMember>;
export const TeamHostIdentity = HostIdentity.omit({ instanceId: true }).extend({ name: TeamName });
export type TeamHostIdentity = z.infer<typeof TeamHostIdentity>;
// A team only advertises reviewed direct paths. Personal Relay credentials
// and pairing grants have no representation in its directory.
export const TeamRoute = z.strictObject({ kind: z.enum(["lan", "tailscale"]), origin: TeamOrigin });
export type TeamRoute = z.infer<typeof TeamRoute>;
const TeamConnectionInfo = z.strictObject({ origin: TeamOrigin, routes: z.array(TeamRoute).max(16).optional() });
export const TeamAddress = TeamHostIdentity.extend(TeamConnectionInfo.shape);
export const TeamRegistration = TeamAddress.extend({
  issuer: TeamOrigin,
  signer: TeamKey,
  teamId: TeamId,
  teamName: TeamName,
  enrollmentId: TeamId,
});
export type TeamRegistration = z.infer<typeof TeamRegistration>;
export const TeamHostRequest = TeamRegistration.omit({ origin: true, routes: true }).extend({ expiresAt: Revision });
export type TeamHostRequest = z.infer<typeof TeamHostRequest>;
export const TeamHostEntry = TeamRegistration.extend({
  confirmed: z.boolean(),
  revision: Revision,
  applied: Revision,
  level: TeamLevel,
});
export type TeamHostEntry = z.infer<typeof TeamHostEntry>;
export const TeamDevice = z.object({ deviceId: TeamId, name: TeamName, memberId: TeamId, publicKey: TeamKey });
export type TeamDevice = z.infer<typeof TeamDevice>;
export const TeamAccess = z.object({ memberId: TeamId, enrollmentId: TeamId, level: TeamLevel });
export const TeamDirectory = z.object({
  protocol: z.literal(TEAM_PROTOCOL),
  teamId: TeamId,
  name: TeamName,
  revision: Revision,
  me: TeamMember,
  members: z.array(TeamMember),
  devices: z.array(TeamDevice),
  hosts: z.array(TeamHostEntry),
  requests: z.array(TeamHostRequest).optional(),
  access: z.array(TeamAccess),
  invites: z.array(z.object({ id: TeamId, account: TeamName, expiresAt: Revision })),
});
export type TeamDirectory = z.infer<typeof TeamDirectory>;
export const TeamList = z.object({ account: TeamName, teams: z.array(z.object({ teamId: TeamId, name: TeamName })) });
export const TeamChange = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("invite"), account: TeamName }),
  z.strictObject({ type: z.literal("cancelInvite"), id: TeamId }),
  z.strictObject({ type: z.literal("requestHost"), host: TeamHostIdentity }),
  z.strictObject({ type: z.literal("enroll"), host: TeamAddress }),
  z.strictObject({ type: z.literal("removeHost"), enrollmentId: TeamId }),
  z.strictObject({ type: z.literal("grant"), ...TeamAccess.shape }),
  z.strictObject({ type: z.literal("role"), memberId: TeamId, role: TeamMember.shape.role }),
  z.strictObject({ type: z.literal("remove"), memberId: TeamId }),
  z.strictObject({ type: z.literal("device"), name: TeamName, publicKey: TeamKey }),
  z.strictObject({ type: z.literal("revokeDevice"), deviceId: TeamId }),
  z.strictObject({ type: z.literal("dissolve") }),
]);
export type TeamChange = z.infer<typeof TeamChange>;
export const TeamUpdate = z.strictObject({ revision: Revision, commandId: TeamId, change: TeamChange });
export const TeamPolicyV1 = z.object({
  protocol: z.literal(TEAM_PROTOCOL),
  iss: TeamOrigin,
  aud: TeamId,
  iat: Revision,
  exp: Revision,
  teamId: TeamId,
  enrollmentId: TeamId,
  hostKeyId: TeamId,
  dataEpoch: TeamId,
  revision: Revision,
  status: z.enum(["active", "revoked"]),
  members: z.array(
    z.object({
      memberId: TeamId,
      name: TeamName,
      accessId: TeamId,
      level: z.enum(["read", "collaborate"]),
      devices: z.array(TeamDevice.omit({ memberId: true, name: true })),
    }),
  ),
});
export type TeamPolicyV1 = z.infer<typeof TeamPolicyV1>;
export const TeamSync = z.strictObject({
  type: z.enum(["confirm", "policy", "leave"]),
  nonce: TeamId,
  time: Revision,
  applied: Revision,
  wait: z.boolean(),
  connection: TeamConnectionInfo.optional(),
});
export function teamSyncPayload(issuer: string, teamId: string, enrollmentId: string, sync: z.infer<typeof TeamSync>) {
  return new TextEncoder().encode(
    JSON.stringify([
      "ramulus-team-host-v1",
      issuer,
      teamId,
      enrollmentId,
      sync.type,
      sync.nonce,
      sync.time,
      sync.applied,
      sync.wait,
      // Existing single-origin registrations keep the original signed payload.
      ...(sync.connection
        ? [sync.connection.origin, sync.connection.routes?.map((r) => [r.kind, r.origin]) ?? null]
        : []),
    ]),
  );
}
export const TeamShareScope = z.strictObject({
  workspaceIds: z.array(TeamId).max(100),
  ceiling: z.enum(["read", "collaborate"]),
  gitDiff: z.boolean().optional(),
  fileWrite: z.boolean().optional(),
  enabled: z.boolean(),
});
export const TeamSharingInput = z.strictObject({
  revision: Revision,
  registration: TeamRegistration.nullable(),
  confirmRoots: z.record(TeamId, TeamId).optional(),
  ...TeamShareScope.shape,
});
export type TeamSharingInput = z.infer<typeof TeamSharingInput>;
export const TeamSpace = z.object({
  id: TeamId,
  name: z.string(),
  fileRevision: TeamId.optional(),
  createdByMemberId: TeamId.optional(),
});
export const TeamSharingStatus = TeamSharingInput.extend({
  host: TeamHostIdentity,
  routes: z.array(TeamRoute).optional(),
  workspaceOptions: z.array(TeamSpace.extend({ replacement: TeamId.optional() })),
  runner: z.boolean(),
  expiresAt: Revision,
  applied: Revision,
});
export type TeamSharingStatus = z.infer<typeof TeamSharingStatus>;
export const TeamLogin = z.strictObject({
  protocol: z.literal(TEAM_PROTOCOL),
  teamId: TeamId,
  enrollmentId: TeamId,
  deviceId: TeamId,
  nonce: TeamId,
});
export const TeamSession = z.object({
  token: TeamId,
  expiresAt: Revision,
  authorityId: TeamId,
  memberId: TeamId,
  level: TeamLevel,
  sharingRevision: Revision,
});
export type TeamSession = z.infer<typeof TeamSession>;
// A runner publishes only its approved choices. Neither accounts nor native session identifiers travel here.
const ModelId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}]+$/u);
export const TeamModel = z.strictObject({
  id: ModelId,
  efforts: z.array(TeamId).max(16).optional(),
});
export const TeamRuntime = z.strictObject({
  executor: TeamId,
  model: ModelId.nullable(),
  models: z.array(TeamModel).max(128),
});
export type TeamRuntime = z.infer<typeof TeamRuntime>;
export const TeamSelection = z.strictObject({ model: ModelId, effort: TeamId.optional() });
export type TeamSelection = z.infer<typeof TeamSelection>;
export function allowsTeamSelection(runtime: TeamRuntime, selection: TeamSelection) {
  const model = runtime.models.find((entry) => entry.id === selection.model);
  return !!model && (!selection.effort || !!model.efforts?.includes(selection.effort));
}
const TeamChild = z.object({
  id: TeamId,
  parent: TeamId.nullable(),
  title: z.string().max(160),
  status: z.enum(["running", "waiting", "idle", "completed", "failed", "interrupted"]),
});
const Message = z.string().trim().min(1).max(32000);
export const TeamAttachment = AttachmentRef.pick({
  id: true,
  name: true,
  mime: true,
  size: true,
  sha256: true,
  width: true,
  height: true,
  lqip: true,
}).extend({ kind: z.enum(["image", "file"]) });
export type TeamAttachment = z.infer<typeof TeamAttachment>;
export const TeamUpload = z.strictObject({
  workspaceId: TeamId,
  ...TeamAttachment.omit({ id: true, size: true, sha256: true }).shape,
  name: TeamAttachment.shape.name.regex(/^[^\p{Cc}\\/]+$/u),
  thumbSize: z
    .number()
    .int()
    .min(0)
    .max(512 * 1024),
  bodyHash: TeamId,
});
const Send = {
  text: z.string().trim().max(32000),
  selection: TeamSelection.optional(),
  attachmentIds: z.array(TeamId).min(1).max(16).optional(),
};
const hasContent = (input: { text: string; attachmentIds?: string[] | undefined }) =>
  !!(input.text || input.attachmentIds?.length);
const ThreadId = { threadId: TeamId };
const Turn = { ...ThreadId, expectedTurnId: TeamId };
export const TeamCommand = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("agent.create"), workspaceId: TeamId, ...Send }).refine(hasContent),
  z.strictObject({ type: z.literal("agent.send"), ...ThreadId, ...Send }).refine(hasContent),
  z.strictObject({ type: z.literal("agent.followUp.edit"), ...Turn, text: Message }),
  z.strictObject({ type: z.literal("agent.followUp.withdraw"), ...Turn }),
  z.strictObject({ type: z.literal("agent.stop"), ...Turn }),
  z.strictObject({
    type: z.literal("agent.answer"),
    ...Turn,
    requestId: z.string().min(1).max(512),
    answer: RequestAnswer,
  }),
]);
export type TeamCommand = z.infer<typeof TeamCommand>;
export const TeamRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("permission"),
    requestId: z.string(),
    title: z.string(),
    detail: z.string().nullable(),
    options: z.array(PermissionOption),
  }),
  z.object({ kind: z.literal("question"), requestId: z.string(), questions: z.array(QuestionSpec) }),
]);
export type TeamRequest = z.infer<typeof TeamRequest>;
export const TeamTurn = z.object({
  turnId: TeamId,
  authorMemberId: TeamId,
  startedByMemberId: TeamId,
  text: Message,
  reply: z.string(),
  attachments: z.array(TeamAttachment).max(16).optional(),
  attachmentOnly: z.boolean().optional(),
  selection: TeamSelection.optional(),
  children: z.array(TeamChild).max(128).optional(),
  at: Revision,
  status: z.enum(["queued", "running", "stopping", "completed", "failed", "interrupted", "unknown"]),
  requests: z.array(TeamRequest),
});
export type TeamTurn = z.infer<typeof TeamTurn>;
export const TeamThread = z.object({
  ...ThreadId,
  workspaceId: TeamId,
  createdByMemberId: TeamId,
  createdAt: Revision,
  turns: z.array(TeamTurn),
});
export type TeamThread = z.infer<typeof TeamThread>;
export const TeamSnapshot = z.object({
  protocol: z.literal(TEAM_PROTOCOL),
  authorityId: TeamId,
  memberId: TeamId,
  level: TeamLevel,
  sharingRevision: Revision,
  expiresAt: Revision,
  version: TeamId,
  capabilities: z
    .object({
      tree: z.boolean(),
      changes: z.boolean(),
      gitDiff: z.boolean(),
      fileWrite: z.boolean().optional(),
      attachments: z.boolean().optional(),
    })
    .optional(),
  runtime: TeamRuntime.optional(),
  workspaces: z.array(TeamSpace),
  members: z.array(TeamMember.pick({ memberId: true, name: true })),
  threads: z.array(TeamThread),
});
export type TeamSnapshot = z.infer<typeof TeamSnapshot>;
export const TeamFiles = z.object({
  entries: z.array(z.object({ name: z.string(), directory: z.boolean() })),
  text: z.string().nullable(),
  version: z.string().optional(),
  size: Revision.optional(),
});
export const TeamReceipt = z.object({ commandId: TeamId, threadId: TeamId, turnId: TeamId });
export type TeamReceipt = z.infer<typeof TeamReceipt>;
export const TeamFileWrite = z.strictObject({
  type: z.literal("writeFile"),
  commandId: TeamId,
  workspaceId: TeamId,
  path: z.string().min(1).max(2048),
  expectedVersion: z.string().min(1).max(128),
  text: z.string().max(262144),
});
export type TeamFileWrite = z.infer<typeof TeamFileWrite>;
export const TeamFileReceipt = z.object({ version: z.string(), size: Revision });
export const TeamRead = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("snapshot"), after: TeamId.optional() }),
  z.strictObject({ type: z.literal("files"), workspaceId: TeamId, path: z.string().max(2048) }),
  TeamFileWrite,
  z.strictObject({ type: z.literal("fileReceipt"), commandId: TeamId }),
  z.strictObject({
    type: z.literal("attachment"),
    workspaceId: TeamId,
    id: TeamId,
    variant: z.enum(["full", "thumb"]),
  }),
  z.strictObject({ type: z.literal("tree"), workspaceId: TeamId }),
  z.strictObject({ type: z.literal("changes"), workspaceId: TeamId }),
  z.strictObject({
    type: z.literal("diff"),
    workspaceId: TeamId,
    path: z.string().min(1).max(2048),
    area: z.enum(["staged", "unstaged"]),
  }),
  z.strictObject({ type: z.literal("receipt"), commandId: TeamId }),
  z.strictObject({ type: z.literal("command"), commandId: TeamId, command: TeamCommand }),
]);
