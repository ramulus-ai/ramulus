import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createLocalHostControl } from "./client.ts";
import { localObservationResponse, observe } from "./private-state.ts";

it("authenticates observations without sending the local operator credential to the listener", async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-local-observation-"));
  const token = randomUUID();
  const info = {
    hostId: randomUUID(),
    instanceId: randomUUID(),
    version: "0.0.1",
    activeAgents: 1,
    pendingAgents: 0,
  };
  let credential: string | undefined;
  let stale = false;
  let probes = 0;
  const server = createServer((request, response) => {
    probes += 1;
    credential = request.headers.authorization;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const proof = localObservationResponse(stale ? randomUUID() : url.searchParams.get("nonce"), token, info);
    response.writeHead(proof.status, Object.fromEntries(proof.headers.entries()));
    void proof.text().then((text) => response.end(text));
  });
  try {
    mkdirSync(join(home, "host"));
    writeFileSync(join(home, "host", "token"), token, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
    const config = { home, baseUrl: `http://127.0.0.1:${address.port}`, entry: "", node: "" };
    expect(await observe(config)).toMatchObject({
      kind: "connected",
      instance: { id: info.instanceId, hostId: info.hostId, managed: false },
    });
    const control = createLocalHostControl("", { RAMULUS_HOME: home, RAMULUS_HOST_URL: config.baseUrl });
    const metadata = { baseUrl: config.baseUrl, token: null };
    expect(await control.connection(false)).toEqual(metadata);
    expect(probes).toBe(1);
    expect(await Promise.all([control.connection(), control.connection()])).toEqual([
      { ...metadata, token },
      { ...metadata, token },
    ]);
    expect(probes).toBe(2);
    // Warm cached connection avoids redundant loopback observation probes until invalidated.
    expect(await control.connection()).toEqual({ ...metadata, token });
    expect(probes).toBe(2);
    stale = true;
    expect(await observe(config)).toMatchObject({ kind: "unconfirmed" });
    control.invalidateConnection();
    expect(await control.connection()).toEqual(metadata);
    expect(credential).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});
