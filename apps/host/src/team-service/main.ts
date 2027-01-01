// Standalone authority. Never start it in a Host or Agent process.
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createCloudClient } from "@ramulus/client";
import { TeamOrigin } from "@ramulus/core";
import Database from "better-sqlite3";
import { cloudTeamAuthentication } from "./cloud.ts";
import { teamService } from "./service.ts";

const env = process.env;
const dir = resolve(env.RAMULUS_TEAM_HOME || join(homedir(), ".ramulus-teams"));
const port = Number(env.RAMULUS_TEAM_PORT ?? 4390);
const origin = TeamOrigin.parse(env.RAMULUS_TEAM_ORIGIN ?? `http://127.0.0.1:${port}`);
process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keyPath = join(dir, "issuer.pem");
if (!existsSync(keyPath)) {
  if (existsSync(join(dir, "teams.db"))) throw new Error("Missing issuer key");
  writeFileSync(keyPath, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }), {
    flag: "wx",
    mode: 0o600,
  });
}
const db = new Database(join(dir, "teams.db"));
// Account subjects belong to one authentication source for the life of this database.
const source = env.RAMULUS_TEAM_CLOUD_ORIGIN ? TeamOrigin.parse(env.RAMULUS_TEAM_CLOUD_ORIGIN) : "local";
db.exec("CREATE TABLE IF NOT EXISTS account_source (slot INTEGER PRIMARY KEY CHECK(slot=1), source TEXT NOT NULL)");
db.prepare("INSERT OR IGNORE INTO account_source VALUES(1,?)").run(source);
if (!db.prepare("SELECT 1 FROM account_source WHERE slot=1 AND source=?").get(source))
  throw new Error("Account source mismatch");
const cloud = env.RAMULUS_TEAM_CLOUD_ORIGIN
  ? createCloudClient({
      controlPlaneUrl: TeamOrigin.parse(env.RAMULUS_TEAM_CLOUD_ORIGIN),
      fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    })
  : null;
const service = teamService(
  db,
  origin,
  createPrivateKey(readFileSync(keyPath)),
  cloud ? cloudTeamAuthentication(cloud) : undefined,
);
const [cmd, account, name, file] = process.argv.slice(2);
if (cmd === "account") {
  if (!account || !name || !file || cloud) throw new Error("teams account <id> <name> <new-key-file>");
  db.transaction(() =>
    writeFileSync(resolve(file), `${service.provision(account, name)}\n`, { mode: 0o600, flag: "wx" }),
  ).immediate();
  db.close();
} else if (cmd === "rotate") {
  if (!account || !name || file || cloud) throw new Error("teams rotate <id> <new-key-file>");
  db.transaction(() =>
    writeFileSync(resolve(name), `${service.rotate(account)}\n`, { mode: 0o600, flag: "wx" }),
  ).immediate();
  db.close();
} else {
  if (cmd) throw new Error("Unknown command");
  const server = serve({ fetch: service.app.fetch, port, hostname: "127.0.0.1" });
  const stop = () => {
    service.close();
    server.close(() => db.close());
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
