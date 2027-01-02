import type { CloudClient } from "@ramulus/client";
import { CloudBillingStatus } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { ShellContext } from "../../shell/context.ts";
import { BillingPlanPanel } from "./BillingPlanPanel.tsx";

afterEach(() => {
  cleanup();
});

function makeMockCloud(billingLive: boolean): CloudClient {
  const now = Date.now();
  return {
    getBillingPlans: vi.fn(async () => ({
      billingLive,
      provisional: true,
      provider: billingLive ? "stripe" : null,
      currency: "USD",
      mainland: { currency: "CNY", billing: "prepaid_month", hostsIncluded: false, minimumTeamSeats: 2 },
      plans: [
        {
          plan: "free",
          relayTier: "free",
          relayDailyFrameLimit: 15_000,
          maxOnlineHosts: 2,
          computerLiveRelay: false,
          largeMediaRelay: false,
          emailTaskDigest: false,
          cloudSync: true,
          maxSyncRecords: 150,
          maxSyncBytes: 2_097_152,
          maxActiveShares: 10,
          maxShareTtlDays: 7,
          pushDailyLimit: 50,
          apiRpm: 60,
          peerMesh: true,
          monthlyPriceUsd: 0,
          monthlyPriceCny: 0,
          yearlyPriceUsd: 0,
        },
        {
          plan: "pro",
          relayTier: "pro",
          relayDailyFrameLimit: 300_000,
          maxOnlineHosts: 8,
          computerLiveRelay: true,
          largeMediaRelay: true,
          emailTaskDigest: true,
          cloudSync: true,
          maxSyncRecords: 2_000,
          maxSyncBytes: 26_214_400,
          maxActiveShares: 100,
          maxShareTtlDays: 90,
          pushDailyLimit: 500,
          apiRpm: 240,
          peerMesh: true,
          monthlyPriceUsd: 24,
          monthlyPriceCny: 39,
          yearlyPriceUsd: null,
        },
        {
          plan: "max",
          relayTier: "pro",
          relayDailyFrameLimit: 1_000_000,
          maxOnlineHosts: 25,
          computerLiveRelay: true,
          largeMediaRelay: true,
          emailTaskDigest: true,
          cloudSync: true,
          maxSyncRecords: 8_000,
          maxSyncBytes: 104_857_600,
          maxActiveShares: 500,
          maxShareTtlDays: 365,
          pushDailyLimit: 2_000,
          apiRpm: 600,
          peerMesh: true,
          monthlyPriceUsd: 59,
          monthlyPriceCny: 89,
          yearlyPriceUsd: null,
        },
        { plan: "plus", monthlyPriceUsd: 14, monthlyPriceCny: 18 },
        { plan: "team", monthlyPriceUsd: 10, monthlyPriceCny: 29 },
        { plan: "enterprise", monthlyPriceUsd: null, monthlyPriceCny: null },
      ],
    })),
    getBillingStatus: vi.fn(async () => ({
      billingLive,
      provider: billingLive ? "stripe" : null,
      checkoutAvailable: billingLive,
      portalAvailable: billingLive,
      subscription: {
        plan: "free",
        status: "free",
        provider: null,
        billingInterval: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        trialEndsAt: null,
      },
      entitlements: {
        accountId: "u_1",
        plan: "free",
        relayTier: "free",
        relayDailyFrameLimit: 15_000,
        maxOnlineHosts: 2,
        computerLiveRelay: false,
        largeMediaRelay: false,
        emailTaskDigest: false,
        cloudSync: true,
        maxSyncRecords: 150,
        maxSyncBytes: 2_097_152,
        maxActiveShares: 10,
        maxShareTtlDays: 7,
        pushDailyLimit: 50,
        apiRpm: 60,
        peerMesh: true,
        issuedAt: now,
        expiresAt: now + 86_400_000,
        offlineGraceMs: 604_800_000,
      },
      entitlementsJwt: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1XzEifQ.sig",
      usage: { boundHosts: 1, syncRecords: 18, syncBytes: 8_192, activeShares: 1 },
    })),
    createBillingCheckout: vi.fn(async () => ({
      provider: "stripe" as const,
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      plan: "pro" as const,
      interval: "year" as const,
    })),
  } as unknown as CloudClient;
}

function renderPanel(cloud: CloudClient) {
  const i18n = createI18n("en");
  const mockApi = {
    overlays: { toast: vi.fn() },
  } as unknown as Parameters<typeof ShellContext.Provider>[0]["value"];
  return render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={mockApi}>
        <BillingPlanPanel cloud={cloud} ensureAccessToken={async () => "tok_123"} initialPlan="free" />
      </ShellContext.Provider>
    </I18nProvider>,
  );
}

describe("BillingPlanPanel", () => {
  it("shows reservations separately from effective limits and requires explicit lifetime status", async () => {
    const cloud = makeMockCloud(false);
    const base = await cloud.getBillingStatus("fixture");
    const max = {
      ...base,
      subscription: { ...base.subscription, plan: "max", status: "active" },
      entitlements: { ...base.entitlements, plan: "max", maxOnlineHosts: 25 },
    };
    vi.mocked(cloud.getBillingStatus)
      .mockResolvedValueOnce(CloudBillingStatus.parse({ ...base, lifetimeMax: "reserved" }))
      .mockResolvedValueOnce(CloudBillingStatus.parse({ ...max, lifetimeMax: "active" }))
      .mockResolvedValueOnce(CloudBillingStatus.parse(max));
    renderPanel(cloud);
    fireEvent.click(screen.getByText(/Plan, Quotas & Subscription/i));
    expect(await screen.findByText(/Lifetime Max reserved/)).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    const refresh = screen.getByRole("button", { name: "Refresh plan & usage" });
    fireEvent.click(refresh);
    expect(await screen.findByText("Lifetime access")).toBeTruthy();
    expect(screen.queryByText(/Lifetime Max reserved/)).toBeNull();
    expect(screen.getByText("1 / 25")).toBeTruthy();
    fireEvent.click(refresh);
    expect(await screen.findByText("Subscription active")).toBeTruthy();
    expect(screen.queryByText("Lifetime access")).toBeNull();
    expect(cloud.createBillingCheckout).not.toHaveBeenCalled();
  });

  it("preserves the current renewal notice while lifetime Max is reserved", async () => {
    const cloud = makeMockCloud(false);
    const base = await cloud.getBillingStatus("fixture");
    vi.mocked(cloud.getBillingStatus).mockResolvedValueOnce({
      ...base,
      lifetimeMax: "reserved",
      subscription: {
        ...base.subscription,
        plan: "pro",
        status: "active",
        cancelAtPeriodEnd: true,
        currentPeriodEnd: Date.now() + 86400000,
      },
    });
    renderPanel(cloud);
    fireEvent.click(screen.getByText(/Plan, Quotas & Subscription/i));
    expect(await screen.findByText(/Lifetime Max reserved/)).toBeTruthy();
    expect(screen.getByText(/Cancels on/)).toBeTruthy();
  });

  it("shows live usage, monthly estimates and custom pricing without a sales action", async () => {
    const cloud = makeMockCloud(false);
    renderPanel(cloud);

    fireEvent.click(screen.getByText(/Plan, Quotas & Subscription/i));
    await waitFor(() => {
      expect(screen.getByText("1 / 2")).toBeTruthy();
      expect(screen.getByText("18 / 150")).toBeTruthy();
      expect(screen.getByText("1 / 10")).toBeTruthy();
      for (const label of ["$14 / month", "$24 / month", "$59 / month", "$10 / member / month", "Custom"])
        expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByText(/early estimates/i)).toBeTruthy();
    });
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("switches market without touching subscription or starting Checkout", async () => {
    const cloud = makeMockCloud(false);
    renderPanel(cloud);
    fireEvent.click(screen.getByText(/Plan, Quotas & Subscription/i));
    fireEvent.click(await screen.findByText(/Mainland China · CNY/));
    for (const price of [18, 39, 89, 29]) {
      const label = new Intl.NumberFormat("en", {
        style: "currency",
        currency: "CNY",
        maximumFractionDigits: 0,
      }).format(price);
      expect(
        screen.getByText((_, el) => el?.tagName === "SPAN" && !!el.textContent?.startsWith(`${label} /`)),
      ).toBeTruthy();
    }
    expect(screen.getByText(/¥58 monthly minimum/)).toBeTruthy();
    expect(screen.getByText(/manual monthly renewal/)).toBeTruthy();
    expect(screen.queryByText("$24 / month")).toBeNull();
    fireEvent.click(screen.getByText(/International · USD/));
    expect(screen.getByText("$24 / month")).toBeTruthy();
    expect(cloud.getBillingPlans).toHaveBeenCalledTimes(1);
    expect(cloud.createBillingCheckout).not.toHaveBeenCalled();
  });

  it("keeps payment actions closed even if an old server advertises checkout", async () => {
    const cloud = makeMockCloud(true);
    renderPanel(cloud);
    fireEvent.click(screen.getByText(/Plan, Quotas & Subscription/i));
    await screen.findByText("1 / 2");
    expect(screen.queryByRole("button", { name: /Upgrade|Manage billing/i })).toBeNull();
    expect(cloud.createBillingCheckout).not.toHaveBeenCalled();
  });
});
