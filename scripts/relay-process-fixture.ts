/** Loopback Relay child for regional checks. Credentials stay on the private IPC channel. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createRelayServer } from "../apps/relay/src/service.ts";
import type { RelayProcessConfig } from "./relay-process-controller.ts";

type Start = RelayProcessConfig & { port: number };
assert(process.send && process.connected);
const [message] = (await once(process, "message")) as [Start];
const { region, port, metered } = message;
const relay = createRelayServer({
  ...("route" in message
    ? { routes: new Map([[message.id, message.route]]) }
    : { provisioning: { masterSecret: message.masterSecret } }),
  region,
  metered,
  publicWebAppUrl: `https://${region}.example.invalid/invite`,
});
process.once("disconnect", () => {
  void relay.close();
});
relay.server.listen(port, "127.0.0.1");
await once(relay.server, "listening");
const address = relay.server.address();
assert(address && typeof address === "object");
process.on("message", (value: unknown) => {
  assert(typeof value === "boolean");
  relay.setMetered(value);
});
process.send({ port: address.port });
