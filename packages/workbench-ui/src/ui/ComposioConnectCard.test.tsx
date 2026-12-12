import { describe, expect, it } from "vitest";
import { extractComposioConnectLinks } from "./ComposioConnectCard.tsx";

describe("extractComposioConnectLinks", () => {
  it("extracts deduplicated Composio Connect Links and infers app brand from surrounding text", () => {
    const text = [
      "To check your inbox, please authorize Gmail first:",
      "[Connect Gmail](https://connect.composio.dev/link/lk_abc123).",
      "And for your schedule, authorize Google Calendar at https://connect.composio.dev/link/lk_cal456!",
      "Repeat link ignored: https://connect.composio.dev/link/lk_abc123",
    ].join("\n");

    const links = extractComposioConnectLinks(text);
    expect(links).toHaveLength(2);
    expect(links[0]).toEqual({
      url: "https://connect.composio.dev/link/lk_abc123",
      appLabel: "Gmail",
      brandSlug: "gmail",
    });
    expect(links[1]).toEqual({
      url: "https://connect.composio.dev/link/lk_cal456",
      appLabel: "Google Calendar",
      brandSlug: "google-calendar",
    });
  });

  it("ignores ordinary links and returns empty array for non-Composio messages", () => {
    expect(extractComposioConnectLinks("Visit https://github.com/org/repo for details.")).toEqual([]);
    expect(extractComposioConnectLinks("")).toEqual([]);
  });

  it("handles generic Composio connect URLs without known app name", () => {
    const links = extractComposioConnectLinks("Open https://connect.composio.dev/link/lk_custom99 to authorize.");
    expect(links).toEqual([
      {
        url: "https://connect.composio.dev/link/lk_custom99",
        appLabel: null,
        brandSlug: null,
      },
    ]);
  });
});
