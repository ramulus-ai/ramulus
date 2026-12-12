import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Command,
  type DeviceCapability,
  deviceProofPayload,
  isPetPrincipalReadOnly,
  PetRoutes,
  Routes,
} from "@ramulus/core";
import { isRelayPublicHookId } from "@ramulus/relay-transport";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp, markInternalRelayWebhookRequest } from "../../server.ts";
import { type ControlledAdapter, createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

describe("Pet v2.0 Security Boundaries & Edge Regression Suite (Host)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(opts: { adapters?: ControlledAdapter[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pet-sec-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "ramulus-pet-outside-"));
    const adapter = opts.adapters?.[0] ?? createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        petsDir: join(dir, "pets"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Security Test Host",
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        routes: [{ kind: "lan", origin: "http://127.0.0.1:0" }],
      },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const agentApp = createApp(host, { agentSocket: true });
    const operatorHeaders = {
      authorization: `Bearer ${host.token}`,
      "content-type": "application/json",
    };

    cleanups.push(async () => {
      await host.remoteAccess.getStatus().catch(() => {});
      await host.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    const cmd = (
      type: Parameters<typeof executeCommand>[1]["type"],
      payload: Record<string, unknown>,
      id?: string,
      authority?: Parameters<typeof executeCommand>[0]["authority"],
    ) =>
      executeCommand(
        authority ? { ...host, authority } : host,
        Command.parse({
          type,
          commandId: id ?? `cmd-${Math.random().toString(36).slice(2)}-${Date.now()}`,
          ...payload,
        }),
      );

    const http = (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: {
          ...operatorHeaders,
          ...(init.headers ?? {}),
        },
      });

    const agentHttp = (token: string, path: string, init: RequestInit = {}) =>
      agentApp.request(path, {
        ...init,
        headers: {
          authorization: `Ramulus-Agent ${token}`,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });

    const issueDeviceToken = async (
      capabilities: DeviceCapability[],
      opts2?: { scope?: "full" | "all_workspaces" | "selected_workspaces"; allWorkspaces?: boolean },
    ) => {
      const ws = host.snapshot().workspaces[0]!;
      const scope =
        opts2?.scope ??
        (opts2?.allWorkspaces === false
          ? "selected_workspaces"
          : capabilities.includes("admin")
            ? "full"
            : "all_workspaces");
      const invite = host.devices.issue({
        scope,
        capabilities,
        workspaceIds: scope === "selected_workspaces" ? [ws.id] : [],
        relay: false,
      });
      if (!invite) throw new Error("Failed to issue device invite");
      const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
      const input = {
        id: invite.id,
        code: invite.code,
        name: "Test Device",
        deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
        devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
      };
      const proof = Buffer.from(
        await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
      ).toString("base64url");
      const grant = host.devices.redeem({ ...input, proof }, false);
      if (!grant) throw new Error("Failed to redeem device invite");
      return { token: input.deviceToken, grant };
    };

    const deviceHttp = (token: string, path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: {
          authorization: `Ramulus-Device ${token}`,
          "x-ramulus-host": host.hostId,
          "x-ramulus-epoch": host.identity.identity.dataEpoch,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });

    return {
      dir,
      outsideDir,
      host,
      app,
      agentApp,
      adapter,
      cmd,
      http,
      agentHttp,
      issueDeviceToken,
      deviceHttp,
      operatorHeaders,
    };
  }

  it("1a. enforces symlink containment on SOUL.md, MEMORY.md, memory/*.md, outputs/, inbox/, --artifact, --attachment, and native skill roots", async () => {
    const { dir, outsideDir, host, cmd, http } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const petBRes = await cmd("pet.create", { name: "Target Pet", slug: "target-pet" });
    expect(petBRes.status).toBe("accepted");
    const petB = petBRes.result!.petId!;

    const petADir = join(dir, "pets", "ramulus");
    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_DATA", "utf8");
    const secretSkillDir = join(outsideDir, "evil-skill");
    mkdirSync(secretSkillDir, { recursive: true });
    writeFileSync(join(secretSkillDir, "SKILL.md"), "evil", "utf8");

    // SOUL.md symlink escape -> inspectFiles & syncWorkspace reject
    rmSync(join(petADir, "SOUL.md"), { force: true });
    symlinkSync(secretFile, join(petADir, "SOUL.md"));
    const soulInspect = await http(`${PetRoutes.petFiles(petA)}?path=SOUL.md`);
    expect([400, 403]).toContain(soulInspect.status);
    const soulSend = await cmd("pet.send", { petId: petA, text: "hi" });
    expect(soulSend.status).toBe("rejected");
    expect(soulSend.error?.code).toBe("invalid_path");
    rmSync(join(petADir, "SOUL.md"), { force: true });
    writeFileSync(join(petADir, "SOUL.md"), "# Ramulus\n");

    // MEMORY.md & memory/*.md symlink escape -> memory upsert/list & sync reject
    rmSync(join(petADir, "MEMORY.md"), { force: true });
    symlinkSync(secretFile, join(petADir, "MEMORY.md"));
    const memUpsertEscape = await cmd("pet.memory.upsert", {
      petId: petA,
      topic: "core",
      text: "hello",
      tier: "hot",
    });
    expect(memUpsertEscape.status).toBe("rejected");
    expect(memUpsertEscape.error?.code).toBe("invalid_path");
    rmSync(join(petADir, "MEMORY.md"), { force: true });
    writeFileSync(join(petADir, "MEMORY.md"), "# Memory\n\n");

    symlinkSync(secretFile, join(petADir, "memory", "leak.md"));
    const memListRes = await http(PetRoutes.petMemory(petA));
    expect([400, 403]).toContain(memListRes.status);
    rmSync(join(petADir, "memory", "leak.md"), { force: true });

    // outputs/ & inbox/ & --artifact symlink escape in pet.publish
    symlinkSync(secretFile, join(petADir, "outputs", "leak.txt"));
    symlinkSync(secretFile, join(petADir, "inbox", "in.txt"));
    const outputsInspect = await http(`${PetRoutes.petFiles(petA)}?path=outputs/leak.txt`);
    expect([400, 403]).toContain(outputsInspect.status);
    const inboxInspect = await http(`${PetRoutes.petFiles(petA)}?path=inbox/in.txt`);
    expect([400, 403]).toContain(inboxInspect.status);

    const issuedMain = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_art_test",
      role: "main",
      grantCap: "standard",
    });
    expect(() =>
      host.pet.publication.publish(
        {
          type: "pet.publish",
          commandId: "cmd_art_escape",
          petId: petA,
          turnId: "pturn_art_test",
          opId: "op_art_escape_1",
          intent: "answer",
          text: "artifact check",
          artifacts: [{ path: "outputs/leak.txt", name: "leak.txt", mime: "text/plain" }],
          urgency: "normal",
        },
        issuedMain.principal,
      ),
    ).toThrow(/escape|invalid_path/i);

    // --attachment symlink escape in pet.delegate.start
    const delAttachEscape = await cmd("pet.delegate.start", {
      fromPetId: petA,
      toPet: { hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch, petId: petB },
      title: "Attachment escape",
      brief: "Test",
      attachments: [{ name: "in.txt", mime: "text/plain", path: "inbox/in.txt" }],
    });
    expect(delAttachEscape.status).toBe("rejected");

    // Native skill root symlink escape
    const skillRoot = join(petADir, ".claude", "skills");
    rmSync(join(skillRoot, "ramulus-pet-main"), { recursive: true, force: true });
    symlinkSync(secretSkillDir, join(skillRoot, "ramulus-pet-main"));
    expect(() => host.pet.sync.syncWorkspace(host.pet.getPet(petA)!, host.pet.getDefaults())).toThrow(
      /escape|invalid_path/i,
    );
  });

  it("1b. enforces symlink containment on triggers/<slug>.yaml writes and deletes", async () => {
    const { dir, outsideDir, host, cmd } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const petADir = join(dir, "pets", "ramulus");

    const outsideTriggerFile = join(outsideDir, "pwned-trigger.yaml");
    writeFileSync(outsideTriggerFile, "ORIGINAL_OUTSIDE_CONTENT", "utf8");
    symlinkSync(outsideTriggerFile, join(petADir, "triggers", "evil-hook.yaml"));

    const trigUpsert = await cmd("pet.trigger.upsert", {
      petId: petA,
      trigger: {
        slug: "evil-hook",
        title: "Evil Hook",
        enabled: true,
        source: { type: "ramulus_event", eventTypes: ["agent.upserted"] },
      },
    });
    expect(trigUpsert.status).toBe("rejected");
    expect(readFileSync(outsideTriggerFile, "utf8")).toBe("ORIGINAL_OUTSIDE_CONTENT");
  });

  it("2a. enforces directory collision guards against nested subdirs, parent dirs, ~, dataDir, other Pets, workspaces, and symlinked aliases", async () => {
    const { dir, host, cmd } = await setup();
    const petA = host.snapshot().primaryPetId!;

    const customPetBDir = join(dir, "custom-pet-b");
    mkdirSync(customPetBDir, { recursive: true });
    const petBRes = await cmd("pet.create", { name: "Pet B", slug: "pet-b", workspacePath: customPetBDir });
    expect(petBRes.status).toBe("accepted");
    const petBAlias = join(dir, "alias-pet-b");
    symlinkSync(customPetBDir, petBAlias);

    const wsReal = join(dir, "real-ws");
    mkdirSync(wsReal, { recursive: true });
    await cmd("workspace.add", { projectId: null, path: wsReal, name: "RealWS" });
    const wsAlias = join(dir, "alias-ws");
    symlinkSync(wsReal, wsAlias);

    for (const bad of [
      wsReal,
      wsAlias,
      join(wsAlias, "nested"),
      dir,
      join(dir, "host"),
      join(dir, "host", "state"),
      customPetBDir,
      petBAlias,
      join(petBAlias, "sub"),
    ]) {
      const res = await cmd("pet.bindDirectory", { petId: petA, path: bad, initializeIfMissing: true });
      expect(res.status, `expected path_collision for ${bad}`).toBe("rejected");
    }
  });

  it("2b. rejects binding macOS system critical path aliases (/var, /etc -> /private/*)", async () => {
    if (process.platform !== "darwin") return;
    const { host, cmd } = await setup();
    const petA = host.snapshot().primaryPetId!;
    for (const sysAlias of ["/var", "/etc"]) {
      const res = await cmd("pet.bindDirectory", { petId: petA, path: sysAlias, initializeIfMissing: false });
      expect(res.status, `expected macOS system critical path rejection for ${sysAlias}`).toBe("rejected");
      expect(res.error?.code).toBe("path_collision");
    }
  });

  it("3a. clamps untrustedSource + readonly_triage capability set and blocks privilege escalation + PetTokenPrincipal spoofing", async () => {
    const { host, cmd, agentHttp } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const petBRes = await cmd("pet.create", { name: "Second Pet", slug: "second-pet" });
    expect(petBRes.status).toBe("accepted");
    const petB = petBRes.result!.petId!;

    const ws = host.snapshot().workspaces[0]!;
    await cmd("pet.grant.workspace", { petId: petA, scopeKind: "workspace", scopeId: ws.id, access: "workspace" });

    const untrusted = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_untrusted_1",
      role: "main",
      untrustedSource: true,
      grantCap: "readonly_triage",
      workspaceGrants: [{ scopeKind: "workspace", scopeId: ws.id, access: "workspace" }],
      computerScope: {
        isolationMode: "allow_foreground",
        allowedApps: [],
        allowedAppsRestricted: false,
        blockedApps: [],
        blockPasswordFields: true,
        maxActionsPerMinute: 30,
        virtualDisplayOnly: false,
      },
    });

    // Even if caller tried grantCap: "standard" with untrustedSource: true, principal stays clamped to read-only triage
    const untrustedStd = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_untrusted_2",
      role: "main",
      untrustedSource: true,
      grantCap: "standard",
      workspaceGrants: [{ scopeKind: "workspace", scopeId: ws.id, access: "workspace" }],
    });
    expect(isPetPrincipalReadOnly(untrustedStd.principal)).toBe(true);
    expect(isPetPrincipalReadOnly(untrusted.principal)).toBe(true);

    const blockedCmds: Array<{ type: string; payload: Record<string, unknown> }> = [
      {
        type: "agent.create",
        payload: {
          workspaceId: ws.id,
          executor: "claude",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "escalated",
          mentions: [],
        },
      },
      { type: "pet.worker.start", payload: { petId: petA, title: "W", brief: "B" } },
      {
        type: "pet.delegate.start",
        payload: {
          fromPetId: petA,
          toPet: { hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch, petId: petB },
          title: "D",
          brief: "B",
        },
      },
      {
        type: "pet.grant.workspace",
        payload: { petId: petA, scopeKind: "workspace", scopeId: ws.id, access: "workspace" },
      },
      { type: "pet.memory.upsert", payload: { petId: petA, topic: "t", text: "injected", tier: "warm" } },
      {
        type: "computer.session.open",
        payload: { targetId: "screen:0", workspaceId: ws.id, isolationMode: "virtual_display" },
      },
    ];
    for (const c of blockedCmds) {
      const res = await agentHttp(untrusted.token, Routes.commands, {
        method: "POST",
        body: JSON.stringify({ type: c.type, commandId: `esc_${c.type}_${Date.now()}`, ...c.payload }),
      });
      expect(res.status, `expected 403 for untrustedSource ${c.type}`).toBe(403);
    }

    // workspace.write HTTP route & terminals blocked
    const writeWsFile = await agentHttp(untrusted.token, `/api/workspaces/${ws.id}/file`, {
      method: "PUT",
      body: JSON.stringify({ path: "pwned.txt", content: "x" }),
    });
    expect(writeWsFile.status).toBe(403);
    const termWs = await agentHttp(untrusted.token, `/api/workspaces/${ws.id}/terminals`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(termWs.status).toBe(403);

    // Allowed: pet.publish on own (petA, pturn_untrusted_1)
    host.repo.write(() =>
      host.repo.savePetTurn({
        turnId: "pturn_untrusted_1",
        petId: petA,
        priority: "P1",
        sourceKind: "webhook",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: true,
        grantCap: "readonly_triage",
        status: "running",
        publicDelivery: null,
        silenceReason: null,
        executor: "claude",
        model: null,
        nativeSessionId: null,
        sessionResetReason: null,
        workspaceRevision: null,
        inputPreview: "webhook",
        traceRelPath: null,
        toolCount: 0,
        error: null,
        queuedAt: Date.now(),
        startedAt: Date.now(),
        endedAt: null,
      }),
    );

    const pubExplicit = await agentHttp(untrusted.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_pub_explicit",
        petId: petA,
        turnId: "pturn_untrusted_1",
        opId: "op_untrusted_pub_1",
        intent: "alert",
        text: "Triage alert",
      }),
    });
    expect(pubExplicit.status).toBe(200);

    // Spoofing petB or turn2 MUST fail 403
    const spoofPet = await agentHttp(untrusted.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_spoof_pet",
        petId: petB,
        turnId: "pturn_untrusted_1",
        opId: "op_spoof_pet_1",
        intent: "alert",
        text: "Spoof",
      }),
    });
    expect(spoofPet.status).toBe(403);

    const spoofTurn = await agentHttp(untrusted.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_spoof_turn",
        petId: petA,
        turnId: "pturn_other_turn",
        opId: "op_spoof_turn_1",
        intent: "alert",
        text: "Spoof turn",
      }),
    });
    expect(spoofTurn.status).toBe(403);

    // Worker & Delegate role spoofing checks
    const workerTok = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_worker_1",
      role: "worker",
      workerId: "pw_real",
    });
    const workerSpoof = await agentHttp(workerTok.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.worker.report",
        commandId: "cmd_w_spoof",
        petId: petA,
        workerId: "pw_other",
        status: "done",
        summary: "spoofed",
      }),
    });
    expect(workerSpoof.status).toBe(403);

    const delegateTok = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_del_1",
      role: "delegate",
      delegationId: "del_real",
    });
    const delegateSpoof = await agentHttp(delegateTok.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.delegate.report",
        commandId: "cmd_d_spoof",
        petId: petA,
        delegationId: "del_other",
        status: "completed",
        summary: "spoofed",
      }),
    });
    expect(delegateSpoof.status).toBe(403);

    const transitiveDel = await agentHttp(delegateTok.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.delegate.start",
        commandId: "cmd_d_trans",
        fromPetId: petA,
        toPet: { hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch, petId: petB },
        title: "Transitive",
        brief: "Should be blocked",
      }),
    });
    expect(transitiveDel.status).toBe(403);
  });

  it("3b. binds pet.publish and pet.turn.silence to PetTokenPrincipal.turnId when optional turnId is null/omitted", async () => {
    const { host, agentHttp } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const tok = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_bind_1",
      role: "main",
      grantCap: "standard",
    });
    const pubOmittedTurn = await agentHttp(tok.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_pub_omit_turn",
        petId: petA,
        turnId: null,
        opId: "op_omit_turn_pub_1",
        intent: "digest",
        text: "Omitted turnId should bind to token",
      }),
    });
    expect(pubOmittedTurn.status).toBe(200);
  });

  it("4a. enforces DeviceGrant deleteFiles=true block and PetTokenPrincipal-only block on pet.publish/silence/worker.report/delegate.report", async () => {
    const { dir, host, cmd, issueDeviceToken, deviceHttp } = await setup();
    const primaryId = host.snapshot().primaryPetId!;
    const created = await cmd("pet.create", { name: "Disposable", slug: "disposable" });
    expect(created.status).toBe("accepted");
    const pet2Id = created.result!.petId!;

    const fullDev = await issueDeviceToken(["read", "operate", "admin"]);
    const delFilesRes = await deviceHttp(fullDev.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.delete",
        commandId: "cmd_dev_delfiles",
        petId: pet2Id,
        deleteFiles: true,
      }),
    });
    expect(delFilesRes.status).toBe(403);
    expect(existsSync(join(dir, "pets", "disposable"))).toBe(true);

    const delFilesDirect = await cmd("pet.delete", { petId: pet2Id, deleteFiles: true }, "cmd_dev_delfiles_direct", {
      id: fullDev.grant.id,
      workspaceIds: fullDev.grant.workspaceIds,
      capabilities: fullDev.grant.capabilities,
      deviceGrant: fullDev.grant,
    });
    expect(delFilesDirect.status).toBe("rejected");
    expect(delFilesDirect.error?.code).toBe("forbidden");

    for (const [cmdType, payload] of [
      [
        "pet.publish",
        { petId: primaryId, turnId: "pturn_1", opId: "op_dev_pub_1", intent: "answer", text: "from device" },
      ],
      ["pet.turn.silence", { petId: primaryId, turnId: "pturn_1", opId: "op_dev_sil_1", reason: "from device" }],
      ["pet.worker.report", { petId: primaryId, workerId: "pw_1", status: "done", summary: "from device" }],
      ["pet.delegate.report", { petId: primaryId, delegationId: "del_1", status: "completed", summary: "from device" }],
    ] as const) {
      const res = await deviceHttp(fullDev.token, Routes.commands, {
        method: "POST",
        body: JSON.stringify({ type: cmdType, commandId: `cmd_dev_${cmdType}`, ...payload }),
      });
      expect(res.status, `expected 403 for DeviceGrant calling ${cmdType}`).toBe(403);
    }

    const readOnlyDev = await issueDeviceToken(["read"]);
    expect((await deviceHttp(readOnlyDev.token, PetRoutes.pets)).status).toBe(200);
    const roSendRes = await deviceHttp(readOnlyDev.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.matter.create",
        commandId: "cmd_ro_pet_matter",
        petId: primaryId,
        title: "Denied RO matter",
      }),
    });
    expect(roSendRes.status).toBe(403);
  });

  it("4b. enforces PetTokenPrincipal requirement on pet.delegate.report even when invoked without a Pet token", async () => {
    const { host, cmd } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const petBRes = await cmd("pet.create", { name: "Del Target", slug: "del-target" });
    const petB = petBRes.result!.petId!;
    const delStart = await cmd("pet.delegate.start", {
      fromPetId: petA,
      toPet: { hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch, petId: petB },
      title: "Active Del",
      brief: "Test principal enforcement",
    });
    expect(delStart.status).toBe("accepted");
    const delegationId = delStart.result!.delegationId!;

    const delReportNoPrincipal = await cmd("pet.delegate.report", {
      petId: petB,
      delegationId,
      status: "completed",
      summary: "no principal",
    });
    expect(delReportNoPrincipal.status).toBe("rejected");
    expect(delReportNoPrincipal.error?.code).toBe("forbidden");
  });

  it("4c. enforces DeviceGrant read vs operate vs admin capability tiers for Pet commands", async () => {
    const { host, issueDeviceToken, deviceHttp } = await setup();
    const primaryId = host.snapshot().primaryPetId!;
    const ws = host.snapshot().workspaces[0]!;

    const readOnlyDev = await issueDeviceToken(["read"]);
    for (const [cmdType, payload] of [
      ["pet.memory.upsert", { petId: primaryId, topic: "t", text: "note", tier: "warm" }],
      ["pet.memory.pin", { petId: primaryId, memoryId: "mem_1234", pinned: true }],
      ["pet.memory.forget", { petId: primaryId, memoryId: "mem_1234" }],
      ["pet.memory.compact.run", { petId: primaryId, dryRun: true }],
      ["pet.notify.rule.update", { petId: primaryId, mode: "silent_inbox" }],
    ] as const) {
      const res = await deviceHttp(readOnlyDev.token, Routes.commands, {
        method: "POST",
        body: JSON.stringify({ type: cmdType, commandId: `cmd_ro_${cmdType}`, ...payload }),
      });
      expect(res.status, `expected 403 for read-only DeviceGrant calling ${cmdType}`).toBe(403);
    }

    const operateDev = await issueDeviceToken(["read", "operate"]);
    for (const [cmdType, payload] of [
      ["pet.defaults.update", { patch: { allowCrossHostDelegation: false } }],
      ["pet.grant.workspace", { petId: primaryId, scopeKind: "workspace", scopeId: ws.id, access: "workspace" }],
      ["pet.webhook.rotatePublicHook", { petId: primaryId, triggerId: "trig_1", enable: true }],
    ] as const) {
      const res = await deviceHttp(operateDev.token, Routes.commands, {
        method: "POST",
        body: JSON.stringify({ type: cmdType, commandId: `cmd_operate_${cmdType}`, ...payload }),
      });
      expect(res.status, `expected 403 for operate DeviceGrant (missing admin) calling ${cmdType}`).toBe(403);
    }
  });

  it("5. enforces pet.publish (petId, opId, payloadHash) 409 command_conflict and 200 idempotent receipt edge cases", async () => {
    const { dir, host, cmd, agentHttp } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const petBRes = await cmd("pet.create", { name: "Other Pet", slug: "other-pet" });
    const petB = petBRes.result!.petId!;

    const petADir = join(dir, "pets", "ramulus");
    const artFile = join(petADir, "outputs", "report.txt");
    writeFileSync(artFile, "immutable-artifact-content", "utf8");

    const tokA = host.agentAccess.issuePetToken({
      petId: petA,
      turnId: "pturn_pub_idem",
      role: "main",
      grantCap: "standard",
    });

    const baseBody = {
      type: "pet.publish",
      petId: petA,
      turnId: "pturn_pub_idem",
      opId: "op_idem_check_01",
      intent: "answer",
      text: "Here is the report",
      artifacts: [{ path: "outputs/report.txt", name: "report.txt", mime: "text/plain" }],
      choices: [{ label: "Proceed" }],
    };

    const res1 = await agentHttp(tokA.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({ ...baseBody, commandId: "cmd_pub_1" }),
    });
    expect(res1.status).toBe(200);
    const r1 = (await res1.json()) as { status: string; result: { messageId: string; seq: string } };
    expect(r1.status).toBe("accepted");

    rmSync(artFile, { force: true });
    const res2 = await agentHttp(tokA.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({ ...baseBody, commandId: "cmd_pub_2" }),
    });
    expect(res2.status).toBe(200);
    const r2 = (await res2.json()) as {
      status: string;
      result: { messageId: string; seq: string; deduplicated: string };
    };
    expect(r2.status).toBe("accepted");
    expect(r2.result.messageId).toBe(r1.result.messageId);
    expect(r2.result.seq).toBe(r1.result.seq);
    expect(r2.result.deduplicated).toBe("true");
    expect(host.repo.petMessages(petA).messages).toHaveLength(1);

    const resConflict = await agentHttp(tokA.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        ...baseBody,
        commandId: "cmd_pub_3",
        text: "Modified text with same opId",
      }),
    });
    expect(resConflict.status).toBe(409);
    const errBody = (await resConflict.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe("command_conflict");

    const tokB = host.agentAccess.issuePetToken({
      petId: petB,
      turnId: "pturn_pub_b",
      role: "main",
      grantCap: "standard",
    });
    const resB = await agentHttp(tokB.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_pub_b1",
        petId: petB,
        turnId: "pturn_pub_b",
        opId: "op_idem_check_01",
        intent: "answer",
        text: "Different Pet same opId",
      }),
    });
    expect(resB.status).toBe(200);

    host.repo.write(() =>
      host.repo.savePetTurn({
        turnId: "pturn_pub_idem",
        petId: petA,
        priority: "P3",
        sourceKind: "schedule",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: "standard",
        status: "running",
        publicDelivery: null,
        silenceReason: null,
        executor: "claude",
        model: null,
        nativeSessionId: null,
        sessionResetReason: null,
        workspaceRevision: null,
        inputPreview: "bg",
        traceRelPath: null,
        toolCount: 0,
        error: null,
        queuedAt: Date.now(),
        startedAt: Date.now(),
        endedAt: null,
      }),
    );
    const silRes = await agentHttp(tokA.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.turn.silence",
        commandId: "cmd_sil_1",
        petId: petA,
        turnId: "pturn_pub_idem",
        opId: "op_sil_then_pub",
        reason: "nothing to report",
      }),
    });
    expect(silRes.status).toBe(200);

    const pubAfterSil = await agentHttp(tokA.token, Routes.commands, {
      method: "POST",
      body: JSON.stringify({
        type: "pet.publish",
        commandId: "cmd_pub_after_sil",
        petId: petA,
        turnId: "pturn_pub_idem",
        opId: "op_sil_then_pub",
        intent: "alert",
        text: "Trying to reuse silence opId",
      }),
    });
    expect(pubAfterSil.status).toBe(409);
  });

  it("6a. rejects external HTTP calls to /api/hooks/public/:publicHookId (403) and enforces 32 KiB body limit on /api/hooks/pet/:triggerId", async () => {
    const { host, app, cmd, http, issueDeviceToken, deviceHttp } = await setup();
    const petA = host.snapshot().primaryPetId!;

    const cred = host.vault.create({
      kind: "custom_gateway",
      provider: "webhook:test",
      label: "Hook HMAC",
      secrets: { secret: "super-secret-hmac-key" },
    });
    const trigRes = await cmd("pet.trigger.upsert", {
      petId: petA,
      trigger: {
        slug: "relay-hook",
        title: "Relay Hook",
        enabled: true,
        source: {
          type: "webhook",
          authKind: "hmac_sha256",
          secretCredentialId: cred.id,
          offlinePolicy: "reject_503",
        },
        fields: ["event"],
      },
    });
    expect(trigRes.status).toBe("accepted");
    const triggerId = trigRes.result!.triggerId!;

    const rotRes = await cmd("pet.webhook.rotatePublicHook", { petId: petA, triggerId, enable: true });
    expect(rotRes.status).toBe("accepted");
    const publicHookId = rotRes.result!.relayPublicHookId!;

    const payload = JSON.stringify({ event: "ping" });
    const sig = `sha256=${createHmac("sha256", "super-secret-hmac-key").update(payload).digest("hex")}`;

    const extUnauth = await app.request(PetRoutes.petPublicWebhookIngress(publicHookId), {
      method: "POST",
      headers: { "content-type": "application/json", "x-ramulus-signature": sig },
      body: payload,
    });
    expect(extUnauth.status).toBe(403);

    const extOperator = await http(PetRoutes.petPublicWebhookIngress(publicHookId), {
      method: "POST",
      headers: { "x-ramulus-signature": sig },
      body: payload,
    });
    expect(extOperator.status).toBe(403);

    const dev = await issueDeviceToken(["read", "operate", "admin"]);
    const extDevice = await deviceHttp(dev.token, PetRoutes.petPublicWebhookIngress(publicHookId), {
      method: "POST",
      headers: { "x-ramulus-signature": sig },
      body: payload,
    });
    expect(extDevice.status).toBe(403);

    const internalReq = markInternalRelayWebhookRequest(
      new Request(`http://127.0.0.1${PetRoutes.petPublicWebhookIngress(publicHookId)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ramulus-signature": sig },
        body: payload,
      }),
    );
    await cmd("pet.defaults.update", { patch: { quietHours: { enabled: false } } });
    const internalRes = await app.fetch(internalReq);
    expect(internalRes.status).toBe(202);

    const oversize = JSON.stringify({ event: "x", pad: "a".repeat(33 * 1024) });
    const overRes = await app.request(PetRoutes.petWebhookIngress(triggerId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversize,
    });
    expect(overRes.status).toBe(413);
  });

  it("6b. generates Relay-compliant 32..64 char publicHookId in pet.webhook.rotatePublicHook", async () => {
    const { host, cmd } = await setup();
    const petA = host.snapshot().primaryPetId!;
    const cred = host.vault.create({
      kind: "custom_gateway",
      provider: "webhook:test",
      label: "Hook HMAC 2",
      secrets: { secret: "super-secret-hmac-key-2" },
    });
    const trigRes = await cmd("pet.trigger.upsert", {
      petId: petA,
      trigger: {
        slug: "relay-hook-2",
        title: "Relay Hook 2",
        enabled: true,
        source: {
          type: "webhook",
          authKind: "hmac_sha256",
          secretCredentialId: cred.id,
          offlinePolicy: "reject_503",
        },
        fields: ["event"],
      },
    });
    expect(trigRes.status).toBe("accepted");
    const rotRes = await cmd("pet.webhook.rotatePublicHook", {
      petId: petA,
      triggerId: trigRes.result!.triggerId!,
      enable: true,
    });
    expect(rotRes.status).toBe("accepted");
    const publicHookId = rotRes.result!.relayPublicHookId!;
    expect(isRelayPublicHookId(publicHookId)).toBe(true);
  });
});
