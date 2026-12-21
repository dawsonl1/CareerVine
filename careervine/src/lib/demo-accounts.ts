/**
 * Demo accounts (CAR-281). TEMPORARY: built for one live product demo; remove
 * this file and its two call sites once the demo is over.
 *
 * An account whose sign-in email (or connected Gmail address) is listed here:
 *   - never actually sends mail. sendEmail() returns a synthetic message and
 *     thread id instead of calling Gmail, and everything downstream (the
 *     email_messages cache, the interaction, follow-up records) is recorded
 *     exactly as for a real send. The onboarding flow's "send your first
 *     email" step therefore completes without mailing a real stranger.
 *   - is asked for the gmail.modify scope on its very first Gmail connect, so
 *     it lands on Premium immediately (premium_enabled already defaults true).
 *
 * Keyed by EMAIL, not user id, on purpose: the demo deletes and recreates the
 * account, and a user id would not survive that.
 */

import "server-only";

const DEMO_ACCOUNT_EMAILS: ReadonlySet<string> = new Set(["dawsonlucaspitcher@gmail.com"]);

/** Synthetic ids carry this prefix so they are recognizable in the data. */
export const DEMO_GMAIL_ID_PREFIX = "demo-";

export function isDemoAccountEmail(email: string | null | undefined): boolean {
  return !!email && DEMO_ACCOUNT_EMAILS.has(email.trim().toLowerCase());
}
