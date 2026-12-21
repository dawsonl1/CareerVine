import { withApiHandler } from "@/lib/api-handler";
import { getFullMessage } from "@/lib/gmail";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * GET /api/gmail/emails/[messageId]
 * Fetches the full email body from Gmail API on demand. Live mailbox read —
 * premium only (CAR-102); free users have no gmail.modify scope.
 *
 * Cached fallback (CAR-281): when Gmail answers 404 (the message is gone from
 * the mailbox) or 400 (an id Gmail has never issued), serve the user's own
 * cached email_messages row instead of failing the read. Before this, opening
 * such a row rendered "Failed to load email content." even though the cache
 * already held its text. Only those two statuses fall back: an auth failure,
 * rate limit or outage still throws, so a real mailbox problem is never masked
 * by stale cache. A message Gmail does return always comes from Gmail.
 */
export const GET = withApiHandler({
  requireCapability: "mailbox:read",
  handler: async ({ user, params, supabase }) => {
    const { messageId } = params;
    try {
      const message = await getFullMessage(user.id, messageId);
      return { success: true, message };
    } catch (err) {
      if (!isMissingInGmail(err)) throw err;
      const cached = await cachedMessage(supabase, user.id, messageId);
      if (!cached) throw err;
      return { success: true, message: cached };
    }
  },
});

/** Gmail's "no such message" answers: 404 for a deleted message, 400 for an id it never issued. */
function isMissingInGmail(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  const status = Number(e?.response?.status ?? e?.status ?? e?.code);
  return status === 404 || status === 400;
}

/** Read through the request-scoped client, so RLS confines it to the signed-in user's rows too. */
async function cachedMessage(supabase: SupabaseClient, userId: string, gmailMessageId: string) {
  const { data, error } = await supabase
    .from("email_messages")
    // exclusion-exempt: the user opened this exact message by id, so it renders whatever its exclusion state; nothing is counted or derived from it.
    .select("subject, from_address, to_addresses, date, body_html, snippet, gmail_message_id, thread_id")
    .eq("user_id", userId)
    .eq("gmail_message_id", gmailMessageId)
    .maybeSingle();
  if (error) throw error;
  if (!data || (!data.body_html && !data.snippet)) return null;
  return {
    subject: data.subject ?? "",
    from: data.from_address ?? "",
    to: (data.to_addresses ?? []).join(", "),
    date: data.date ?? "",
    bodyHtml: data.body_html,
    bodyText: data.body_html ? null : data.snippet,
    messageId: data.gmail_message_id,
    gmailMessageId: data.gmail_message_id,
    threadId: data.thread_id ?? "",
  };
}
