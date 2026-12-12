import { describe, expect, it } from "vitest";
import { catalogs, createI18n, translate } from "./index.ts";

describe("Pet v2.0 i18n parity and ICU messages", () => {
  it("exposes all 6 primary views, 4 inspector tabs, 5 skill discovery levels, 7 trigger channels, and Plans/Graph keys", () => {
    const requiredKeys = [
      "pet.view.talk",
      "pet.view.matters",
      "pet.view.triggers",
      "pet.view.workspace",
      "pet.view.market",
      "pet.view.settings",
      "pet.inspector.run",
      "pet.inspector.radar",
      "pet.inspector.files",
      "pet.inspector.capabilities",
      "pet.skill.level.configured",
      "pet.skill.level.prepared",
      "pet.skill.level.native_discovered",
      "pet.skill.level.recently_used",
      "pet.skill.level.pending_or_conflict",
      "pet.trigger.channel.chat",
      "pet.trigger.channel.cli",
      "pet.trigger.channel.schedule",
      "pet.trigger.channel.ramulus_event",
      "pet.trigger.channel.filesystem",
      "pet.trigger.channel.webhook",
      "pet.trigger.channel.mcp",
      "pet.trigger.channel.internal_wake",
      "pet.outbox.queued_offline",
      "pet.outbox.sending",
      "pet.outbox.accepted",
      "pet.outbox.unconfirmed",
      "pet.outbox.rejected",
      "pet.market.cat.petTemplate",
      "pet.market.cat.triggerPreset",
      "pet.market.cat.notificationPreset",
      "pet.market.cat.mcp",
      "pet.market.cat.skill",
      "pet.market.cat.petSkin",
      "pet.market.cat.preview",
      "chat.dictateStart",
      "graph.pet.matter",
      "graph.pet.worker",
      "graph.pet.delegation",
      "plans.filter.all",
      "plans.filter.workbench",
      "plans.filter.pet",
      "plans.target.pet_trigger",
      "set.pet.hostDefaults",
    ] as const;

    for (const key of requiredKeys) {
      expect(catalogs.en[key], `en missing ${key}`).toBeTruthy();
      expect(catalogs["zh-CN"][key], `zh-CN missing ${key}`).toBeTruthy();
    }
  });

  it("formats Pet v2.0 ICU templates cleanly in zh-CN and en", () => {
    const zh = createI18n("zh-CN");
    const en = createI18n("en");
    expect(translate(zh, "pet.budget.warn_80", { pct: 84 })).toContain("84%");
    expect(translate(en, "pet.budget.warn_80", { pct: 84 })).toContain("84%");
    expect(translate(zh, "pet.capacity.slots", { used: 2, limit: 4 })).toContain("2/4");
    expect(translate(en, "pet.capacity.slots", { used: 2, limit: 4 })).toContain("2/4");
    expect(translate(zh, "pet.capacity.active", { used: 3 })).toContain("3");
    expect(translate(en, "pet.capacity.active", { used: 3 })).toContain("3");
    expect(translate(zh, "plans.capacityActive", { used: 5 })).toContain("5");
    expect(translate(en, "plans.capacityActive", { used: 5 })).toContain("5");
    expect(translate(zh, "peers.testOkActive", { ms: 12, active: 2 })).toContain("12ms");
    expect(translate(en, "peers.testOkActive", { ms: 12, active: 2 })).toContain("12ms");
  });
});
