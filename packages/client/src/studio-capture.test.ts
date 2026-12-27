import { type StudioCaptureRequest, StudioRequest, studioCaptureLookup } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";

const capabilities = {
  recording: true,
  camera: false,
  microphone: false,
  systemAudio: false,
  region: true,
  captureOperations: true,
};
const capture = { targetId: "window:7", fps: 30 as const, camera: false, microphone: false, systemAudio: false };
const start = { action: "start" as const, title: "Demo", operationId: crypto.randomUUID(), capture };
const resume = { action: "resume" as const, id: "p", version: 3, operationId: crypto.randomUUID(), capture };
function project(input: StudioCaptureRequest) {
  return {
    id: studioCaptureLookup(input)!.id,
    workspaceId: "w",
    title: "Demo",
    status: "recording",
    sessionId: "cs-1",
    version: input.action === "start" ? 0 : input.version,
    updatedAt: 1,
    takes: [],
    markers: [],
    warnings: [],
    speech: [],
    timeline: { fps: 30, aspect: "source", clips: [] },
    lastOperation: { id: input.operationId, request: "digest" },
  };
}
it.each([start, resume])("recovers a lost $action with one bound read and no second capture", async (input) => {
  const response = { projects: [project(input)], capabilities };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new Error("lost"))
    .mockResolvedValueOnce(Response.json(response));
  const client = createHostClient({ baseUrl: "http://host", fetch });
  expect((await client.studio("w", input)).projects[0]).toMatchObject(project(input));
  expect(fetch.mock.calls.map(([, init]) => StudioRequest.parse(JSON.parse(String(init?.body))))).toEqual([
    input,
    studioCaptureLookup(input),
  ]);
});
it.each([
  { id: "other" },
  { workspaceId: "other" },
  { sessionId: undefined },
  { version: 4 },
  { lastOperation: undefined },
  { lastOperation: { id: start.operationId, request: "digest" } },
])("never substitutes a similar recording for the requested resume (%j)", async (change) => {
  const response = { projects: [{ ...project(resume), ...change }], capabilities };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(response));
  const client = createHostClient({ baseUrl: "http://host", fetch });
  await expect(client.studio("w", resume)).rejects.toMatchObject({ code: "outcome_unknown" });
  await expect(client.studio("w", studioCaptureLookup(resume)!)).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(["resume", "get", "get"]);
});
it("keeps the legacy request intact and never guesses a match from a list", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new Error("lost"));
  const client = createHostClient({ baseUrl: "http://host", fetch });
  await expect(client.studio("w", { action: "start", capture })).rejects.toThrow("lost");
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ action: "start", capture });
});
