/**
 * Outreach demotion sweep (CAR-281). Runs with the follow-up cron.
 *
 * For every contact an outreach email promoted (contacts.outreach_promoted_at
 * set), across all users:
 *   - a reply, meeting or logged interaction since the promotion makes it
 *     permanent (stamp cleared, contact stays active);
 *   - anything still to send (pending scheduled email, active follow-up
 *     sequence) means wait;
 *   - otherwise, once OUTREACH_DEMOTION_DAYS have passed since the last email
 *     (or since the promotion, if nothing was ever sent), the contact goes back
 *     to prospects.
 *
 * Replies after a sequence ends reach email_messages only when the user syncs
 * their inbox, so before demoting a premium user's contact the sweep reads the
 * last email's Gmail thread live, the same check the follow-up cron uses. Any
 * doubt (a Gmail error, a thread it cannot read) means no demotion this run.
 */

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { getGmailClient } from "@/lib/gmail-send-core";
import { buildOwnAddressSet, parseEmailAddress, isBounceSenderAddress } from "@/lib/gmail-helpers";
import { DEMO_GMAIL_ID_PREFIX } from "@/lib/demo-accounts";
import { must } from "@/lib/data/client";
import {
  OUTREACH_DEMOTION_DAYS,
  demoteToProspect,
  hasEngagementSince,
  hasOutreachInFlight,
  lastOutboundSince,
  makePromotionPermanent,
} from "@/lib/data/outreach-promotion";

type Client = SupabaseClient<Database>;

export interface SweepResult {
  checked: number;
  demoted: number;
  madePermanent: number;
}

/** "replied" | "no_reply" | "unknown" for the last email's thread. */
async function liveThreadReplyState(
  userId: string,
  threadId: string | null,
  conn: { gmail_address: string | null; send_as_aliases: unknown; modify_scope_granted: boolean | null } | undefined,
): Promise<"replied" | "no_reply" | "unknown"> {
  // No thread, or a simulated demo send: there is nothing in Gmail to read.
  if (!threadId || threadId.startsWith(DEMO_GMAIL_ID_PREFIX)) return "no_reply";
  // Send-only (free tier) connections cannot read threads; rely on the DB.
  if (!conn?.modify_scope_granted) return "no_reply";
  try {
    const gmail = await getGmailClient(userId);
    const thread = await gmail.users.threads.get({
      userId: "me",
      id: threadId,
      format: "metadata",
      metadataHeaders: ["From"],
    });
    const own = buildOwnAddressSet(conn.gmail_address, conn.send_as_aliases);
    if (own.size === 0) return "unknown";
    const replied = (thread.data.messages ?? []).some((m) => {
      const from = parseEmailAddress(
        m.payload?.headers?.find((h) => h.name?.toLowerCase() === "from")?.value || "",
      );
      return Boolean(from) && !own.has(from) && !isBounceSenderAddress(from);
    });
    return replied ? "replied" : "no_reply";
  } catch {
    return "unknown";
  }
}

export async function sweepOutreachPromotions(
  client: Client,
  now: Date = new Date(),
): Promise<SweepResult> {
  const nowIso = now.toISOString();
  const cutoffMs = now.getTime() - OUTREACH_DEMOTION_DAYS * 24 * 60 * 60 * 1000;
  const result: SweepResult = { checked: 0, demoted: 0, madePermanent: 0 };

  const stamped = must(
    await client
      .from("contacts")
      .select("id, user_id, network_status, outreach_promoted_at")
      .not("outreach_promoted_at", "is", null)
      .order("outreach_promoted_at", { ascending: true })
      .limit(500),
  );
  if (!stamped || stamped.length === 0) return result;

  const userIds = [...new Set(stamped.map((c) => c.user_id))];
  const conns = must(
    await client
      .from("gmail_connections")
      .select("user_id, gmail_address, send_as_aliases, modify_scope_granted")
      .in("user_id", userIds)
      .limit(userIds.length),
  );
  const connByUser = new Map((conns ?? []).map((c) => [c.user_id, c]));

  for (const c of stamped) {
    result.checked++;
    const since = c.outreach_promoted_at as string;
    try {
      // The user moved them by hand: the stamp no longer describes anything.
      if (c.network_status !== "active") {
        await makePromotionPermanent(client, c.user_id, c.id);
        continue;
      }
      if (await hasEngagementSince(client, c.user_id, c.id, since, nowIso)) {
        await makePromotionPermanent(client, c.user_id, c.id);
        result.madePermanent++;
        continue;
      }
      if (await hasOutreachInFlight(client, c.user_id, c.id)) continue;

      const last = await lastOutboundSince(client, c.user_id, c.id, since);
      const lastActivityMs = Math.max(Date.parse(since), last ? Date.parse(last.date) : 0);
      if (lastActivityMs > cutoffMs) continue;

      const live = await liveThreadReplyState(c.user_id, last?.threadId ?? null, connByUser.get(c.user_id));
      if (live === "unknown") continue;
      if (live === "replied") {
        await makePromotionPermanent(client, c.user_id, c.id);
        result.madePermanent++;
        continue;
      }
      if (await demoteToProspect(client, c.user_id, c.id)) result.demoted++;
    } catch (err) {
      // One contact's failure must not stop the rest of the sweep.
      console.error(`[outreach-sweep] contact ${c.id} failed:`, err);
    }
  }
  return result;
}
