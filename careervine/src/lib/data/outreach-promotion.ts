/**
 * Outreach promotion (CAR-281).
 *
 * The rule, end to end:
 *   1. Sending or scheduling an email to a prospect (or bench) contact makes
 *      them an active contact and stamps `contacts.outreach_promoted_at`.
 *   2. A reply, a meeting, or a logged (non-email) interaction after that makes
 *      the promotion permanent: the stamp is cleared and nothing here touches
 *      the contact again.
 *   3. Unanswered outreach sends them back. Once nothing is left to send (no
 *      pending scheduled email, no active follow-up sequence) and a week has
 *      passed since the last email, the contact returns to 'prospect' and the
 *      stamp is cleared. The sweep lives in lib/outreach-promotion-sweep.ts,
 *      because it can also ask Gmail whether someone replied.
 *   4. Cancelling a scheduled email undoes the promotion it caused, provided
 *      nothing else happened with that person in between.
 *
 * Only stamped contacts are ever demoted, so someone the user added as an
 * active contact never moves to prospects.
 *
 * Every function takes the caller's client: the send path and the crons hold a
 * service client, and this module must stay importable from lib/data.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { FollowUpStatus, ScheduledEmailStatus } from "@/lib/constants";
import { must } from "@/lib/data/client";

type Client = SupabaseClient<Database>;

/** How long unanswered outreach waits, after its last email, before demotion. */
export const OUTREACH_DEMOTION_DAYS = 7;

/** Network statuses that outreach promotes from. */
const PROMOTABLE_STATUSES = ["prospect", "bench"];

/**
 * Promote the given contacts (this user's only) from prospect/bench to active
 * and stamp them. Already-active contacts are untouched, so a contact the user
 * added as active is never stamped and never becomes demotable.
 */
export async function promoteForOutreach(
  client: Client,
  userId: string,
  contactIds: number[],
  nowIso: string = new Date().toISOString(),
): Promise<number> {
  const ids = [...new Set(contactIds)].filter((id) => Number.isFinite(id));
  if (ids.length === 0) return 0;
  const { error, count } = await client
    .from("contacts")
    .update({ network_status: "active", outreach_promoted_at: nowIso }, { count: "exact" })
    .eq("user_id", userId)
    .in("id", ids)
    .in("network_status", PROMOTABLE_STATUSES);
  if (error) throw error;
  return count ?? 0;
}

/** This user's contacts whose email list includes `address` (case-insensitive). */
export async function contactIdsForAddress(
  client: Client,
  userId: string,
  address: string,
): Promise<number[]> {
  const email = address.trim().toLowerCase();
  if (!email) return [];
  const rows = must(
    await client
      .from("contact_emails")
      .select("contact_id, contacts!inner(user_id)")
      .eq("email", email)
      .eq("contacts.user_id", userId)
      .limit(100),
  );
  return [...new Set((rows ?? []).map((r) => r.contact_id as number))];
}

/**
 * True when something real happened with the contact at or after `sinceIso`:
 * an inbound email, a sequence cancelled because they replied, a meeting, or a
 * logged interaction other than an email send. Any of these makes an outreach
 * promotion permanent.
 */
export async function hasEngagementSince(
  client: Client,
  userId: string,
  contactId: number,
  sinceIso: string,
  nowIso: string = new Date().toISOString(),
): Promise<boolean> {
  const [inbound, replied, meetings, interactions] = await Promise.all([
    client
      .from("email_message_contacts")
      .select("email_message_id, email_messages!inner(user_id, direction, date, is_excluded)", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .eq("email_messages.user_id", userId)
      .eq("email_messages.direction", "inbound")
      .eq("email_messages.is_excluded", false)
      .gte("email_messages.date", sinceIso),
    client
      .from("email_follow_ups")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("contact_id", contactId)
      .eq("status", FollowUpStatus.CancelledReply)
      .gte("updated_at", sinceIso),
    client
      .from("meeting_contacts")
      .select("meeting_id, meetings!inner(user_id, meeting_date, is_excluded)", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .eq("meetings.user_id", userId)
      .eq("meetings.is_excluded", false)
      .gte("meetings.meeting_date", sinceIso)
      .lte("meetings.meeting_date", nowIso),
    client
      .from("interactions")
      .select("id", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .eq("is_excluded", false)
      .neq("interaction_type", "email")
      .gte("interaction_date", sinceIso)
      .lte("interaction_date", nowIso),
  ]);
  for (const r of [inbound, replied, meetings, interactions]) if (r.error) throw r.error;
  return [inbound, replied, meetings, interactions].some((r) => (r.count ?? 0) > 0);
}

/**
 * True while outreach to the contact still has something left to send: a
 * pending (or failed, retryable) scheduled email, or an active follow-up
 * sequence.
 */
export async function hasOutreachInFlight(
  client: Client,
  userId: string,
  contactId: number,
): Promise<boolean> {
  const addresses = must(
    await client.from("contact_emails").select("email").eq("contact_id", contactId).limit(100),
  ).flatMap((r) => (r.email ? [r.email.toLowerCase()] : []));

  const scheduledByContact = client
    .from("scheduled_emails")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("matched_contact_id", contactId)
    .in("status", [ScheduledEmailStatus.Pending, ScheduledEmailStatus.Failed]);
  const scheduledByAddress = addresses.length
    ? client
        .from("scheduled_emails")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .in("recipient_email", addresses)
        .in("status", [ScheduledEmailStatus.Pending, ScheduledEmailStatus.Failed])
    : Promise.resolve({ count: 0, error: null });
  const sequences = client
    .from("email_follow_ups")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("contact_id", contactId)
    .eq("status", FollowUpStatus.Active);

  const results = await Promise.all([scheduledByContact, scheduledByAddress, sequences]);
  for (const r of results) if (r.error) throw r.error;
  return results.some((r) => (r.count ?? 0) > 0);
}

/** The latest outbound email to the contact at or after `sinceIso`, if any. */
export async function lastOutboundSince(
  client: Client,
  userId: string,
  contactId: number,
  sinceIso: string,
): Promise<{ date: string; threadId: string | null } | null> {
  const rows = must(
    await client
      .from("email_message_contacts")
      .select("email_messages!inner(user_id, direction, date, thread_id, is_excluded)")
      .eq("contact_id", contactId)
      .eq("email_messages.user_id", userId)
      .eq("email_messages.direction", "outbound")
      .eq("email_messages.is_excluded", false)
      .gte("email_messages.date", sinceIso)
      .order("date", { referencedTable: "email_messages", ascending: false })
      .limit(50),
  );
  let latest: { date: string; threadId: string | null } | null = null;
  for (const r of rows ?? []) {
    const m = r.email_messages as unknown as { date: string | null; thread_id: string | null };
    if (m?.date && (!latest || m.date > latest.date)) latest = { date: m.date, threadId: m.thread_id };
  }
  return latest;
}

/** Clear the stamp, keeping the contact active (the promotion became permanent). */
export async function makePromotionPermanent(client: Client, userId: string, contactId: number) {
  must(
    await client
      .from("contacts")
      .update({ outreach_promoted_at: null })
      .eq("user_id", userId)
      .eq("id", contactId),
  );
}

/**
 * Send a stamped contact back to prospects. Guarded on the stamp still being
 * present and the contact still active, so a concurrent reply or a manual
 * status change in between is never overwritten.
 */
export async function demoteToProspect(
  client: Client,
  userId: string,
  contactId: number,
): Promise<boolean> {
  const { error, count } = await client
    .from("contacts")
    .update({ network_status: "prospect", outreach_promoted_at: null }, { count: "exact" })
    .eq("user_id", userId)
    .eq("id", contactId)
    .eq("network_status", "active")
    .not("outreach_promoted_at", "is", null);
  if (error) throw error;
  return (count ?? 0) > 0;
}

/**
 * After a scheduled email is cancelled: undo the promotion it caused for any
 * stamped contact that has nothing else going on (no email actually sent since
 * the promotion, nothing else scheduled or in sequence, and no reply, meeting
 * or logged interaction).
 */
export async function undoPromotionAfterCancel(
  client: Client,
  userId: string,
  contactIds: number[],
  nowIso: string = new Date().toISOString(),
): Promise<number[]> {
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return [];
  const stamped = must(
    await client
      .from("contacts")
      .select("id, outreach_promoted_at")
      .eq("user_id", userId)
      .in("id", ids)
      .eq("network_status", "active")
      .not("outreach_promoted_at", "is", null)
      .limit(ids.length),
  );
  const demoted: number[] = [];
  for (const c of stamped ?? []) {
    const since = c.outreach_promoted_at as string;
    if (await hasEngagementSince(client, userId, c.id, since, nowIso)) {
      await makePromotionPermanent(client, userId, c.id);
      continue;
    }
    if (await hasOutreachInFlight(client, userId, c.id)) continue;
    if (await lastOutboundSince(client, userId, c.id, since)) continue;
    if (await demoteToProspect(client, userId, c.id)) demoted.push(c.id);
  }
  return demoted;
}
