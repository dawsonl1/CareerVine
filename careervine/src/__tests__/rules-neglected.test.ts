/**
 * Unit tests for the neglected-contacts rule (CAR-155), including the
 * rule-internal active-only gate: prospect/bench rows are excluded even when
 * a caller forgets the SQL-level network_status filter.
 */

import { describe, expect, it } from "vitest";
import { deriveNeglectedContacts, type NeglectedSourceRow } from "@/lib/rules/neglected";

const row = (over: Partial<NeglectedSourceRow> = {}): NeglectedSourceRow => ({
  id: 1,
  name: "Nora",
  photo_url: null,
  follow_up_frequency_days: 30,
  first_outreach_skipped: null,
  network_status: "active",
  days_since_touch: 0,
  ...over,
});

describe("deriveNeglectedContacts", () => {
  it("excludes prospect and bench contacts even without a SQL-level filter", () => {
    const out = deriveNeglectedContacts([
      row({ id: 1, days_since_touch: 90, network_status: "active" }),
      row({ id: 2, days_since_touch: 90, network_status: "prospect" }),
      row({ id: 3, days_since_touch: 90, network_status: "bench" }),
    ]);
    expect(out.map((c) => c.id)).toEqual([1]);
  });

  it("lists every active contact, colored by the donut's thresholds (CAR-281)", () => {
    const out = deriveNeglectedContacts([
      row({ id: 1, days_since_touch: 31, follow_up_frequency_days: 30 }), // ratio 1.03 → overdue
      row({ id: 2, days_since_touch: 30, follow_up_frequency_days: 30 }), // ratio 1.0 → due soon
      row({ id: 3, days_since_touch: 26, follow_up_frequency_days: 30 }), // ratio 0.87 → due soon
      row({ id: 4, days_since_touch: 25, follow_up_frequency_days: 30 }), // ratio 0.83 → healthy
      row({ id: 5, days_since_touch: 500, follow_up_frequency_days: null }), // no cadence, still listed
      row({ id: 6, days_since_touch: null }), // never contacted
    ]);
    const status = Object.fromEntries(out.map((c) => [c.id, c.status]));
    expect(status).toEqual({ 1: "overdue", 2: "due_soon", 3: "due_soon", 4: "healthy", 5: "no_cadence", 6: "never" });
    expect(out.find((c) => c.id === 1)?.days_until_due).toBe(-1);
    expect(out.find((c) => c.id === 5)?.days_until_due).toBeNull();
  });

  it("orders overdue, never contacted, due soon, healthy, then the undated tail", () => {
    const out = deriveNeglectedContacts([
      row({ id: 1, name: "Healthy late", days_since_touch: 10, follow_up_frequency_days: 90 }), // due in 80
      row({ id: 2, name: "Healthy soon", days_since_touch: 70, follow_up_frequency_days: 90 }), // due in 20
      row({ id: 3, name: "Due soon", days_since_touch: 170, follow_up_frequency_days: 180 }), // due in 10
      row({ id: 4, name: "Overdue a bit", days_since_touch: 95, follow_up_frequency_days: 90 }), // -5
      row({ id: 5, name: "Overdue a lot", days_since_touch: 200, follow_up_frequency_days: 90 }), // -110
      row({ id: 6, name: "Never", days_since_touch: null, follow_up_frequency_days: 90 }),
      row({ id: 7, name: "No cadence", days_since_touch: 5, follow_up_frequency_days: null }),
    ]);
    expect(out.map((c) => c.id)).toEqual([5, 4, 6, 3, 2, 1, 7]);
  });

  // CAR-281: a fresh import (e.g. from the extension) has no cadence yet but
  // still needs a first outreach, so it ranks with never-contacted contacts.
  it("ranks a never-contacted contact with no cadence after overdue and before due soon", () => {
    const out = deriveNeglectedContacts([
      row({ id: 1, name: "Due soon", days_since_touch: 170, follow_up_frequency_days: 180 }),
      row({ id: 2, name: "Overdue", days_since_touch: 95, follow_up_frequency_days: 90 }),
      row({ id: 3, name: "Fresh import", days_since_touch: null, follow_up_frequency_days: null }),
      row({ id: 4, name: "Contacted, no cadence", days_since_touch: 5, follow_up_frequency_days: null }),
    ]);
    expect(out.map((c) => c.id)).toEqual([2, 3, 1, 4]);
    expect(out.find((c) => c.id === 3)?.status).toBe("never");
  });

  it("keeps a healthy contact behind every due-soon one even when it is due sooner in days", () => {
    // 90-day cadence due in 20 (healthy) vs 180-day cadence due in 25 (due soon):
    // color order wins over raw days, so the list never goes green before yellow.
    const out = deriveNeglectedContacts([
      row({ id: 1, days_since_touch: 70, follow_up_frequency_days: 90 }),
      row({ id: 2, days_since_touch: 155, follow_up_frequency_days: 180 }),
    ]);
    expect(out.map((c) => [c.id, c.status])).toEqual([[2, "due_soon"], [1, "healthy"]]);
  });

  it("sorts a never-contacted contact with a silenced first-outreach nag into the tail", () => {
    const out = deriveNeglectedContacts([
      row({ id: 1, name: "Skipped", days_since_touch: null, first_outreach_skipped: true }),
      row({ id: 2, name: "Untouched", days_since_touch: null, first_outreach_skipped: false }),
      row({ id: 3, name: "Healthy", days_since_touch: 1, follow_up_frequency_days: 30 }),
    ]);
    expect(out.map((c) => c.id)).toEqual([2, 3, 1]);
  });
});
