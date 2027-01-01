import {
  type ChangeArea,
  type FileContent,
  TEAM_ENDPOINT,
  TEAM_PROTOCOL,
  TeamAttachment,
  type TeamChange,
  TeamCommand,
  TeamDirectory,
  TeamFileReceipt,
  TeamFiles,
  TeamFileWrite,
  TeamHostEntry,
  TeamId,
  TeamKey,
  TeamList,
  TeamName,
  TeamOrigin,
  type TeamRead,
  TeamReceipt,
  TeamSession,
  TeamSnapshot,
  TeamUpdate,
  TeamUpload,
  WorkspaceChanges,
  WorkspaceDiff,
  WorkspaceTree,
} from "@ramulus/core";
import { base64url, exportJWK, SignJWT } from "jose";
import { z } from "zod";
import { HostRequestError } from "./errors.ts";
import { type AttachmentUploadPayload, FileConflictError } from "./host-client.ts";
import { routeUnavailable, selectAutomaticHostRoute, verifyHostIdentityProof } from "./remote-host.ts";
import { projectWorkspaceTree } from "./workspace-files.ts";

const payloadHash = async (text: string) =>
  base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
export type TeamDeviceKey = { publicKey: TeamKey; privateKey: CryptoKey };
export async function generateTeamDevice(): Promise<TeamDeviceKey> {
  const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: TeamKey.parse(await exportJWK(pair.publicKey)) };
}
async function prove(key: TeamDeviceKey, htu: string, body: string, token?: string, nonce?: string) {
  return new SignJWT({
    htm: "POST",
    htu,
    bodyHash: await payloadHash(body),
    ...(token ? { ath: await payloadHash(token) } : {}),
    ...(nonce ? { nonce } : {}),
  })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk: key.publicKey })
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .sign(key.privateKey);
}
async function read<T>(response: Response, schema: z.ZodType<T> | ((response: Response) => Promise<T>)) {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const code = typeof data?.code === "string" && /^team_[a-z_]+$/.test(data.code) ? data.code : "team_denied";
    throw new HostRequestError(response.status, code, code);
  }
  return typeof schema === "function" ? schema(response) : schema.parse(await response.json());
}
const Result = z.object({ teamId: TeamId });
const init = { credentials: "omit", redirect: "error", cache: "no-store" } as const;
/** A managed session resolves its current access token once per request, including device proofs. */
export function createTeamServiceClient(
  origin: string,
  credential: string | (() => Promise<string>),
  send: typeof fetch = globalThis.fetch,
) {
  const issuer = TeamOrigin.parse(origin);
  async function request<T>(path: string, schema: z.ZodType<T>, input?: unknown, device?: TeamDeviceKey) {
    const url = issuer + path;
    const body = JSON.stringify(input);
    const accountKey = typeof credential === "string" ? credential : await credential();
    const headers = new Headers({ authorization: `Bearer ${accountKey}` });
    if (body) headers.set("content-type", "application/json");
    if (device) headers.set("dpop", await prove(device, url, body, accountKey));
    return read(
      await send(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(12000),
        ...(body ? { method: "POST", body } : {}),
      }),
      schema,
    );
  }
  return {
    list: () => request("/v1/teams", TeamList),
    get: (teamId: string) => request(`/v1/teams/${TeamId.parse(teamId)}`, TeamDirectory),
    create: (name: string, commandId: string = crypto.randomUUID()) =>
      request("/v1/teams", Result, { name: TeamName.parse(name), commandId }),
    accept: (code: string, commandId: string = crypto.randomUUID()) => {
      const [teamId, id] = z.tuple([TeamId, TeamId]).parse(code.trim().split("."));
      return request(`/v1/teams/${teamId}/accept`, Result, { id, commandId });
    },
    update: (
      team: Pick<TeamDirectory, "teamId" | "revision">,
      change: TeamChange,
      key?: TeamDeviceKey,
      commandId: string = crypto.randomUUID(),
    ) =>
      request(
        `/v1/teams/${TeamId.parse(team.teamId)}`,
        Result,
        TeamUpdate.parse({ commandId, revision: team.revision, change }),
        key,
      ),
  };
}
export function createTeamConnection(
  entry: TeamHostEntry,
  deviceId: string,
  key: TeamDeviceKey,
  fetchHost: typeof fetch = globalThis.fetch,
) {
  const host = TeamHostEntry.parse(entry);
  const scope = {
    protocol: TEAM_PROTOCOL,
    teamId: host.teamId,
    enrollmentId: host.enrollmentId,
    deviceId: TeamId.parse(deviceId),
  };
  const routes = [...(host.routes ?? [])];
  if (!routes.some((r) => r.origin === host.origin)) routes.push({ kind: "lan", origin: host.origin });
  type Link = { origin: string; session: TeamSession };
  let link: Link | undefined;
  let authenticating: Promise<Link> | undefined;
  const life = new AbortController();
  // Proofs target the canonical registered Host resource on every reviewed route.
  const url = (path: string, origin = host.origin) => origin + TEAM_ENDPOINT + path;
  const send = (
    origin: string,
    path: string,
    body: string | Blob,
    headers: Record<string, string>,
    timeout: number,
    signal?: AbortSignal,
  ) =>
    fetchHost(url(path, origin), {
      ...init,
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
      signal: AbortSignal.any([life.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    });
  async function login(): Promise<Link> {
    // Only the winning, identity-verified path receives a device proof or a session.
    const { route, result } = await selectAutomaticHostRoute(
      routes,
      async (candidate, signal) => {
        const nonce = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
        const response = await send(
          candidate.origin,
          "/challenge",
          JSON.stringify({ ...scope, nonce }),
          {},
          5000,
          signal,
        );
        const data = await read(response, z.object({ proof: z.unknown(), nonce: TeamId }));
        await verifyHostIdentityProof(data.proof, nonce, host);
        return data;
      },
      life.signal,
    );
    const body = JSON.stringify({ ...scope, nonce: result.nonce });
    const proof = await prove(key, url("/session"), body, undefined, result.nonce);
    const session = await read(await send(route.origin, "/session", body, { dpop: proof }, 10000), TeamSession);
    return { origin: route.origin, session };
  }
  async function connect() {
    if (!link || link.session.expiresAt <= Date.now() + 25000) {
      authenticating ??= login().finally(() => {
        authenticating = undefined;
      });
      link = await authenticating;
    }
    return link;
  }
  async function request<T>(
    input: z.input<typeof TeamRead>,
    schema: z.ZodType<T> | ((response: Response) => Promise<T>),
    signal?: AbortSignal,
    retry = true,
  ): Promise<T> {
    signal?.throwIfAborted();
    const current = await connect();
    const body = JSON.stringify(input);
    const proof = await prove(key, url("/request"), body, current.session.token);
    try {
      const response = await send(
        current.origin,
        "/request",
        body,
        { authorization: `DPoP ${current.session.token}`, dpop: proof },
        30000,
        signal,
      );
      if ([401, 403, 404].includes(response.status) && link === current) link = undefined;
      return await read(response, schema);
    } catch (error) {
      if (!life.signal.aborted && !signal?.aborted && routeUnavailable(error)) {
        if (link === current) link = undefined;
        // Never replay a write. Recover its original receipt, even after switching paths.
        if (retry && routes.length > 1 && input.type !== "command" && input.type !== "writeFile")
          return request(input, schema, signal, false);
      }
      throw error;
    }
  }
  async function withReceipt<T>(commandId: string, execute: () => Promise<T>, recover: () => Promise<T>) {
    try {
      return await execute();
    } catch (error) {
      if (error instanceof HostRequestError || error instanceof z.ZodError || life.signal.aborted) throw error;
      return recover().catch(() => {
        throw new HostRequestError(503, "team_unknown", "team_unknown", undefined, { commandId });
      });
    }
  }
  const files = (workspaceId: string, path: string, signal?: AbortSignal) =>
    request({ type: "files", workspaceId, path }, TeamFiles, signal);
  const fileReceipt = (commandId: string) => request({ type: "fileReceipt", commandId }, TeamFileReceipt);
  return {
    get activeOrigin() {
      return link?.origin;
    },
    connect: async () => (await connect()).session,
    snapshot: (after?: string, signal?: AbortSignal) => request({ type: "snapshot", after }, TeamSnapshot, signal),
    files,
    fileReceipt,
    async writeFile(
      workspaceId: string,
      path: string,
      text: string,
      options: { expectedVersion: string; commandId?: string },
    ): Promise<FileContent> {
      const { commandId = crypto.randomUUID(), expectedVersion } = options;
      if (new TextEncoder().encode(text).byteLength > 262144)
        throw new HostRequestError(413, "team_file_limit", "team_file_limit");
      const input = TeamFileWrite.parse({ type: "writeFile", commandId, workspaceId, path, text, expectedVersion });
      try {
        const saved = await withReceipt(
          commandId,
          () => request(input, TeamFileReceipt),
          () => fileReceipt(commandId),
        );
        return { path, text, truncated: false, ...saved };
      } catch (error) {
        if (!(error instanceof HostRequestError && error.code === "team_file_conflict")) throw error;
        const latest = await files(workspaceId, path);
        const { version, size } = latest;
        if (!version || size === undefined || latest.text === null) throw error;
        throw new FileConflictError("team_file_conflict", { path, text: latest.text, version, size, truncated: false });
      }
    },
    async uploadAttachment(workspaceId: string, payload: AttachmentUploadPayload, signal?: AbortSignal) {
      const { name, mime, kind, width, height, lqip, data, thumb } = payload;
      const part = (v: Blob | Uint8Array) => (v instanceof Uint8Array ? new Uint8Array(v) : v);
      const content = new Blob(thumb ? [part(data), part(thumb)] : [part(data)]);
      signal?.throwIfAborted();
      // Bind the binary body and the complete metadata to the existing device proof.
      const bodyHash = base64url.encode(
        new Uint8Array(await crypto.subtle.digest("SHA-256", await content.arrayBuffer())),
      );
      const meta = TeamUpload.parse({
        workspaceId,
        kind,
        name,
        mime,
        width,
        height,
        lqip,
        bodyHash,
        thumbSize: thumb instanceof Uint8Array ? thumb.byteLength : (thumb?.size ?? 0),
      });
      const header = base64url.encode(JSON.stringify(meta));
      signal?.throwIfAborted();
      const current = await connect();
      const proof = await prove(key, url("/upload"), header, current.session.token);
      const response = await send(
        current.origin,
        "/upload",
        content,
        {
          "content-type": "application/octet-stream",
          authorization: `DPoP ${current.session.token}`,
          dpop: proof,
          "x-ramulus-team-upload": header,
        },
        120000,
        signal,
      );
      return read(response, TeamAttachment);
    },
    readAttachment: (workspaceId: string, id: string, options?: { variant?: "thumb" | "full"; signal?: AbortSignal }) =>
      request(
        { type: "attachment", workspaceId, id, variant: options?.variant ?? "full" },
        (response) => response.blob(),
        options?.signal,
      ),
    workspaceFiles: (workspaceId: string, signal?: AbortSignal) =>
      request({ type: "tree", workspaceId }, WorkspaceTree, signal).then(projectWorkspaceTree),
    workspaceChanges: (workspaceId: string, signal?: AbortSignal) =>
      request({ type: "changes", workspaceId }, WorkspaceChanges, signal),
    workspaceDiff: (workspaceId: string, path: string, area: ChangeArea, signal?: AbortSignal) =>
      request({ type: "diff", workspaceId, path, area }, WorkspaceDiff, signal),
    receipt: (commandId: string) => request({ type: "receipt", commandId }, TeamReceipt),
    command: (command: TeamCommand, commandId: string = crypto.randomUUID()) =>
      withReceipt(
        commandId,
        () => request({ type: "command", commandId, command: TeamCommand.parse(command) }, TeamReceipt),
        () => request({ type: "receipt", commandId }, TeamReceipt),
      ),
    close() {
      life.abort();
      link = undefined;
    },
  };
}
export type TeamConnection = ReturnType<typeof createTeamConnection>;
