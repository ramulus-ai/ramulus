import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { TeamCommand, TeamHostEntry, TeamId, TeamKey, TeamName, TeamOrigin, TeamSharingInput } from "@ramulus/core";
import { z } from "zod";
import { flagBool, flagStr, readPayloadText } from "../framework/args.ts";
import { isAgentMode, openLocalClient } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";

function invalid() {
  return new CliError({
    exitCode: EXIT_USAGE,
    code: "invalid_team_input",
    message: cliText("Check the team, Host, device file and standard input.", "请检查团队、Host、设备文件和标准输入。"),
  });
}
const Saved = z.strictObject({
  deviceId: TeamId.nullable(),
  memberId: TeamId,
  issuer: TeamOrigin,
  teamId: TeamId,
  privateKey: z.string(),
  hosts: z.array(TeamHostEntry),
});
function readDevice(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 2000000 ||
      (process.getuid && ((info.mode & 0o077) !== 0 || process.getuid() !== info.uid))
    )
      throw invalid();
    return Saved.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}

export function registerTeamCommands(registry: CommandRegistry) {
  for (const [action, summary] of [
    ["status", cliText("Inspect local team sharing", "查看本机团队共享")],
    [
      "configure",
      cliText("Set local sharing from TeamSharingInput on stdin", "从标准输入读取 TeamSharingInput 设置本机共享"),
    ],
    [
      "register",
      cliText(
        "Register a team device with an account key from stdin and save a new device file",
        "从标准输入读取账号密钥并登记新团队设备",
      ),
    ],
    [
      "refresh",
      cliText(
        "Refresh a registered device’s Host list with an account key from stdin",
        "从标准输入读取账号密钥并更新已登记设备的 Host 列表",
      ),
    ],
    ["snapshot", cliText("Read a shared Host snapshot", "读取团队 Host 快照")],
    ["files", cliText("List or preview shared files", "列出或预览共享文件")],
    ["command", cliText("Submit a team command from stdin", "从标准输入提交团队命令")],
    ["receipt", cliText("Recover a team command receipt", "查询团队命令收据")],
  ] as const) {
    const operator = action === "status" || action === "configure";
    const register = action === "register";
    const refresh = action === "refresh";
    const stdin = refresh || register || action === "command" || action === "configure";
    registry.register({
      family: "host",
      subcommand: `team ${action}`,
      operatorOnly: true,
      summary,
      mutating: stdin,
      flags: [
        ...(stdin
          ? [
              {
                name: "stdin",
                type: "boolean" as const,
                description: cliText("Read input from stdin", "从标准输入读取"),
              },
            ]
          : []),
        ...(operator
          ? []
          : (register || refresh
              ? ["device-file", "team-id", "issuer", ...(register ? ["name"] : [])]
              : [
                  "device-file",
                  "team-id",
                  "host-id",
                  ...(action === "receipt" || action === "command"
                    ? ["command-id"]
                    : action === "files"
                      ? ["workspace-id", "path"]
                      : []),
                ]
            ).map((name) => ({ name, type: "string" as const, description: name, required: name !== "path" }))),
      ],
      handler: async ({ env, parsed }) => {
        if (isAgentMode(env))
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: cliText("Team access requires a human.", "团队访问需要本人操作。"),
          });
        if (flagStr(parsed, "host") || flagStr(parsed, "hosts") || (stdin && !flagBool(parsed, "stdin")))
          throw invalid();
        if (operator) {
          const target = await openLocalClient(env);
          try {
            const api = target.client.teamSharing;
            if (!api) throw invalid();
            if (action === "status") return { data: await api.status() };
            let input: TeamSharingInput;
            try {
              input = TeamSharingInput.parse(JSON.parse(readPayloadText("-")));
            } catch {
              throw invalid();
            }
            return { data: await api.update(input) };
          } finally {
            target.close();
          }
        }
        const file = flagStr(parsed, "device-file"),
          teamId = flagStr(parsed, "team-id");
        if (!file || !teamId) throw invalid();
        const { createTeamConnection, createTeamServiceClient } = await import("@ramulus/client");
        let device: z.infer<typeof Saved>;
        const issuer = register || refresh ? TeamOrigin.parse(flagStr(parsed, "issuer")) : undefined;
        const service = issuer ? createTeamServiceClient(issuer, readPayloadText("-").trim()) : undefined;
        if (register && service && issuer) {
          const name = TeamName.parse(flagStr(parsed, "name"));
          const before = await service.get(teamId);
          const { privateKey, publicKey } = generateKeyPairSync("ed25519");
          const key = TeamKey.parse(publicKey.export({ format: "jwk" }));
          // Keep the device key recoverable if the service commits and the response is lost.
          device = {
            issuer,
            teamId,
            memberId: before.me.memberId,
            deviceId: null,
            hosts: [],
            privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          };
          writeFileSync(file, JSON.stringify(device), { mode: 0o600, flag: "wx", flush: true });
          await service.update(
            before,
            { type: "device", name, publicKey: key },
            { publicKey: key, privateKey: privateKey.toCryptoKey("Ed25519", false, ["sign"]) as CryptoKey },
          );
        } else {
          try {
            device = readDevice(file);
          } catch {
            throw invalid();
          }
        }
        if (device.teamId !== teamId) throw invalid();
        if (service) {
          if (device.issuer !== issuer) throw invalid();
          const team = await service.get(teamId);
          if (team.me.memberId !== device.memberId) throw invalid();
          const key = TeamKey.parse(createPublicKey(device.privateKey).export({ format: "jwk" }));
          const registered = team.devices.find((d) => d.publicKey.x === key.x && d.memberId === team.me.memberId);
          if (!registered || (device.deviceId && device.deviceId !== registered.deviceId)) throw invalid();
          const hosts = team.hosts.filter(
            (h) => h.confirmed && h.level !== "none" && h.issuer === issuer && h.teamId === teamId,
          );
          const entry = { issuer, teamId, deviceId: registered.deviceId, memberId: team.me.memberId, hosts };
          const temp = `${file}.${randomUUID()}`;
          writeFileSync(temp, JSON.stringify({ ...entry, privateKey: device.privateKey }), {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
          renameSync(temp, file);
          return { data: entry };
        }
        const host = device.hosts.find(
          (h) => h.hostId === flagStr(parsed, "host-id") && h.issuer === device.issuer && h.teamId === teamId,
        );
        if (!host || !device.deviceId) throw invalid();
        const privateKey = createPrivateKey(device.privateKey);
        const client = createTeamConnection(host, device.deviceId, {
          publicKey: TeamKey.parse(createPublicKey(privateKey).export({ format: "jwk" })),
          privateKey: privateKey.toCryptoKey("Ed25519", false, ["sign"]) as CryptoKey,
        });
        try {
          if ((await client.connect()).memberId !== device.memberId) throw invalid();
          if (action === "snapshot") return { data: await client.snapshot() };
          if (action === "files")
            return {
              data: await client.files(TeamId.parse(flagStr(parsed, "workspace-id")), flagStr(parsed, "path") ?? ""),
            };
          const id = TeamId.parse(flagStr(parsed, "command-id"));
          if (action === "receipt") return { data: await client.receipt(id) };
          let command: TeamCommand;
          try {
            command = TeamCommand.parse(JSON.parse(readPayloadText("-")));
          } catch {
            throw invalid();
          }
          return { data: await client.command(command, id) };
        } finally {
          client.close();
        }
      },
    });
  }
}
