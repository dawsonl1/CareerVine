// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import { mockAuthProviderModule } from "./helpers/mock-auth-provider";
import { mockToastModule } from "./helpers/mock-toast";
import { UI_EVENTS, emitUiEvent } from "@/lib/ui-events";

/**
 * CAR-154 / F21: a failed core-data load with nothing cached must render a
 * retryable error state, not the misleading getting-started / new-user view.
 * A genuinely empty (but successful) load must still show the workspace.
 */

const q = vi.hoisted(() => ({
  getHomeCoreData: vi.fn(),
  getActionListCounts: vi.fn(),
  getContactEmailLookup: vi.fn(),
  getRelationshipsOnTrack: vi.fn(),
  getNetworkingStreak: vi.fn(),
  getHomeStats: vi.fn(),
  getActivityHeatmap: vi.fn(),
  getNetworkHealthSummary: vi.fn(),
  getNeglectedContacts: vi.fn(),
  updateActionItem: vi.fn(),
  appendContactNote: vi.fn(),
  snoozeActionItem: vi.fn(),
  snoozeContact: vi.fn(),
  skipContactFirstOutreach: vi.fn(),
  setSuggestionCooldown: vi.fn(),
  getDismissedGettingStarted: vi.fn(),
  setDismissedGettingStarted: vi.fn(),
}));

vi.mock("@/components/navigation", () => ({ __esModule: true, default: () => <nav /> }));
vi.mock("@/components/landing-page", () => ({ __esModule: true, default: () => <div>landing</div> }));
vi.mock("@/components/auth-provider", () => mockAuthProviderModule());
vi.mock("@/components/ui/toast", () => mockToastModule());
vi.mock("@/components/quick-capture-context", () => ({ useQuickCapture: () => ({ open: vi.fn() }) }));
vi.mock("@/components/onboarding/extension-onboarding-context", () => ({ useExtensionOnboarding: () => ({ open: vi.fn() }) }));
vi.mock("@/components/compose-email-context", () => ({ useCompose: () => ({ openCompose: vi.fn() }) }));
vi.mock("@/hooks/use-gmail-connection", () => ({ useGmailConnection: () => ({ calendarConnected: false, loading: false }) }));
vi.mock("@/hooks/use-suggestions", () => ({
  useSuggestions: () => ({ suggestions: [], loading: false, save: vi.fn(), complete: vi.fn(), dismiss: vi.fn(), triggerOnce: vi.fn() }),
}));
vi.mock("@/components/home/log-conversation-fab", () => ({ LogConversationFab: () => <div /> }));
vi.mock("@/components/home/unified-action-list", () => ({
  UnifiedActionList: ({ loading, items }: { loading: boolean; items?: Array<{ id: string; lastContactedLabel: string }> }) => (
    <div data-testid="unified-action-list" data-loading={String(loading)}>
      {(items ?? []).map((i) => (
        <span key={i.id} data-testid={`row-${i.id}`}>{i.lastContactedLabel}</span>
      ))}
    </div>
  ),
}));
vi.mock("@/components/home/today-schedule", () => ({ TodaySchedule: () => <div /> }));
vi.mock("@/components/home/discovery-digest", () => ({ DiscoveryDigest: () => <div /> }));
vi.mock("@/components/home/networking-stats", () => ({ NetworkingStats: () => <div /> }));
vi.mock("@/lib/queries", () => q);

import Home from "@/app/page";

function primeBands() {
  q.getActionListCounts.mockResolvedValue({ actionItems: 0, reachOut: 0, recentlyAdded: 0 });
  q.getHomeStats.mockResolvedValue({});
  q.getActivityHeatmap.mockResolvedValue([]);
  q.getNetworkHealthSummary.mockResolvedValue({});
  q.getNeglectedContacts.mockResolvedValue([]);
  q.getRelationshipsOnTrack.mockResolvedValue({});
  q.getNetworkingStreak.mockResolvedValue({ streak: 0 });
  q.getDismissedGettingStarted.mockResolvedValue([]);
  q.getContactEmailLookup.mockResolvedValue(new Map());
}

beforeEach(() => {
  vi.clearAllMocks();
  primeBands();
  try { localStorage.clear(); } catch { /* jsdom localStorage may be absent */ }
});
afterEach(() => cleanup());

describe("Home — action item rows (CAR-281)", () => {
  it("labels an action item with its contact's last touch on the first load", async () => {
    // The list used to read last-touch data from a ref synced AFTER render, so
    // the first build saw an empty lookup and never rebuilt: "Never contacted"
    // for someone talked to four days ago.
    q.getHomeCoreData.mockResolvedValue({
      actionItems: [
        { id: 51, title: "Send Caroline my resume", due_at: "2099-01-01T00:00:00Z", description: null, source: "manual", contacts: { id: 39, name: "Caroline Carter", photo_url: null } },
      ],
      recentlyAdded: [],
      followUps: [],
      contactHealth: [{ id: 39, name: "Caroline Carter", days_since_touch: 4 }],
    });

    render(<Home />);
    const row = await waitFor(() => screen.getByTestId("row-ai-51"));
    await waitFor(() => expect(row.textContent).not.toBe("Never contacted"));
    expect(row.textContent).toMatch(/4/);
  });
});

describe("Home — honest load-failure state (F21)", () => {
  it("renders a retryable error state when core data fails to load", async () => {
    q.getHomeCoreData.mockRejectedValue(new Error("boom"));

    render(<Home />);
    await waitFor(() => expect(screen.getByText("We could not load your dashboard")).toBeTruthy());
    expect(screen.getByRole("button", { name: /retry/i })).toBeTruthy();
  });

  it("shows the workspace (not the error state) on a successful empty load", async () => {
    q.getHomeCoreData.mockResolvedValue({ actionItems: [], recentlyAdded: [], followUps: [], contactHealth: [] });

    render(<Home />);
    await waitFor(() => expect(screen.getByTestId("unified-action-list")).toBeTruthy());
    expect(screen.queryByText("We could not load your dashboard")).toBeNull();
  });

  it("keeps the workspace when a background refresh fails after a successful empty load", async () => {
    // An empty account whose first load succeeded must not have its
    // getting-started view replaced by the error card when a later background
    // refresh transiently blips (CAR-154 review).
    q.getHomeCoreData.mockResolvedValue({ actionItems: [], recentlyAdded: [], followUps: [], contactHealth: [] });

    render(<Home />);
    await waitFor(() => expect(screen.getByTestId("unified-action-list")).toBeTruthy());

    q.getHomeCoreData.mockRejectedValue(new Error("blip"));
    await act(async () => {
      emitUiEvent(UI_EVENTS.conversationLogged);
    });
    await waitFor(() => expect(q.getHomeCoreData).toHaveBeenCalledTimes(2));

    expect(screen.queryByText("We could not load your dashboard")).toBeNull();
    expect(screen.getByTestId("unified-action-list")).toBeTruthy();
  });

  it("shows the action-list skeleton (not the getting-started view) while Retry is in flight", async () => {
    q.getHomeCoreData.mockRejectedValueOnce(new Error("boom"));
    q.getHomeCoreData.mockImplementationOnce(() => new Promise(() => {}));

    render(<Home />);
    await waitFor(() => expect(screen.getByText("We could not load your dashboard")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.getByTestId("unified-action-list")).toBeTruthy());
    // dataLoaded was reset, so the interim render is the loading skeleton.
    expect(screen.getByTestId("unified-action-list").getAttribute("data-loading")).toBe("true");
    expect(screen.queryByText("We could not load your dashboard")).toBeNull();
  });
});
