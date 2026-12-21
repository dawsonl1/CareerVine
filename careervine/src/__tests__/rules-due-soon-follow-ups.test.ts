/**
 * Unit tests for the coming-due reach-out rule (CAR-281): contacts past 85% of
 * their cadence but not yet due, matching the health donut's "due soon" band.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  deriveDueFollowUps,
  deriveDueSoonFollowUps,
  type DueFollowUpSourceRow,
} from "@/lib/rules/due-follow-ups";

const NOW = "2026-04-10T12:00:00.000Z";

// Touches are instants; pin the zone so calendar-day math is about policy only.
const originalTz = process.env.TZ;
process.env.TZ = "UTC";
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const row = (over: Partial<DueFollowUpSourceRow> = {}): DueFollowUpSourceRow => ({
  id: 1,
  name: "Nora",
  industry: null,
  follow_up_frequency_days: 30,
  photo_url: null,
  created_at: "2026-01-01T00:00:00.000Z",
  first_outreach_skipped: null,
  reach_out_snoozed_until: null,
  network_status: "active",
  contact_emails: [{ email: "nora@x.com" }],
  ...over,
});

/** A touch `days` calendar days before NOW. */
const touchedDaysAgo = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

describe("deriveDueSoonFollowUps", () => {
  it("includes contacts past 85% of their cadence but not yet due", () => {
    const touches = new Map([
      [1, touchedDaysAgo(26)], // 26/30 = 0.87, due in 4 → due soon
      [2, touchedDaysAgo(25)], // 25/30 = 0.83 → still healthy
      [3, touchedDaysAgo(29)], // due in 1 → due soon
    ]);
    const out = deriveDueSoonFollowUps(
      [row({ id: 1 }), row({ id: 2, name: "Healthy" }), row({ id: 3, name: "Almost" })],
      touches,
      NOW,
    );
    expect(out.map((c) => [c.id, c.days_until_due])).toEqual([[3, 1], [1, 4]]);
    expect(out.every((c) => c.due_soon === true && c.days_overdue === 0)).toBe(true);
    expect(out.find((c) => c.id === 1)?.emails).toEqual(["nora@x.com"]);
  });

  it("leaves due-today and overdue contacts to deriveDueFollowUps, so none appear twice", () => {
    const contacts = [row({ id: 1 }), row({ id: 2, name: "Late" })];
    const touches = new Map([
      [1, touchedDaysAgo(30)], // due today
      [2, touchedDaysAgo(40)], // overdue
    ]);
    expect(deriveDueSoonFollowUps(contacts, touches, NOW)).toEqual([]);
    expect(deriveDueFollowUps(contacts, touches, NOW).map((c) => c.id).sort()).toEqual([1, 2]);
  });

  it("skips never-contacted, no-cadence, snoozed and non-active contacts", () => {
    const touches = new Map([
      [2, touchedDaysAgo(27)],
      [3, touchedDaysAgo(27)],
      [4, touchedDaysAgo(27)],
    ]);
    const out = deriveDueSoonFollowUps(
      [
        row({ id: 1 }), // never contacted
        row({ id: 2, follow_up_frequency_days: null }),
        row({ id: 3, reach_out_snoozed_until: "2026-05-01T00:00:00.000Z" }),
        row({ id: 4, network_status: "prospect" }),
      ],
      touches,
      NOW,
    );
    expect(out).toEqual([]);
  });

  it("returns a snoozed contact once the snooze has passed", () => {
    const out = deriveDueSoonFollowUps(
      [row({ id: 1, reach_out_snoozed_until: "2026-04-01T00:00:00.000Z" })],
      new Map([[1, touchedDaysAgo(27)]]),
      NOW,
    );
    expect(out.map((c) => c.id)).toEqual([1]);
  });
});
