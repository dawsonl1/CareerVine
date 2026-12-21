/**
 * Rule: reach-out priority (CAR-155 extraction; full priority list since CAR-281).
 *
 * Every active contact, ordered by how soon they need you. Before CAR-281 this
 * returned only contacts 2x+ past their cadence (or never contacted), so the
 * dashboard panel beside the health donut read "All caught up" while the donut
 * itself showed overdue and due-soon slices. Now the list is the whole network
 * and the urgency lives in each entry's `status`.
 *
 * Status uses the SAME thresholds as summarizeNetworkHealth in
 * src/lib/data/follow-ups.ts (days since touch / cadence: <= 0.85 healthy,
 * <= 1.0 due soon, above that overdue), so a contact is the same color in the
 * donut and in the list.
 *
 * Order: overdue (most overdue first), then never contacted, then due soon,
 * then healthy, the last two by days until the next check-in is due (soonest
 * first). A never-contacted contact counts as "never" whether or not it has a
 * cadence yet. Last come contacted people with no cadence and never-contacted
 * contacts whose first-outreach nag the user silenced (first_outreach_skipped):
 * both are still listed, but neither has a due date to rank on, so they sort by
 * name.
 *
 * Single source of the policy. Consumed by the web dashboard and the MCP
 * get_network_health tool through the getNeglectedContacts fetch wrapper in
 * src/lib/data/follow-ups.ts.
 *
 * Pure: no I/O; operates on rows whose days_since_touch was computed against
 * the caller's clock. Active-only semantics enforced HERE (isActiveContact),
 * not just at fetch call sites.
 */

import { isActiveContact } from "./network-status";

export interface NeglectedSourceRow {
  id: number;
  name: string;
  photo_url: string | null;
  follow_up_frequency_days: number | null;
  first_outreach_skipped: boolean | null;
  network_status: string;
  /** Floor days since last touch; null means never contacted. */
  days_since_touch: number | null;
}

export type ReachOutStatus = "overdue" | "never" | "due_soon" | "healthy" | "no_cadence";

export interface NeglectedContact {
  id: number;
  name: string;
  photo_url: string | null;
  days_since_touch: number | null;
  follow_up_frequency_days: number | null;
  status: ReachOutStatus;
  /** Cadence minus days since touch: negative when overdue; null with no cadence or no touch yet. */
  days_until_due: number | null;
}

function statusOf(c: NeglectedSourceRow): ReachOutStatus {
  // Never contacted wins over a missing cadence: a first outreach is due
  // either way (CAR-281), so a fresh import with no cadence yet sits with the
  // other never-contacted contacts, after overdue and before due soon.
  if (c.days_since_touch === null) return "never";
  const cadence = c.follow_up_frequency_days;
  if (!cadence || cadence <= 0) return "no_cadence";
  const ratio = c.days_since_touch / cadence;
  if (ratio <= 0.85) return "healthy";
  if (ratio <= 1.0) return "due_soon";
  return "overdue";
}

function rankOf(c: NeglectedSourceRow, status: ReachOutStatus): number {
  switch (status) {
    case "overdue": return 0;
    case "never": return c.first_outreach_skipped ? 4 : 1; // a silenced nag sorts with the undated tail
    case "due_soon": return 2;
    case "healthy": return 3;
    case "no_cadence": return 4;
  }
}

export function deriveNeglectedContacts(contacts: NeglectedSourceRow[]): NeglectedContact[] {
  return contacts
    .filter(isActiveContact) // the list covers the real network only, like the donut
    .map((c) => {
      const status = statusOf(c);
      const cadence = c.follow_up_frequency_days;
      return {
        entry: {
          id: c.id,
          name: c.name,
          photo_url: c.photo_url,
          days_since_touch: c.days_since_touch,
          follow_up_frequency_days: cadence,
          status,
          days_until_due: cadence && cadence > 0 && c.days_since_touch !== null ? cadence - c.days_since_touch : null,
        },
        rank: rankOf(c, status),
      };
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const ad = a.entry.days_until_due, bd = b.entry.days_until_due;
      if (ad !== null && bd !== null && ad !== bd) return ad - bd;
      return a.entry.name.localeCompare(b.entry.name) || a.entry.id - b.entry.id;
    })
    .map((x) => x.entry);
}
