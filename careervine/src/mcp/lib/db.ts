/**
 * Service-role data layer for the MCP server.
 *
 * Since CAR-151 this is a thin layer, not a fork: the shared src/lib/data
 * modules receive the service client through their setDataClient() seam
 * (and company-queries through setCompanyQueriesClient()), and every
 * shared function MCP reaches is explicitly user-scoped — enforced
 * exhaustively by __tests__/db-scoping.test.ts. What remains here is
 * MCP-specific: uid() context, contact/company resolution and ownership
 * assertions, and tool-shaped projections/aggregations. The service role
 * bypasses RLS, so every query in this module scopes to the operating
 * user or runs behind an ownership assertion.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/service-client";
import type { TablesInsert, TablesUpdate } from "@/lib/database.types";
import { ensureCompanyTargets, setCompanyQueriesClient } from "@/lib/company-queries";
import { setDataClient, type QueryClient } from "@/lib/data/client";
import { insertLoggedMeeting, getOwnedMeetingTranscript, updateMeetingTranscript } from "@/lib/data/meetings";
import { getUserSchool } from "@/lib/data/users";
import { chunked, escapeIlike, paginateAll } from "@/lib/data/postgrest";
import {
  addCompanyToContact,
  addEmailToContact,
  addPhoneToContact,
  addSchoolToContact,
  appendContactNote,
  createContact,
  findOrCreateCompany,
  findOrCreateLocation,
  findOrCreateSchool,
  getBouncedAddresses,
  getContactById,
  getContactEmailLookup,
  updateContact,
  attachEmailToContact,
  attachPhoneToContact,
  removeContactTagsByName,
} from "@/lib/data/contacts";
// Aliased: this module exports its own logInteraction, and the shared write is
// the row-level primitive underneath editInteraction rather than a peer of it.
import { getInteractionForUser, updateInteraction as updateInteractionRow } from "@/lib/data/interactions";
import {
  buildLastTouchMap as buildLastTouchMapShared,
  getDueFollowUps,
  getNeglectedContacts,
  getRelationshipsOnTrack,
  skipContactFirstOutreach,
  snoozeContact,
} from "@/lib/data/follow-ups";
import {
  deletedCompanyIds,
  setCompanyStage,
  updateTargetResearch,
  loadCompanyPipeline,
  appendApplication,
  appendInterviewRound,
  type TargetCompanyStage,
  type ApplicationInput,
  type InterviewRoundInput,
} from "@/lib/data/pipeline";
import { getNetworkingStreak } from "@/lib/data/home";
import { createActionItem as createActionItemShared, getActionItems } from "@/lib/data/action-items";
import {
  cancelFollowUpSequenceCascade,
  cancelScheduledEmailCascade,
  findActiveSequenceForScheduledEmail,
  getScheduledEmailForFollowUps,
  insertEmailDraft,
  insertFollowUpSequenceRows,
  insertScheduledEmail,
  rescheduleFollowUpSequenceCascade,
  type RescheduledFollowUpStep,
} from "@/lib/data/emails";
import {
  ScheduledEmailStatus,
  SYSTEM_INTERACTION_TYPE_EMAIL,
  normalizeConversationTypeDetail,
} from "@/lib/constants";
import { sanitizeForPostgrest } from "@/lib/import-helpers";
import { resolveUserTimeZone } from "@/lib/user-timezone";
import { currentUserIdOrNull } from "@/mcp/user-context";
import { trackServer, checkContactMilestone } from "@/lib/analytics/server";
import { parseCalendarAttendees } from "@/lib/calendar-attendees";
import { isDueDateOnOrBefore, isDueDateOverdue, normalizeDueDate, shiftDateKey, todayDateKey } from "@/lib/due-date";

type ServiceClient = ReturnType<typeof createSupabaseServiceClient>;

let client: ServiceClient | null = null;
/** Stdio-only fallback when no per-request ALS context is set. */
let stdioUserId = "";

function ensureClient(): ServiceClient {
  if (!client) {
    client = createSupabaseServiceClient();
    // Park the service client in the shared data-layer seams. Module-global
    // by design (deterministic, no per-request swapping): safe because every
    // shared function MCP reaches scopes by userId explicitly (gate suite),
    // and no server-side web code resolves these seams implicitly.
    setDataClient(client as QueryClient);
    setCompanyQueriesClient(client as Parameters<typeof setCompanyQueriesClient>[0]);
  }
  return client;
}

/**
 * Initialize the service client and optionally pin the stdio operating user.
 * HTTP callers invoke initDb() once (client only) and scope each request via ALS.
 */
export function initDb(uid?: string): void {
  if (uid) stdioUserId = uid;
  ensureClient();
}

export function db(): ServiceClient {
  return ensureClient();
}

export function uid(): string {
  // Ensure the client seams are wired before any shared data function runs:
  // every entry point here resolves uid() first, so this guarantees the
  // shared modules never fall back to the browser client in an MCP process.
  ensureClient();
  const requestUser = currentUserIdOrNull();
  if (requestUser) return requestUser;
  if (stdioUserId) return stdioUserId;
  throw new Error("db not initialized — call initDb() or run inside runWithUser()");
}

// ── Contact resolution ─────────────────────────────────────────────────

export interface ContactRef {
  contact_id?: number;
  name?: string;
}

export interface ContactCore {
  id: number;
  name: string;
  network_status: string;
  stage_override: string | null;
}

const CONTACT_CORE_COLS = "id, name, network_status, stage_override";

/**
 * Resolve a contact by id or name. Name matching tries exact
 * (case-insensitive) first, then substring; ambiguity throws an error
 * listing the candidates with ids so the caller can retry by id.
 */
export async function resolveContact(ref: ContactRef): Promise<ContactCore> {
  if (ref.contact_id != null) {
    const { data, error } = await db()
      .from("contacts")
      .select(CONTACT_CORE_COLS)
      .eq("user_id", uid())
      .eq("id", ref.contact_id)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error(`No contact with id ${ref.contact_id}`);
    return data as ContactCore;
  }

  const name = ref.name?.trim();
  if (!name) throw new Error("Provide contact_id or name");

  const { data: exact, error: exactErr } = await db()
    .from("contacts")
    .select(CONTACT_CORE_COLS)
    .eq("user_id", uid())
    .ilike("name", escapeIlike(name))
    .limit(10);
  if (exactErr) throw exactErr;
  if (exact?.length === 1) return exact[0] as ContactCore;
  if ((exact?.length ?? 0) > 1) throw ambiguity(name, exact as ContactCore[]);

  const { data: fuzzy, error: fuzzyErr } = await db()
    .from("contacts")
    .select(CONTACT_CORE_COLS)
    .eq("user_id", uid())
    .ilike("name", `%${escapeIlike(name)}%`)
    .limit(10);
  if (fuzzyErr) throw fuzzyErr;
  if (fuzzy?.length === 1) return fuzzy[0] as ContactCore;
  if ((fuzzy?.length ?? 0) > 1) throw ambiguity(name, fuzzy as ContactCore[]);
  throw new Error(`No contact matches "${name}"`);
}

function ambiguity(name: string, candidates: ContactCore[]): Error {
  const list = candidates
    .map((c) => `  - ${c.name} (id ${c.id}, ${c.network_status})`)
    .join("\n");
  return new Error(
    `"${name}" matches ${candidates.length} contacts — retry with contact_id:\n${list}`,
  );
}

/** Throw unless the contact belongs to the operating user. */
export async function assertContactOwned(contactId: number): Promise<ContactCore> {
  return resolveContact({ contact_id: contactId });
}

// ── Contact reads ──────────────────────────────────────────────────────

/** Full contact with relations — the app's getContactById, bound to uid(). */
export async function getContactFull(contactId: number) {
  return getContactById(contactId, uid());
}

export interface SearchRow {
  id: number;
  name: string;
  headline: string | null;
  industry: string | null;
  network_status: string;
  stage_override: string | null;
  contact_emails: Array<{ email: string | null; is_primary: boolean; source: string; bounced_at: string | null }>;
  // start/end months are here only so the current role can be picked by recency
  // rather than by the company_id order the join arrives in (CAR-216).
  contact_companies: Array<{ title: string | null; is_current: boolean; start_month: string | null; end_month: string | null; companies: { name: string } | null }>;
  contact_schools: Array<{ schools: { name: string } | null }>;
  contact_tags: Array<{ tags: { name: string } | null }>;
}

/**
 * Fetch all of the user's contacts in a compact search shape (paged —
 * bulk imports push counts past PostgREST's 1000-row cap; id breaks name
 * ties so the range windows stay stable).
 */
export async function fetchSearchRows(tiers?: string[]): Promise<SearchRow[]> {
  const statuses = tiers?.length ? tiers : ["active", "prospect", "bench"];
  return paginateAll<SearchRow>(async (from, to) => {
    const { data, error } = await db()
      .from("contacts")
      .select(`
        id, name, headline, industry, network_status, stage_override,
        contact_emails(email, is_primary, source, bounced_at),
        contact_companies(title, is_current, start_month, end_month, companies(name)),
        contact_schools(schools(name)),
        contact_tags(tags(name))
      `)
      .eq("user_id", uid())
      .in("network_status", statuses)
      .order("name")
      .order("id")
      .range(from, to);
    if (error) throw error;
    return (data ?? []) as SearchRow[];
  });
}

/** Latest touch (meeting or logged interaction) per contact — shared map, bound to uid(). */
export async function buildLastTouchMap(contactIds: number[]): Promise<Map<number, string>> {
  return buildLastTouchMapShared(uid(), contactIds);
}

// ── Contact writes ─────────────────────────────────────────────────────

export interface NewContactInput {
  name: string;
  industry?: string;
  linkedin_url?: string;
  notes?: string;
  met_through?: string;
  follow_up_frequency_days?: number;
  network_status?: "active" | "prospect" | "bench";
  emails?: string[];
  phones?: Array<{ phone: string; type?: string }>;
  company?: { name: string; title?: string; is_current?: boolean };
  school?: { name: string; degree?: string; field_of_study?: string };
  location?: { city?: string; state?: string; country: string };
}

export async function createContactFull(input: NewContactInput): Promise<number> {
  const userId = uid();
  let locationId: number | null = null;
  if (input.location) {
    // Normalization ("CA" -> "California") happens inside findOrCreateLocation
    // itself (CAR-155). Source "user": the agent relays what the user asserted
    // in conversation, so a typed suburb is never collapsed onto its metro
    // city (CAR-173).
    const loc = await findOrCreateLocation({
      city: input.location.city ?? null,
      state: input.location.state ?? null,
      country: input.location.country,
    }, { source: "user" });
    locationId = loc?.id ?? null;
  }

  const contact = await createContact({
    user_id: userId,
    name: input.name,
    industry: input.industry ?? null,
    linkedin_url: input.linkedin_url ?? null,
    notes: input.notes ?? null,
    met_through: input.met_through ?? null,
    follow_up_frequency_days: input.follow_up_frequency_days ?? null,
    network_status: input.network_status ?? "active",
    location_id: locationId,
    preferred_contact_method: null,
    preferred_contact_value: null,
    contact_status: null,
    expected_graduation: null,
  });
  const contactId = (contact as { id: number }).id;

  // The contact row is already committed; the child writes below are not
  // transactional (Supabase JS has no client-side transaction) and are safe
  // under the service client because they key on the contact we just created
  // for uid(). If any child fails, roll back by deleting the contact so a
  // retry doesn't orphan a partial/duplicate contact. Cascade FKs clean up
  // any children written so far.
  try {
    for (const [i, email] of (input.emails ?? []).entries()) {
      await addEmailToContact(contactId, email.trim().toLowerCase(), i === 0);
    }
    for (const [i, p] of (input.phones ?? []).entries()) {
      await addPhoneToContact(contactId, p.phone, p.type ?? "mobile", i === 0);
    }
    if (input.company?.name) {
      const company = await findOrCreateCompany(input.company.name);
      const isCurrent = input.company.is_current ?? true;
      await addCompanyToContact({
        contact_id: contactId,
        company_id: company.id,
        title: input.company.title ?? null,
        is_current: isCurrent,
        location: null,
        start_date: null,
        end_date: null,
        start_month: null,
        end_month: null,
      });
      // add_contact is a deliberate single-person add, so the employer joins the
      // target list (CAR-263). Past employers do not, hence the is_current gate.
      // Unlike add_company_intel this never revives a hand-untargeted company:
      // the helper only creates rows that are missing.
      if (isCurrent) await ensureCompanyTargets(uid(), [company.id]);
    }
    if (input.school?.name) {
      const school = await findOrCreateSchool(input.school.name);
      await addSchoolToContact({
        contact_id: contactId,
        school_id: (school as { id: number }).id,
        degree: input.school.degree ?? null,
        field_of_study: input.school.field_of_study ?? null,
        start_year: null,
        end_year: null,
      });
    }
  } catch (childErr) {
    await db().from("contacts").delete().eq("id", contactId).eq("user_id", userId);
    throw childErr;
  }

  // Assistant-created contacts count toward the contacts funnel and the
  // contacts_5 milestone like every other surface (CAR-58 audit: this path
  // was invisible, so AI-driven users looked like they never activated).
  await trackServer(userId, "contact_imported", { source: "mcp" }, "mcp");
  await checkContactMilestone(userId);

  return contactId;
}

export async function appendNote(contactId: number, note: string): Promise<void> {
  // Ownership assertion is the scoping here: the shared RPC keys on the
  // contact id alone, and the service role bypasses RLS inside it.
  await assertContactOwned(contactId);
  await appendContactNote(contactId, note);
}

export async function tagContact(contactId: number, tagNames: string[]): Promise<string[]> {
  await assertContactOwned(contactId);
  const applied: string[] = [];
  for (const rawName of tagNames) {
    const name = rawName.trim();
    if (!name) continue;
    const { data: existing } = await db()
      .from("tags")
      .select("id, name")
      .eq("user_id", uid())
      .ilike("name", escapeIlike(name))
      .limit(1);
    let tagId = (existing?.[0] as { id: number } | undefined)?.id;
    if (!tagId) {
      const { data: created, error } = await db()
        .from("tags")
        .insert({ user_id: uid(), name })
        .select("id")
        .single();
      if (error) throw error;
      tagId = (created as { id: number }).id;
    }
    const { error: linkErr } = await db()
      .from("contact_tags")
      .upsert({ contact_id: contactId, tag_id: tagId }, { onConflict: "contact_id,tag_id", ignoreDuplicates: true });
    if (linkErr) throw linkErr;
    applied.push(name);
  }
  return applied;
}

export async function setNetworkStatus(
  contactId: number,
  status: "active" | "prospect" | "bench",
): Promise<{ previous: string }> {
  const contact = await assertContactOwned(contactId);
  const { error } = await db()
    .from("contacts")
    .update({ network_status: status })
    .eq("id", contactId)
    .eq("user_id", uid());
  if (error) throw error;
  return { previous: contact.network_status };
}

/**
 * Graduate a prospect/bench contact into the active network. Used by the
 * relationship-forming writes (logged interaction, meeting link) per the
 * reply-based tier policy. Returns true if a graduation happened.
 */
export async function activateContactIfDormant(contactId: number): Promise<boolean> {
  // Compare-and-set: this writes network_status while ALSO filtering on it, so
  // success is reported by row COUNT rather than a .select() readback (rule 17,
  // CAR-158). The readback form is the shape the convention bans — under
  // PostgREST semantics where the request filters are re-applied to the
  // RETURNING representation, the updated row no longer matches
  // .in("network_status", ["prospect","bench"]) and the query answers "zero
  // rows", i.e. "no graduation happened", for an update that did happen.
  const { count, error } = await db()
    .from("contacts")
    .update({ network_status: "active" }, { count: "exact" })
    .eq("id", contactId)
    .eq("user_id", uid())
    .in("network_status", ["prospect", "bench"]);
  if (error) throw error;
  return (count ?? 0) > 0;
}

export async function setStageOverride(contactId: number, stage: string | null): Promise<void> {
  await assertContactOwned(contactId);
  const { error } = await db()
    .from("contacts")
    .update({ stage_override: stage })
    .eq("id", contactId)
    .eq("user_id", uid());
  if (error) throw error;
}

/** Contact fields an agent may edit (CAR-265). */
export interface ContactFieldPatch {
  industry?: string | null;
  linkedin_url?: string | null;
  headline?: string | null;
  met_through?: string | null;
  follow_up_frequency_days?: number | null;
  preferred_contact_method?: string | null;
  preferred_contact_value?: string | null;
  intro_goal?: string | null;
}

/**
 * Edit a contact's own fields (CAR-265).
 *
 * Goes THROUGH `updateContact` rather than issuing its own UPDATE, because that
 * function is the canonicalization chokepoint (CAR-155): `linkedin_url` is
 * normalized inside it, and a URL written around it lands as a variant that the
 * import dedupe then treats as a different person. `userId` is passed so the
 * write carries `.eq("user_id", …)` — the service client has no RLS behind it.
 *
 * `persona` and `network_scope` are deliberately absent: both are pipeline-owned
 * and a scrape rewrites them, so accepting a value here would promise
 * persistence this cannot deliver. Network tier has its own tool
 * (`set_network_status`), notes have `add_contact_note`, and the outreach stage
 * has `set_stage_override`.
 *
 * Only the keys present are written, so setting a cadence cannot blank a
 * headline the caller never mentioned.
 */
export async function updateContactFields(
  contactId: number,
  patch: ContactFieldPatch,
): Promise<string[]> {
  await assertContactOwned(contactId);
  const fields = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if (Object.keys(fields).length === 0) return [];
  await updateContact(contactId, fields, { userId: uid(), minimal: true });
  return Object.keys(fields);
}

/**
 * Add an email address to an EXISTING contact (CAR-265).
 *
 * `add_contact` could only attach addresses at creation, so the commonest
 * enrichment an agent performs — finding an address that actually works — had
 * nowhere to go.
 *
 * The ownership assertion is the entire security boundary here. `contact_emails`
 * has no `user_id`, so the shared writer keys on the contact id alone and cannot
 * scope itself; under the service client RLS is not behind it either. Asserting
 * first is what puts that id in the proven set.
 */
export async function addContactEmail(
  contactId: number,
  email: string,
  opts: { isPrimary?: boolean; source?: string } = {},
): Promise<{ demotedPrimaries: number }> {
  await assertContactOwned(contactId);
  return attachEmailToContact(contactId, email, opts);
}

/** Add a phone number to an existing contact (CAR-265). See `addContactEmail`. */
export async function addContactPhone(
  contactId: number,
  phone: string,
  opts: { type?: string; isPrimary?: boolean } = {},
): Promise<void> {
  await assertContactOwned(contactId);
  await attachPhoneToContact(contactId, phone, opts);
}

/**
 * Remove tags from a contact (CAR-265).
 *
 * Two ids guard this: the contact, proven by the assertion, and the tag, which
 * the shared writer resolves under `.eq("user_id", …)` so a name cannot reach
 * another user's tag. Deletes the link only — the tag stays in the workspace.
 */
export async function untagContact(contactId: number, tagNames: string[]): Promise<string[]> {
  await assertContactOwned(contactId);
  return removeContactTagsByName(uid(), contactId, tagNames);
}

/**
 * Defer a contact's follow-up (CAR-265).
 *
 * `list_due_followups` surfaces overdue contacts and, until now, an agent's only
 * options were to email immediately or leave the contact overdue forever. Both
 * shared writers also stamp `suggestion_cooldown_until`, which is why this
 * delegates instead of writing the column directly: snoozing without the
 * cooldown produces a contact that is snoozed and still being suggested.
 */
export async function deferFollowUp(
  contactId: number,
  opts: { until?: string; skipFirstOutreach?: boolean },
): Promise<{ action: "snoozed" | "skipped" }> {
  await assertContactOwned(contactId);
  if (opts.skipFirstOutreach) {
    await skipContactFirstOutreach(contactId, uid());
    return { action: "skipped" };
  }
  if (!opts.until) throw new Error("Provide `until` (ISO date) or skip_first_outreach: true");
  await snoozeContact(contactId, opts.until, uid());
  return { action: "snoozed" };
}

/**
 * Resolve a company to the user's company-wide target row, creating it if
 * absent, then set its stage (CAR-265).
 *
 * The stage write itself lives in `src/lib/data/pipeline.ts` because it must
 * write BOTH `target_companies.status` and the active cycle's `selected_stage`
 * — see that function's header. It also lives there rather than in
 * `pipeline-queries.ts` because the scoping gate's import scan covers
 * `src/lib/data/*` and does not cover `pipeline-queries.ts`, so a write placed
 * there would carry no enforcement at all.
 */
export async function setCompanyStageForCompany(
  companyId: number,
  stage: TargetCompanyStage,
): Promise<{ targetId: number; previousStage: string | null }> {
  const targetId = await getOrCreateTargetCompany(companyId);
  const { previousStage } = await setCompanyStage(uid(), targetId, stage);
  return { targetId, previousStage };
}

/**
 * The whole recruiting board for a company, flattened for a tool response
 * (CAR-270).
 *
 * `loadCompanyPipeline` returns a Map keyed by scope ("all" for company-wide,
 * else the location id as a string) whose values carry a per-cycle form model.
 * That shape exists for a React form; an agent wants a list.
 *
 * Attachment PATHS are deliberately dropped. `resume_path` is
 * `${userId}/${uuid}.pdf` inside a private bucket, so the value is unusable
 * without a signed URL and it embeds the user's uuid. Name and size answer
 * "which resume did I send", which is the actual question, without handing back
 * something that looks fetchable and is not.
 */
export async function getCompanyPipeline(companyId: number) {
  const pipeline = await loadCompanyPipeline(uid(), companyId);
  return [...pipeline.entries()].map(([scopeKey, scope]) => ({
    scope: scopeKey,
    scope_label: scopeKey === "all" ? "Company-wide" : `Office ${scope.locationId}`,
    location_id: scope.locationId,
    target_id: scope.targetId,
    is_targeted: scope.isTargeted,
    // The list badge's stage. The per-cycle `stage` below is what the company
    // page shows; they are written together and should agree.
    target_status: scope.status,
    active_cycle: scope.scope.activeCycle,
    cycle_count: scope.scope.cycleCount,
    cycles: Object.entries(scope.scope.cycles)
      .map(([number, form]) => ({
        cycle_number: Number(number),
        stage: form.selectedStage,
        // "Declined to open the NEXT cycle" — a UI intent flag, not an outcome.
        // It does not mean rejected and gates no logic.
        declined_next_cycle: form.closed.declinedNextCycle,
        programs: form.researching.programs.map((p) => ({
          name: p.name,
          apps_open: p.appsOpen,
          job_potential: p.jobPotential,
        })),
        notes: form.researching.notes.map((n) => n.body),
        applications: form.applied.applications.map((a) => ({
          application_id: a.id,
          job_title: a.jobTitle,
          location: a.location,
          date_applied: a.dateApplied,
          resume: a.resume ? { name: a.resume.name, size_bytes: a.resume.sizeBytes } : null,
          cover_letter: a.coverLetter
            ? { name: a.coverLetter.name, size_bytes: a.coverLetter.sizeBytes }
            : null,
        })),
        interview_rounds: form.interviewing.rounds.map((r) => ({
          round_id: r.id,
          date: r.date,
          interviewer: r.interviewer,
          // Column is `questions`; the UI labels it "Interview notes" and it is
          // free text, not a question list.
          notes: r.questions,
        })),
      }))
      .sort((a, b) => a.cycle_number - b.cycle_number),
  }));
}

/** Log an application on a company's pipeline cycle (CAR-270). */
export async function logApplication(
  companyId: number,
  scopeKey: string,
  cycleNumber: number | undefined,
  input: ApplicationInput,
) {
  return appendApplication(uid(), companyId, scopeKey, cycleNumber, input);
}

/** Log an interview round on a company's pipeline cycle (CAR-270). */
export async function logInterviewRound(
  companyId: number,
  scopeKey: string,
  cycleNumber: number | undefined,
  input: InterviewRoundInput,
) {
  return appendInterviewRound(uid(), companyId, scopeKey, cycleNumber, input);
}

/** Set a company target's research fields, creating the target row if absent (CAR-265). */
export async function updateCompanyResearch(
  companyId: number,
  patch: Parameters<typeof updateTargetResearch>[2],
): Promise<{ targetId: number; fields: string[] }> {
  const targetId = await getOrCreateTargetCompany(companyId);
  await updateTargetResearch(uid(), targetId, patch);
  return { targetId, fields: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined) };
}

// ── Interactions ───────────────────────────────────────────────────────

export async function logInteraction(
  contactId: number,
  type: string,
  /** Free text, only meaningful when `type` is 'other' — the
   * interactions_interaction_type_detail_check CHECK rejects it otherwise.
   * Callers pass it through normalizeConversationTypeDetail first. */
  typeDetail: string | null,
  date: string,
  summary: string | null,
): Promise<{ interactionId: number; activated: boolean }> {
  await assertContactOwned(contactId);
  const { data, error } = await db()
    .from("interactions")
    .insert({
      contact_id: contactId,
      interaction_date: date,
      interaction_type: type,
      interaction_type_detail: typeDetail,
      summary,
    })
    .select("id")
    .single();
  if (error) throw error;
  // A manually logged interaction is a real touch — it graduates
  // prospects/bench into the active network (plan 24 tier policy).
  const activated = await activateContactIfDormant(contactId);
  return { interactionId: (data as { id: number }).id, activated };
}

/**
 * Record a conversation that already happened as a CareerVine meeting (the
 * app's "Log conversation"), with its notes and, optionally, its full
 * transcript (CAR-281). Linking a contact is a real touch, so it graduates
 * prospects/bench into the active network, exactly like the app.
 *
 * `meetingDate` is the wall-clock "YYYY-MM-DDTHH:MM" meetings.meeting_date
 * stores (the caller converts from an instant in the user's timezone).
 */
export async function logMeeting(input: {
  contactIds: number[];
  meetingType: string;
  typeDetail: string | null;
  meetingDate: string;
  title: string | null;
  notes: string | null;
  transcript: string | null;
}): Promise<{ meetingId: number; activated: number[] }> {
  const contactIds = [...new Set(input.contactIds)];
  if (contactIds.length === 0) throw new Error("A meeting needs at least one contact");
  for (const id of contactIds) await assertContactOwned(id);
  const meetingId = await insertLoggedMeeting(uid(), { ...input, contactIds });
  const activated: number[] = [];
  for (const id of contactIds) if (await activateContactIfDormant(id)) activated.push(id);
  return { meetingId, activated };
}

/**
 * Save (or replace) a meeting's full transcript, and optionally its notes
 * (CAR-281). Throws when the meeting is not this user's.
 */
export async function saveMeetingTranscript(
  meetingId: number,
  transcript: string,
  notes?: string | null,
): Promise<{ replaced: boolean }> {
  const before = await getOwnedMeetingTranscript(uid(), meetingId);
  if (!before) throw new Error(`No meeting with id ${meetingId}`);
  await updateMeetingTranscript(uid(), meetingId, notes === undefined ? { transcript } : { transcript, notes });
  return { replaced: Boolean(before.transcript) };
}

/** The stored interaction, as an edit reads it before deciding what to write. */
export interface InteractionCore {
  id: number;
  contact_id: number;
  interaction_date: string;
  interaction_type: string;
  interaction_type_detail: string | null;
  summary: string | null;
  is_excluded: boolean;
  email_message_id: number | null;
}

/**
 * Throw unless the interaction belongs to the operating user, returning the
 * row it proved. The scoping itself lives in the shared domain module, so web
 * and MCP read this row the same way (CAR-151).
 */
export async function assertInteractionOwned(interactionId: number): Promise<InteractionCore> {
  const data = await getInteractionForUser(interactionId, uid());
  if (!data) throw new Error(`No interaction with id ${interactionId}`);
  // The contacts embed exists to scope the query, not to be returned.
  const { contacts: _contacts, ...row } = data as unknown as InteractionCore & { contacts: unknown };
  return row;
}

/** Fields `update_interaction` may write (CAR-275). Absent means unchanged. */
export interface InteractionPatch {
  contactId?: number;
  type?: string;
  /** Only meaningful when the EFFECTIVE type is 'other'; normalized below. */
  detail?: string | null;
  date?: string;
  summary?: string | null;
  excluded?: boolean;
}

/**
 * Edit a logged interaction (CAR-275).
 *
 * The ownership read and the write it authorizes are one function on purpose.
 * The update keys on nothing but the primary key, so what makes it safe is
 * that this same invocation just proved the row is the caller's; splitting the
 * two would put the proof and the write at different call sites and leave the
 * scoping gate nothing to check.
 */
export async function editInteraction(
  interactionId: number,
  patch: InteractionPatch,
): Promise<{ previous: InteractionCore; activated: boolean }> {
  const previous = await assertInteractionOwned(interactionId);

  // Asserted rather than trusted: writing an unowned contact_id would move the
  // row out of this user's graph entirely, which no filter downstream catches.
  if (patch.contactId !== undefined) await assertContactOwned(patch.contactId);

  // A row the send path wrote mirrors a real sent message: its type, date and
  // contact are facts about that email, not a classification of it. At CAR-242
  // every interaction in production carried `email`, so this is the row an
  // agent is MOST likely to reach for, not an edge case.
  const systemWritten =
    previous.interaction_type === SYSTEM_INTERACTION_TYPE_EMAIL || previous.email_message_id != null;
  const rewritesTheRecord =
    patch.type !== undefined ||
    patch.detail !== undefined ||
    patch.date !== undefined ||
    patch.contactId !== undefined;
  if (systemWritten && rewritesTheRecord) {
    throw new Error(
      `Interaction ${interactionId} was written by the email send path, so its type, date and contact describe a real sent message and cannot be edited. Its summary can still be changed, and excluded: true drops it from every calculation while leaving it in the record.`,
    );
  }

  const updates: TablesUpdate<"interactions"> = {};
  if (patch.contactId !== undefined) updates.contact_id = patch.contactId;
  if (patch.date !== undefined) updates.interaction_date = patch.date;
  if (patch.summary !== undefined) updates.summary = patch.summary;
  if (patch.excluded !== undefined) updates.is_excluded = patch.excluded;

  // The detail CHECK rejects free text left over from a type the caller
  // switched away from, so recompute the pair against the EFFECTIVE type
  // whenever either half is touched. Switching 'other' -> 'coffee' without
  // mentioning detail therefore CLEARS the stale detail instead of 23514-ing.
  if (patch.type !== undefined || patch.detail !== undefined) {
    const nextType = patch.type ?? previous.interaction_type;
    const nextDetail = patch.detail !== undefined ? patch.detail : previous.interaction_type_detail;
    if (patch.type !== undefined) updates.interaction_type = nextType;
    updates.interaction_type_detail = normalizeConversationTypeDetail(nextType, nextDetail);
  }

  await updateInteractionRow(interactionId, updates);

  // Moving a real touch onto a prospect forms a relationship, exactly as
  // logging one does (plan 24 tier policy). A move to the contact the row
  // already sits on is not a move.
  const activated =
    patch.contactId !== undefined && patch.contactId !== previous.contact_id
      ? await activateContactIfDormant(patch.contactId)
      : false;

  return { previous, activated };
}

// ── Action items ───────────────────────────────────────────────────────

export async function createActionItem(input: {
  title: string;
  description?: string;
  due_at?: string;
  direction?: "my_task" | "waiting_on";
  contactIds: number[];
}): Promise<number> {
  for (const id of input.contactIds) await assertContactOwned(id);
  // Shared insert (payload carries user_id; the junction rows key on the
  // ownership-asserted contact ids above).
  const item = await createActionItemShared(
    {
      user_id: uid(),
      contact_id: input.contactIds[0] ?? null,
      meeting_id: null,
      title: input.title,
      description: input.description ?? null,
      due_at: normalizeDueDate(input.due_at),
      is_completed: false,
      completed_at: null,
      created_at: new Date().toISOString(),
      direction: input.direction ?? "my_task",
      source: "manual",
    },
    input.contactIds,
  );
  return (item as { id: number }).id;
}

export interface ActionItemRow {
  id: number;
  title: string;
  description: string | null;
  due_at: string | null;
  is_completed: boolean;
  completed_at: string | null;
  created_at: string | null;
  direction: string | null;
  snoozed_until: string | null;
  action_item_contacts: Array<{ contact_id: number; contacts: { id: number; name: string } | null }>;
}

export async function listActionItems(opts: {
  due?: "overdue" | "today" | "week" | "all";
  direction?: "my_task" | "waiting_on";
  contactId?: number;
}): Promise<ActionItemRow[]> {
  const now = new Date();
  // Shared fetch (the same pending-items query the web action list runs);
  // the due/direction/contact narrowing below is the MCP tool's aggregation.
  const rows = await getActionItems(uid());
  let items: ActionItemRow[] = (rows ?? []).map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    due_at: r.due_at,
    is_completed: r.is_completed,
    completed_at: r.completed_at,
    created_at: r.created_at,
    direction: r.direction,
    snoozed_until: r.snoozed_until,
    action_item_contacts: r.action_item_contacts ?? [],
  }));

  if (opts.direction) {
    items = items.filter((i) => i.direction === opts.direction);
  }
  if (opts.contactId != null) {
    items = items.filter((i) => i.action_item_contacts.some((c) => c.contact_id === opts.contactId));
  }
  // Due windows compare CALENDAR DATES, not instants (CAR-206). `due_at` is a
  // date stored as midnight UTC, so `new Date(due_at) < startOfToday` was true
  // for everything due TODAY in any process at or west of UTC — every item due
  // today reported as overdue, all day. The `today` and `week` bounds are
  // inclusive upper bounds on the same key, preserving the windows those cases
  // always meant: due today or earlier, and due within the next seven days.
  //
  // Scope, honestly: "today" here is the calendar date of the PROCESS running
  // this, which in production is the Vercel function, i.e. UTC. The operating
  // user's own timezone is not knowable at this surface — nothing stores it —
  // so an operator in Denver still gets UTC-relative windows from these tools
  // even though the web UI gives them local ones. What the fix removes is the
  // basis MISMATCH (an instant compared against a day boundary), which was
  // wrong even when the process clock was UTC. Closing the remaining gap needs
  // a caller-supplied timezone on the tool, which is a contract change.
  const todayKey = todayDateKey(now);
  const endOfWeekKey = shiftDateKey(todayKey, 6);
  switch (opts.due) {
    case "overdue":
      items = items.filter((i) => isDueDateOverdue(i.due_at, now));
      break;
    case "today":
      items = items.filter((i) => isDueDateOnOrBefore(i.due_at, todayKey));
      break;
    case "week":
      items = items.filter((i) => isDueDateOnOrBefore(i.due_at, endOfWeekKey));
      break;
    default:
      break;
  }
  return items;
}

export async function updateActionItem(
  itemId: number,
  patch: {
    complete?: boolean;
    snooze_until?: string;
    due_at?: string | null;
    title?: string;
    description?: string | null;
  },
): Promise<void> {
  const updates: Record<string, unknown> = {};
  if (patch.complete) {
    updates.is_completed = true;
    updates.completed_at = new Date().toISOString();
  }
  if (patch.snooze_until !== undefined) updates.snoozed_until = patch.snooze_until;
  if (patch.due_at !== undefined) updates.due_at = normalizeDueDate(patch.due_at);
  if (patch.title !== undefined) updates.title = patch.title;
  if (patch.description !== undefined) updates.description = patch.description;
  if (Object.keys(updates).length === 0) throw new Error("No updates provided");

  // cas-checked: `updates` is assembled from the patch fields above
  // (is_completed/completed_at/snoozed_until/due_at/title/description) and the
  // filters are `id` and `user_id`, neither of which is written, so this is an
  // ownership-scoped update-and-return rather than a compare-and-set.
  const { data, error } = await db()
    .from("follow_up_action_items")
    .update(updates)
    .eq("id", itemId)
    .eq("user_id", uid())
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) throw new Error(`No action item with id ${itemId}`);
}

// ── Due follow-ups (home-page reach-out list) ──────────────────────────

export interface DueFollowUp {
  id: number;
  name: string;
  industry: string | null;
  follow_up_frequency_days: number;
  last_touch: string | null;
  days_overdue: number;
  never_contacted: boolean;
  no_cadence: boolean;
  has_email: boolean;
}

/** The app's reach-out list (shared derivation), projected to the MCP tool shape. */
export async function listDueFollowUps(): Promise<DueFollowUp[]> {
  const entries = await getDueFollowUps(uid());
  return entries.map((e) => ({
    id: e.id,
    name: e.name,
    industry: e.industry,
    follow_up_frequency_days: e.follow_up_frequency_days,
    last_touch: e.last_touch,
    days_overdue: e.days_overdue,
    never_contacted: e.never_contacted,
    no_cadence: e.no_cadence,
    has_email: e.emails.length > 0,
  }));
}

// ── Network health ─────────────────────────────────────────────────────

export async function getNetworkHealth(neglectedLimit = 15) {
  const userId = uid();

  // Tier counts + last-30-day totals are MCP-specific aggregations; the
  // on-track ratio, neglected list, and streak are the web's own functions.
  const tiers = ["active", "prospect", "bench"] as const;
  const thirtyAgo = new Date(Date.now() - 30 * 86400_000).toISOString();
  const [tierResults, onTrackRes, neglectedRes, streakRes, m30, i30, e30, a30] = await Promise.all([
    Promise.all(
      tiers.map((tier) =>
        db()
          .from("contacts")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .eq("network_status", tier),
      ),
    ),
    getRelationshipsOnTrack(userId),
    getNeglectedContacts(userId),
    getNetworkingStreak(userId),
    db().from("meetings").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("is_excluded", false).gte("meeting_date", thirtyAgo.split("T")[0]),
    db().from("interactions").select("id, contacts!inner(user_id)", { count: "exact", head: true }).eq("contacts.user_id", userId).eq("is_excluded", false).gte("interaction_date", thirtyAgo.split("T")[0]),
    db().from("email_messages").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("direction", "outbound").eq("is_simulated", false).eq("is_excluded", false).gte("date", thirtyAgo),
    db().from("follow_up_action_items").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("is_excluded", false).eq("is_completed", true).gte("completed_at", thirtyAgo),
  ]);
  const tierCounts = {
    active: tierResults[0].count ?? 0,
    prospect: tierResults[1].count ?? 0,
    bench: tierResults[2].count ?? 0,
  };

  return {
    tierCounts,
    onTrack: {
      percentage: onTrackRes.percentage,
      onTrack: onTrackRes.onTrack,
      total: onTrackRes.total,
    },
    streakDays: streakRes.streak,
    // Caller-controlled (CAR-262). A fixed 15 with no parameter and no total
    // read as "these are the neglected contacts" when it meant "here are the
    // worst 15 of however many". Since CAR-281 the list is the whole active
    // network in priority order, and each entry's status says how urgent it is.
    neglectedTotal: neglectedRes.length,
    neglectedContacts: neglectedRes
      .map((n) => ({
        id: n.id,
        name: n.name,
        days_since_touch: n.days_since_touch,
        cadence_days: n.follow_up_frequency_days,
        status: n.status,
        days_until_due: n.days_until_due,
      }))
      .slice(0, neglectedLimit),
    last30Days: {
      meetings: m30.count ?? 0,
      interactions: i30.count ?? 0,
      emailsSent: e30.count ?? 0,
      actionItemsCompleted: a30.count ?? 0,
    },
  };
}

// ── Email cache / scheduling ───────────────────────────────────────────

export async function searchEmailHistory(query: string, contactId?: number, limit = 20) {
  // Strip PostgREST filter-grammar metacharacters (commas, parens, quotes,
  // LIKE wildcards) before interpolating into .or(). An unescaped ")" in the
  // query otherwise closes the .or() group early and breaks the request —
  // sanitizeForPostgrest is the repo's established defense for exactly this.
  const pattern = `%${sanitizeForPostgrest(query)}%`;
  // Per-contact scoping goes through the email_message_contacts junction
  // (CAR-159): the !inner embed both filters and stays out of the payload
  // (stripped below) so the tool's row shape is unchanged.
  const baseColumns = "gmail_message_id, thread_id, subject, snippet, from_address, to_addresses, date, direction, matched_contact_id";
  let q = db()
    .from("email_messages")
    .select(contactId != null ? `${baseColumns}, email_message_contacts!inner(contact_id)` : baseColumns)
    .eq("user_id", uid())
    .eq("is_simulated", false)
    // CAR-260: struck by the user, so it must not ground a generated email.
    .eq("is_excluded", false)
    .or(`subject.ilike.${pattern},snippet.ilike.${pattern}`)
    .order("date", { ascending: false })
    .limit(limit);
  if (contactId != null) q = q.eq("email_message_contacts.contact_id", contactId);
  const { data, error } = await q;
  if (error) throw error;
  // The dynamic select string defeats supabase-js's literal-type parser, so
  // rows come back untyped; the cast matches the base column list above.
  const rows = ((data ?? []) as unknown as Array<Record<string, unknown>>).map((row) => {
    const { email_message_contacts: _links, ...rest } = row;
    return rest;
  });

  // CAR-217: annotate outbound messages whose recipient has since bounced.
  //
  // This exists because searching sent mail is the instinct an agent reaches
  // for to check whether an email "worked", and on its own it answers a
  // different question than the one being asked: the sent copy proves Gmail
  // accepted the message, while the rejection arrives later in a separate
  // thread this search will never surface. Rather than trying to retrain the
  // instinct, make the natural lookup carry the real answer.
  const recipients = new Set<string>();
  for (const row of rows) {
    if (row.direction !== "outbound") continue;
    for (const addr of (row.to_addresses as string[] | null) ?? []) {
      if (addr) recipients.add(addr.toLowerCase().trim());
    }
  }
  if (recipients.size > 0) {
    // Through the shared, user-scoped helper rather than a raw builder here:
    // the MCP raw-query ratchet exists to push exactly this kind of query into
    // src/lib/data, where the scoping is written once. (Note the ratchet counts
    // the literal builder token anywhere in the file, comments included, so do
    // not spell it out in prose here.)
    let bounced = new Map<string, string>();
    try {
      bounced = await getBouncedAddresses(uid(), [...recipients]);
    } catch (err) {
      // error-tolerated: enrichment over rows already fetched. Failing the whole
      // search because the annotation could not be computed would be worse than
      // returning the search without it.
      console.error("[mcp] bounce annotation failed:", err);
    }
    for (const row of rows) {
      if (row.direction !== "outbound") continue;
      const hit = ((row.to_addresses as string[] | null) ?? [])
        .map((a) => bounced.get((a ?? "").toLowerCase().trim()))
        .find(Boolean);
      if (hit) {
        row.delivery = "bounced";
        row.bounced_at = hit;
      }
    }
  }

  return rows;
}

export async function getCachedThreadMessages(threadId: string) {
  const { data, error } = await db()
    .from("email_messages")
    // exclusion-exempt: real threading. resolveReplyHeaders anchors an outbound reply on the last message in the thread, which is a fact about Gmail rather than a derived value.
    .select("gmail_message_id, subject, snippet, from_address, to_addresses, date, direction")
    .eq("user_id", uid())
    .eq("thread_id", threadId)
    .order("date", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function createScheduledEmail(input: {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  bodyHtml: string;
  scheduledSendAt: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  contactName?: string;
  matchedContactId?: number | null;
}): Promise<number> {
  const row = await insertScheduledEmail(db(), uid(), input);
  return (row as { id: number }).id;
}

/**
 * Insert an app-side draft (email_drafts). The free-tier fallback for
 * create_email_draft, which cannot call Gmail's drafts.create (no gmail.modify).
 * Same shared insert as POST /api/gmail/drafts. Returns the new draft id.
 */
export async function createAppDraft(input: {
  to: string;
  subject: string;
  bodyHtml: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  contactName?: string;
}): Promise<number> {
  const row = await insertEmailDraft(db(), uid(), input);
  return (row as { id: number }).id;
}

export async function listScheduled() {
  const [scheduledRes, followUpsRes] = await Promise.all([
    db()
      .from("scheduled_emails")
      .select("id, recipient_email, subject, scheduled_send_at, thread_id, contact_name, matched_contact_id")
      .eq("user_id", uid())
      .eq("status", "pending")
      .order("scheduled_send_at", { ascending: true }),
    db()
      .from("email_follow_ups")
      .select("id, recipient_email, contact_name, original_subject, original_sent_at, thread_id, email_follow_up_messages(id, sequence_number, subject, status, scheduled_send_at)")
      .eq("user_id", uid())
      .eq("status", "active")
      .order("created_at", { ascending: false }),
  ]);
  if (scheduledRes.error) throw scheduledRes.error;
  if (followUpsRes.error) throw followUpsRes.error;

  const followUps = (followUpsRes.data ?? []).map((fu) => {
    const pending = (fu.email_follow_up_messages ?? [])
      // Open steps: pending auto-send or awaiting the user's confirm (CAR-102).
      .filter((m: { status: string }) => m.status === "pending" || m.status === "awaiting_review")
      .sort((a: { scheduled_send_at: string }, b: { scheduled_send_at: string }) =>
        a.scheduled_send_at.localeCompare(b.scheduled_send_at));
    return {
      follow_up_id: fu.id,
      recipient_email: fu.recipient_email,
      contact_name: fu.contact_name,
      original_subject: fu.original_subject,
      thread_id: fu.thread_id,
      pending_messages: pending.length,
      next_send_at: pending[0]?.scheduled_send_at ?? null,
      // The steps themselves (CAR-262). These rows were already fetched and then
      // collapsed to the count above, which left an agent unable to answer the
      // one question that matters before a send goes out on the user's behalf:
      // what is it going to say, and when. It also made `reschedule_follow_up`
      // unusable in practice, since that tool takes a `sequence_number` no tool
      // ever revealed.
      //
      // Bodies are deliberately NOT included: they are large, and every caller
      // that needs one is editing a specific step it can now identify.
      steps: pending.map((m: {
        id: number;
        sequence_number: number;
        subject: string | null;
        status: string;
        scheduled_send_at: string;
      }) => ({
        follow_up_message_id: m.id,
        sequence_number: m.sequence_number,
        subject: m.subject,
        status: m.status,
        scheduled_send_at: m.scheduled_send_at,
      })),
    };
  });

  return { scheduledEmails: scheduledRes.data ?? [], followUpSequences: followUps };
}

export async function cancelScheduledEmail(scheduledEmailId: number): Promise<void> {
  // Shared CAS + linked follow-up teardown — the same cascade the web DELETE
  // route runs (CAR-136/CAR-151). Cancels pending AND failed rows, matching
  // the web behavior.
  const cancelled = await cancelScheduledEmailCascade(db(), uid(), scheduledEmailId);
  if (!cancelled) {
    throw new Error(`No cancellable scheduled email with id ${scheduledEmailId} — it may already be sending or sent`);
  }
}

export async function cancelFollowUpSequence(followUpId: number): Promise<void> {
  // Shared active-only cascade — the same teardown the web DELETE routes run
  // (CAR-151): parent CAS first (count-based, rule 17), then every unresolved
  // message.
  const cancelled = await cancelFollowUpSequenceCascade(db(), uid(), followUpId);
  if (!cancelled) {
    throw new Error(`No active follow-up sequence with id ${followUpId}`);
  }
}

/**
 * Move an active sequence's unresolved steps to `sendTime`, keeping each step's
 * calendar date (CAR-230). Time of day is LOCAL to the user's resolved zone,
 * same resolver the create path uses.
 *
 * `sendTime` is a single `HH:MM` for every step, or a map keyed by
 * `sequence_number` to give steps different times (CAR-232). A step the map
 * omits keeps its current clock; see the cascade's header for why.
 */
export async function rescheduleFollowUpSequence(
  followUpId: number,
  sendTime: string | ReadonlyMap<number, string>,
): Promise<RescheduledFollowUpStep[]> {
  const steps = await rescheduleFollowUpSequenceCascade(
    db(),
    uid(),
    followUpId,
    sendTime,
    await getUserTimeZone(),
  );
  if (steps === null) {
    throw new Error(`No active follow-up sequence with id ${followUpId}`);
  }
  return steps;
}

/** Locate the original outbound message a follow-up sequence hangs off. */
export async function findOriginalOutbound(ref: { threadId?: string; messageId?: string }) {
  let q = db()
    .from("email_messages")
    // exclusion-exempt: real threading. findOriginalOutbound anchors a follow-up sequence on the message actually sent.
    .select("gmail_message_id, thread_id, subject, date, to_addresses")
    .eq("user_id", uid())
    .eq("direction", "outbound")
    .eq("is_simulated", false)
    .order("date", { ascending: true })
    .limit(1);
  if (ref.messageId) q = q.eq("gmail_message_id", ref.messageId);
  else if (ref.threadId) q = q.eq("thread_id", ref.threadId);
  else throw new Error("Provide thread_id or original_message_id");
  const { data, error } = await q;
  if (error) throw error;
  const row = data?.[0];
  if (!row) throw new Error("No cached outbound message found for that thread/message — sync Gmail first or pass a different id");
  return row as { gmail_message_id: string; thread_id: string | null; subject: string | null; date: string | null; to_addresses: string[] | null };
}

/**
 * The caller's IANA timezone, for scheduling follow-up steps at a local hour.
 *
 * Lives here rather than inline in the tool because MCP tools must not take the
 * raw client (CAR-151): every read goes through a uid()-scoped helper so the
 * db-scoping gate can see it.
 */
export async function getUserTimeZone(): Promise<string> {
  return resolveUserTimeZone(db(), uid());
}

/**
 * Fetch a scheduled email that a follow-up sequence may still be anchored to
 * (CAR-214). Only a row that is this user's AND still pending qualifies: a
 * sent one already has a real thread (use the thread anchor instead), and a
 * cancelled/failed one will never produce the thread the sequence replies
 * into.
 */
export async function getPendingScheduledEmail(scheduledEmailId: number) {
  const row = await getScheduledEmailForFollowUps(db(), uid(), scheduledEmailId);
  if (!row) throw new Error(`No scheduled email with id ${scheduledEmailId}`);
  if (row.status !== ScheduledEmailStatus.Pending) {
    throw new Error(
      `Scheduled email ${scheduledEmailId} is '${row.status}', not pending — follow-ups can only be attached to an email that has yet to send`,
    );
  }
  return row;
}

/**
 * Refuse a second sequence on the same scheduled email (CAR-214). Without
 * this, a retried call silently stacks sequences that all fire once the
 * opening email sends, and the contact gets every nudge twice.
 */
export async function assertNoActiveSequenceForScheduledEmail(scheduledEmailId: number): Promise<void> {
  const existing = await findActiveSequenceForScheduledEmail(db(), uid(), scheduledEmailId);
  if (existing != null) {
    throw new Error(
      `Scheduled email ${scheduledEmailId} already has an active follow-up sequence (id ${existing}) — cancel it first with cancel_scheduled, or edit it in the app`,
    );
  }
}

export async function insertFollowUpSequence(input: {
  /** Null until the anchoring scheduled email actually sends (CAR-214). */
  originalGmailMessageId: string | null;
  threadId: string | null;
  recipientEmail: string;
  contactName: string | null;
  originalSubject: string | null;
  originalSentAt: string;
  contactId?: number | null;
  scheduledEmailId?: number | null;
  messageRows: Array<TablesInsert<"email_follow_up_messages">>;
}): Promise<number> {
  // Shared parent+messages insert (with parent rollback on message failure) —
  // the same rows the web follow-up creation routes write (CAR-151).
  return insertFollowUpSequenceRows(
    db(),
    uid(),
    {
      originalGmailMessageId: input.originalGmailMessageId,
      threadId: input.threadId,
      recipientEmail: input.recipientEmail,
      contactName: input.contactName,
      originalSubject: input.originalSubject,
      originalSentAt: input.originalSentAt,
      // Without this an MCP-created sequence is invisible to the contact
      // detail page, whose follow-up list filters on contact_id (CAR-214).
      contactId: input.contactId ?? null,
      scheduledEmailId: input.scheduledEmailId ?? null,
    },
    input.messageRows,
  );
}

// ── Dossier data bundle ────────────────────────────────────────────────

export interface DossierBundle {
  contact: Record<string, unknown>;
  interactions: Array<Record<string, unknown>>;
  interactionsTotal: number;
  meetings: Array<Record<string, unknown>>;
  meetingsTotal: number;
  emails: Array<Record<string, unknown>>;
  emailsTotal: number;
  openActionItems: Array<Record<string, unknown>>;
  completedActionItems: Array<Record<string, unknown>>;
  scheduledEmails: Array<Record<string, unknown>>;
  activeFollowUps: Array<Record<string, unknown>>;
}

/**
 * The ACCOUNT HOLDER's school (CAR-213), for the dossier's viewer-scoped alum
 * flag. Reads public.users, which is canonical — never the user_metadata
 * mirror, which is user-writable.
 */
export async function getViewerSchool(userId: string): Promise<string | null> {
  ensureClient();
  return getUserSchool(userId);
}

export async function getDossierBundle(
  contactId: number,
  depth: "recent" | "full",
  /** CAR-275: surface interactions the user struck. Off by default — this
   * bundle grounds generated outreach, and a struck row must not feed it. */
  includeRemoved = false,
): Promise<DossierBundle> {
  const limit = depth === "full" ? 1000 : 10;

  const contact = await getContactFull(contactId);
  const emailAddresses = ((contact as { contact_emails?: Array<{ email: string | null }> }).contact_emails ?? [])
    .map((e) => e.email)
    .filter(Boolean) as string[];

  // The exclusion filter is always PRESENT on both interaction legs; what
  // `include_removed` changes is the set of values it admits. Making the flag
  // pick a value rather than decide whether to filter at all keeps the guard
  // visible in the chain, and keeps the default (`is_excluded IN (false)`)
  // identical to the `= false` it replaces. Only interactions are widened:
  // meetings, emails and action items still filter unconditionally, because
  // this flag is scoped to the one record type update_interaction can restore.
  const visibleExclusion = includeRemoved ? [true, false] : [false];

  const [
    interactionsRes,
    interactionsCountRes,
    meetingsRes,
    meetingsCountRes,
    emailsRes,
    emailsCountRes,
    actionItemsRes,
    completedRes,
    scheduledRes,
    followUpsRes,
  ] = await Promise.all([
    db()
      .from("interactions")
      .select("id, interaction_date, interaction_type, interaction_type_detail, summary, is_excluded")
      .eq("contact_id", contactId)
      .in("is_excluded", visibleExclusion)
      .order("interaction_date", { ascending: false })
      .limit(limit),
    db()
      .from("interactions")
      .select("id", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .in("is_excluded", visibleExclusion),
    // private_notes and user_id are deliberately NOT selected — this bundle
    // feeds the email-grounding dossier the model reads before drafting, and
    // private reminders must not bleed into generated outreach.
    db()
      .from("meeting_contacts")
      .select("meetings!inner(id, meeting_date, meeting_type, meeting_type_detail, title, notes)")
      .eq("contact_id", contactId)
      .eq("meetings.user_id", uid())
      .eq("meetings.is_excluded", false),
    db()
      .from("meeting_contacts")
      .select("contact_id, meetings!inner(user_id)", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .eq("meetings.is_excluded", false)
      .eq("meetings.user_id", uid()),
    // Junction-scoped (CAR-159), mirroring the meeting_contacts legs above:
    // shared threads appear in every linked contact's dossier. The !inner
    // embed is a filter artifact and is stripped before the bundle returns.
    db()
      .from("email_messages")
      .select("gmail_message_id, thread_id, subject, snippet, date, direction, email_message_contacts!inner(contact_id)")
      .eq("user_id", uid())
      .eq("email_message_contacts.contact_id", contactId)
      .eq("is_simulated", false)
      .eq("is_excluded", false)
      .order("date", { ascending: false })
      .limit(limit),
    db()
      .from("email_message_contacts")
      .select("contact_id, email_messages!inner(user_id, is_simulated)", { count: "exact", head: true })
      .eq("contact_id", contactId)
      .eq("email_messages.user_id", uid())
      .eq("email_messages.is_simulated", false)
      .eq("email_messages.is_excluded", false),
    db()
      .from("action_item_contacts")
      // Defense-in-depth: scope the embedded action item to this user. action_item_contacts
      // has no user_id, so keying only on the owned contact_id would let a bad junction row
      // surface another user's action item inside the dossier the model reads before drafting
      // outreach (same shape as the CAR-133 calendar-link defense above). The inner join drops it.
      .select("follow_up_action_items!inner(id, title, description, due_at, is_completed, completed_at, direction, snoozed_until, user_id)")
      .eq("contact_id", contactId)
      .eq("follow_up_action_items.user_id", uid())
      .eq("follow_up_action_items.is_excluded", false),
    db()
      .from("action_item_contacts")
      .select("follow_up_action_items!inner(id, title, completed_at, is_completed, user_id)")
      .eq("contact_id", contactId)
      .eq("follow_up_action_items.user_id", uid())
      .eq("follow_up_action_items.is_excluded", false),
    db()
      .from("scheduled_emails")
      .select("id, subject, scheduled_send_at, recipient_email")
      .eq("user_id", uid())
      .eq("matched_contact_id", contactId)
      .eq("status", "pending"),
    emailAddresses.length > 0
      ? db()
          .from("email_follow_ups")
          .select("id, recipient_email, original_subject, thread_id, email_follow_up_messages(sequence_number, status, scheduled_send_at, subject)")
          .eq("user_id", uid())
          .eq("status", "active")
          .in("recipient_email", emailAddresses)
      : Promise.resolve({ data: [], error: null } as { data: never[]; error: null }),
  ]);

  // user_id is selected only so the embed can be scoped (see the queries
  // above); strip it here so the dossier payload the model reads stays exactly
  // what it was — this bundle feeds generated outreach, and every field in it
  // is a field the model can quote.
  const stripUserId = <T extends { user_id?: unknown }>(i: T) => {
    const { user_id: _user_id, ...rest } = i;
    return rest;
  };
  const openActionItems = (actionItemsRes.data ?? [])
    .map((r) => r.follow_up_action_items)
    .filter((i): i is NonNullable<typeof i> => i != null && !i.is_completed)
    .map(stripUserId);
  const completedActionItems = (completedRes.data ?? [])
    .map((r) => r.follow_up_action_items)
    .filter((i): i is NonNullable<typeof i> => i != null && Boolean(i.is_completed))
    .sort((a, b) => String(b.completed_at ?? "").localeCompare(String(a.completed_at ?? "")))
    .slice(0, depth === "full" ? 1000 : 5)
    .map(stripUserId);

  const meetings = (meetingsRes.data ?? [])
    .map((r) => r.meetings)
    .filter(Boolean)
    .sort((a, b) => String(b.meeting_date ?? "").localeCompare(String(a.meeting_date ?? "")))
    .slice(0, limit);

  return {
    contact: contact as Record<string, unknown>,
    interactions: (interactionsRes.data ?? []) as Array<Record<string, unknown>>,
    interactionsTotal: interactionsCountRes.count ?? 0,
    meetings,
    meetingsTotal: meetingsCountRes.count ?? 0,
    emails: ((emailsRes.data ?? []) as Array<Record<string, unknown>>).map(
      ({ email_message_contacts: _links, ...rest }) => rest
    ),
    emailsTotal: emailsCountRes.count ?? 0,
    openActionItems,
    completedActionItems,
    scheduledEmails: (scheduledRes.data ?? []) as Array<Record<string, unknown>>,
    activeFollowUps: (followUpsRes.data ?? []) as Array<Record<string, unknown>>,
  };
}

// ── Calendar ───────────────────────────────────────────────────────────

export async function listCalendarEvents(timeMin: string, timeMax: string) {
  const { data, error } = await db()
    .from("calendar_events")
    .select("id, google_event_id, title, description, start_at, end_at, all_day, meet_link, zoom_link, status, attendees, contact_id")
    .eq("user_id", uid())
    .gte("start_at", timeMin)
    .lt("start_at", timeMax)
    .neq("status", "cancelled")
    // CAR-260: struck by the user, so it is not a meeting any more.
    .eq("is_excluded", false)
    .order("start_at", { ascending: true });
  if (error) throw error;
  const events = data ?? [];

  // Attendee → contact matching via the shared email lookup (paginated,
  // user-scoped); projected down to {id, name} to keep the tool shape stable.
  const emailLookup = await getContactEmailLookup(uid());
  const byEmail = new Map<string, { id: number; name: string }>();
  for (const [email, contact] of emailLookup) {
    byEmail.set(email, { id: contact.id, name: contact.name });
  }

  const eventIds = events.map((e) => e.id);
  const linkRows = await chunked(eventIds, async (chunk) => {
    const { data: links } = await db()
      .from("calendar_event_contacts")
      // Defense-in-depth: scope the linked contact to this user. calendar_event_contacts
      // has no user_id, so an unscoped embed would surface a foreign contact's name if a
      // bad link ever landed here (CAR-133 / R2.1). The inner join drops any such link.
      .select("calendar_event_id, contact_id, contacts!inner(id, name, user_id)")
      .eq("contacts.user_id", uid())
      .in("calendar_event_id", chunk);
    return links ?? [];
  });
  const linksByEvent = new Map<number, Array<{ id: number; name: string }>>();
  for (const l of linkRows) {
    if (!l.contacts) continue;
    const list = linksByEvent.get(l.calendar_event_id) ?? [];
    // Project away the user_id the inner join required, so both match sources
    // (link rows and attendee lookup) contribute the same {id, name} shape.
    list.push({ id: l.contacts.id, name: l.contacts.name });
    linksByEvent.set(l.calendar_event_id, list);
  }

  return events.map((e) => {
    const matched = new Map<number, { id: number; name: string }>();
    for (const c of linksByEvent.get(e.id) ?? []) matched.set(c.id, c);
    for (const a of parseCalendarAttendees(e.attendees)) {
      const hit = a.email ? byEmail.get(a.email.toLowerCase()) : undefined;
      if (hit) matched.set(hit.id, hit);
    }
    return { ...e, matched_contacts: [...matched.values()] };
  });
}

export async function cacheCalendarEvent(input: {
  googleEventId: string;
  title: string;
  description: string | null;
  startAt: string;
  endAt: string;
  meetLink: string | null;
  attendeeEmails: string[];
  contactId: number;
}): Promise<void> {
  // Ownership assertion for the contact link below (calendar_event_contacts
  // has no user_id column) — don't trust the caller chain.
  await assertContactOwned(input.contactId);
  const { data, error } = await db()
    .from("calendar_events")
    .insert({
      user_id: uid(),
      google_event_id: input.googleEventId,
      calendar_id: "primary",
      title: input.title,
      description: input.description,
      start_at: new Date(input.startAt).toISOString(),
      end_at: new Date(input.endAt).toISOString(),
      all_day: false,
      location: null,
      meet_link: input.meetLink,
      zoom_link: null,
      status: "confirmed",
      attendees: input.attendeeEmails.map((email) => ({ email, name: email, responseStatus: "needsAction" })),
      is_private: null,
      recurring_event_id: null,
      contact_id: input.contactId,
      meeting_id: null,
      source_gmail_thread_id: null,
      source_gmail_message_id: null,
    })
    .select("id")
    .single();
  if (error) throw error;
  const eventRowId = (data as { id: number }).id;
  const { error: linkErr } = await db()
    .from("calendar_event_contacts")
    .insert({ calendar_event_id: eventRowId, contact_id: input.contactId });
  if (linkErr) throw linkErr;
}

// ── Companies ──────────────────────────────────────────────────────────

/** Resolve a company by id or name (name search is user-graph agnostic; ambiguity throws). */
export async function resolveCompanyId(ref: { company_id?: number; name?: string }): Promise<number> {
  // `companies` is global and carries no per-user state, so every resolution
  // below searches a table that cannot know the caller deleted something. This
  // is what turns the user's tombstones back into a scoping predicate for the
  // MCP surface, which runs service-role where RLS would not (CAR-271).
  const deleted = await deletedCompanyIds(uid());
  if (ref.company_id != null) {
    const { data } = await db().from("companies").select("id").eq("id", ref.company_id).maybeSingle();
    if (!data) throw new Error(`No company with id ${ref.company_id}`);
    // Same message as a company that does not exist. The company row is global
    // and still very much there, but for this user it is gone, and saying so any
    // other way would leak that another tenant has it.
    if (deleted.has(ref.company_id)) throw new Error(`No company with id ${ref.company_id}`);
    return ref.company_id;
  }
  const name = ref.name?.trim();
  if (!name) throw new Error("Provide company_id or name");
  const notDeleted = (rows: Array<{ id: number; name: string }> | null | undefined) =>
    (rows ?? []).filter((c) => !deleted.has(c.id));
  const { data: exactRaw } = await db()
    .from("companies")
    .select("id, name")
    .ilike("name", escapeIlike(name))
    .limit(10);
  const exact = notDeleted(exactRaw as Array<{ id: number; name: string }> | null);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) throw companyAmbiguity(name, exact);
  const { data: fuzzyRaw } = await db()
    .from("companies")
    .select("id, name")
    .ilike("name", `%${escapeIlike(name)}%`)
    .limit(10);
  const fuzzy = notDeleted(fuzzyRaw as Array<{ id: number; name: string }> | null);
  if (fuzzy.length === 1) return fuzzy[0].id;
  if (fuzzy.length > 1) throw companyAmbiguity(name, fuzzy);
  throw new Error(`No company matches "${name}"`);
}

function companyAmbiguity(name: string, candidates: Array<{ id: number; name: string }>): Error {
  const list = candidates.map((c) => `  - ${c.name} (id ${c.id})`).join("\n");
  return new Error(`"${name}" matches ${candidates.length} companies — retry with company_id:\n${list}`);
}

export async function getOrCreateTargetCompany(
  companyId: number,
  locationId: number | null = null,
): Promise<number> {
  let lookup = db()
    .from("target_companies")
    .select("id, is_deleted")
    .eq("user_id", uid())
    .eq("company_id", companyId);
  lookup = locationId == null ? lookup.is("location_id", null) : lookup.eq("location_id", locationId);
  const { data } = await lookup.maybeSingle();
  // The tombstone IS a target row, so the lookup finds it and would hand back an
  // id that every caller then writes intel and stage changes onto (CAR-271).
  // Every tool path reaches here through resolveCompanyId, which already
  // refuses; this is the second lock, on the function that would otherwise be
  // the one to quietly resurrect a deleted company. Read from the projection, so
  // it costs no extra query.
  if ((data as { is_deleted?: boolean } | null)?.is_deleted) {
    throw new Error(`No company with id ${companyId}`);
  }
  if (data) return (data as { id: number }).id;
  const { data: created, error } = await db()
    .from("target_companies")
    .insert({
      user_id: uid(),
      company_id: companyId,
      location_id: locationId,
      priority_score: null,
      program_name: null,
      app_window_text: null,
      next_app_date: null,
    })
    .select("id")
    .single();
  if (error) throw error;
  return (created as { id: number }).id;
}

export async function addTargetCompanyNote(targetCompanyId: number, note: string, locationId: number | null): Promise<void> {
  // Ownership assertion: target_company_notes has no user_id column, so the
  // parent target row must be verified as the operating user's first.
  const { data: target, error: targetErr } = await db()
    .from("target_companies")
    .select("id")
    .eq("id", targetCompanyId)
    .eq("user_id", uid())
    // No intel onto a company the user deleted (CAR-271). Folded into the
    // ownership predicate so the existing not-found error covers both cases.
    .eq("is_deleted", false)
    .maybeSingle();
  if (targetErr) throw targetErr;
  if (!target) throw new Error(`No target company with id ${targetCompanyId}`);

  const { error } = await db()
    .from("target_company_notes")
    .insert({ target_company_id: targetCompanyId, note, location_id: locationId });
  if (error) throw error;
}

/** Company display name (companies is a global, cross-user table). */
export async function getCompanyName(companyId: number): Promise<string | null> {
  const { data, error } = await db()
    .from("companies")
    .select("name")
    .eq("id", companyId)
    .maybeSingle();
  if (error) throw error;
  return (data as { name: string } | null)?.name ?? null;
}
