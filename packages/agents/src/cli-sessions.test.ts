import { resolve } from "node:path";
import { it } from "vitest";
import { AGENT_MANIFESTS } from "./registry.ts";
import { exerciseCliSession } from "./testing/cli-session.ts";

it.each(AGENT_MANIFESTS)(
  "discovers $id on PATH, probes, sends a Unicode turn and closes",
  async (manifest) => {
    await exerciseCliSession(manifest, resolve(import.meta.dirname, "../fixtures"));
  },
  60_000,
);
