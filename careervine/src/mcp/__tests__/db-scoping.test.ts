/**
 * The MCP scoping gate (CAR-151, retires audit finding F10).
 *
 * The MCP data layer runs with the service-role key (RLS bypassed), so every
 * query it can reach MUST hand-scope to the operating user. This suite is
 * table-driven:
 *
 *  1. Every value export of src/mcp/lib/db.ts and of every src/lib/data
 *     module has a classification entry. A NEW export without an entry fails
 *     (export enumeration), and a stale entry without an export fails too.
 *  2. Every MCP-consumable entry is driven through a recording query-builder
 *     client wired via the REAL injection path (initDb -> setDataClient /
 *     setCompanyQueriesClient), and every recorded operation must carry
 *     .eq(user_id) / an embedded *.user_id filter backed by an !inner embed /
 *     a user_id payload, hit a justified global table, or key exclusively on
 *     ids the same invocation PROVED it owns (a scoped read that returned the
 *     row, or a scoped mutation that matched it).
 *  3. Classifications marked web-only are enforced mechanically: no file
 *     under src/mcp may import them (fs scan, route-auth-inventory style).
 *
 * What this gate does and does not guarantee — read before trusting it.
 * It IS a regression detector for the scoping of the code paths it drives:
 * removing a user_id filter, or dropping an !inner from an embed that a
 * user_id filter depends on, fails the corresponding drive. It is NOT a proof
 * of tenant isolation. Its reach is bounded by three things, each of which has
 * bitten before (see the CAR-151 deep review, which found the original version
 * green under 7 of 8 hand-injected scoping regressions):
 *   - a function is only checked through the fixtures its drive supplies, so a
 *     code path the fixture never exercises is unverified (mcp-covered entries
 *     therefore declare `touches`, and the reachability tests demand a query on
 *     that table whose call stack originates in the covered function itself —
 *     a declarative-only coveredBy claim fails, CAR-177/F10);
 *   - `context` entries are not driven at all, so that classification is
 *     separately guarded against smuggling in queries;
 *   - the import closure is a source scan, not a call graph.
 * Extend the table when you add a surface; do not assume silence means safety.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import fg from "fast-glob";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mockServiceClientModule } from "../../__tests__/helpers/mock-supabase";
import { mockAnalyticsServerModule } from "../../__tests__/helpers/mock-analytics";
import {
  assertAllScoped,
  createRecordingClient,
  GLOBAL_TABLES,
  queryOriginatesFrom,
  type OwnershipSpec,
  type RecordedQuery,
  type RouteCtx,
} from "./helpers/recording-client";

const state = vi.hoisted(() => ({
  recorded: [] as unknown[],
  route: (() => undefined) as (q: unknown) => unknown,
  nextId: 100,
}));

vi.mock("@/lib/supabase/service-client", () =>
  mockServiceClientModule(() => createRecordingClient(state as Parameters<typeof createRecordingClient>[0])),
);

// Analytics manage their own service client and swallow errors; keep them
// out of the recording so drive assertions cover only data-layer queries.
vi.mock("@/lib/analytics/server", () =>
  mockAnalyticsServerModule({ trackServer: async () => {}, checkContactMilestone: async () => {} }),
);

import * as db from "@/mcp/lib/db";
import { ensureCompanyTargets, getContactStages, getCompanies, getCompanyDetail } from "@/lib/company-queries";
import { getNeglectedContacts, getRelationshipsOnTrack } from "@/lib/data/follow-ups";
import { deriveDueFollowUps } from "@/lib/rules/due-follow-ups";
import { getNetworkingStreak as getStreakShared } from "@/lib/data/home";
import { getUserSchool } from "@/lib/data/users";

const USER = "user-1";

// ── Shared fixtures ────────────────────────────────────────────────────

const CONTACT_CORE = { id: 5, name: "Jane", network_status: "prospect", stage_override: null };
// The embedded `contacts` rides along because assertInteractionOwned scopes
// through it — `interactions` has no user_id of its own.
const INTERACTION_CORE = {
  id: 41,
  contact_id: 5,
  interaction_date: "2026-07-01T00:00:00.000Z",
  interaction_type: "coffee",
  interaction_type_detail: null,
  summary: "caught up",
  is_excluded: false,
  email_message_id: null,
  contacts: { user_id: USER },
};
const CONTACT_FULL = {
  id: 9,
  user_id: USER,
  name: "Jane",
  locations: null,
  contact_emails: [{ email: "jane@x.com" }],
  contact_phones: [],
  contact_companies: [],
  contact_schools: [],
  contact_tags: [],
};
const ACTIVE_CONTACT = {
  id: 5,
  name: "Jane",
  industry: null,
  follow_up_frequency_days: 7,
  photo_url: null,
  created_at: "2026-01-01T00:00:00.000Z",
  first_outreach_skipped: false,
  reach_out_snoozed_until: null,
  network_status: "active",
  contact_emails: [{ email: "jane@x.com" }],
};

// ── Classification table ───────────────────────────────────────────────

type Kind =
  | "context"      // client wiring / uid plumbing / pure helper — no queries of its own
  | "scoped"       // driven; every query directly user-scoped (or global table)
  | "ownership"    // driven; child operations covered by an in-invocation ownership assertion
  | "global"       // touches only justified cross-user tables
  | "mcp-covered"  // shared function whose scoping is asserted through a driven db.ts entry
  | "web-only";    // browser/RLS surface — MUST NOT be imported by src/mcp

interface Entry {
  kind: Kind;
  /** For driven kinds: run the function against the recorder. */
  drive?: () => Promise<unknown>;
  /** Fixture router for the drive. Return undefined for defaults. */
  route?: (q: RouteCtx) => unknown | undefined;
  ownership?: OwnershipSpec;
  /** For mcp-covered: the driven db.ts entry that exercises it. */
  coveredBy?: string;
  /**
   * For a RE-EXPORTED name: the module that actually defines the function
   * (e.g. contacts.ts re-exports findOrCreateLocation from ./locations).
   * Provenance frames carry the defining file, so the reachability check
   * matches against this instead of the re-exporting module's path.
   */
  definedIn?: string;
  /**
   * For mcp-covered: a table this function queries. The coveredBy drive must
   * actually hit it, which is what makes coverage real rather than aspirational
   * — several of these are reached only because the createContactFull fixture
   * happens to supply phones/company/school/location, and trimming one line
   * from that literal silently un-covered a function before (CAR-151 review).
   */
  touches?: string;
  /** For global: justification. */
  why?: string;
}

const DB_TABLE: Record<string, Entry> = {
  initDb: { kind: "context" },
  db: { kind: "context" },
  uid: { kind: "context" },

  resolveContact: {
    kind: "scoped",
    drive: async () => {
      await db.resolveContact({ contact_id: 5 });
      await db.resolveContact({ name: "Jane" });
    },
    route: (q) => {
      if (q.table === "contacts" && q.resolution === "maybeSingle") return CONTACT_CORE;
      if (q.table === "contacts") return [CONTACT_CORE];
      return undefined;
    },
  },
  assertContactOwned: {
    kind: "scoped",
    drive: () => db.assertContactOwned(5),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  getContactFull: {
    kind: "scoped",
    drive: () => db.getContactFull(9),
    route: (q) => (q.table === "contacts" && q.resolution === "single" ? CONTACT_FULL : undefined),
  },
  fetchSearchRows: {
    kind: "scoped",
    drive: () => db.fetchSearchRows(),
  },
  buildLastTouchMap: {
    kind: "scoped",
    drive: () => db.buildLastTouchMap([1, 2]),
  },
  createContactFull: {
    kind: "ownership",
    drive: () =>
      db.createContactFull({
        name: "Jane",
        emails: ["Jane@X.com"],
        phones: [{ phone: "555" }],
        company: { name: "Acme", title: "PM" },
        school: { name: "BYU" },
        location: { city: "Provo", state: "UT", country: "United States" },
      }),
  },
  appendNote: {
    kind: "ownership",
    drive: () => db.appendNote(5, "note"),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
    ownership: { allowedRpcs: ["append_contact_note"] },
  },
  tagContact: {
    kind: "ownership",
    drive: () => db.tagContact(5, ["VIP"]),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  // CAR-265 writes. Each proves ownership first (assertContactOwned / a scoped
  // target read), which is what lets the follow-up write key on that id.
  untagContact: {
    kind: "ownership",
    drive: () => db.untagContact(5, ["VIP"]),
    route: (q) =>
      q.table === "contacts" && q.resolution === "maybeSingle"
        ? CONTACT_CORE
        : q.table === "tags"
          ? [{ id: 77, name: "VIP" }]
          : undefined,
  },
  updateContactFields: {
    kind: "ownership",
    drive: () => db.updateContactFields(5, { industry: "SaaS" }),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  addContactEmail: {
    kind: "ownership",
    drive: () => db.addContactEmail(5, "a@b.com", { isPrimary: true }),
    route: (q) =>
      q.table === "contacts" && q.resolution === "maybeSingle"
        ? CONTACT_CORE
        : q.table === "contact_emails" && q.op === "select"
          ? [{ id: 31, email: "old@b.com", is_primary: true }]
          : undefined,
  },
  addContactPhone: {
    kind: "ownership",
    drive: () => db.addContactPhone(5, "555-0100", { isPrimary: true }),
    route: (q) =>
      q.table === "contacts" && q.resolution === "maybeSingle"
        ? CONTACT_CORE
        : q.table === "contact_phones" && q.op === "select"
          ? [{ id: 41, is_primary: true }]
          : undefined,
  },
  deferFollowUp: {
    kind: "ownership",
    // BOTH branches in one drive: the tool routes to snoozeContact or
    // skipContactFirstOutreach depending on its arguments, and each is a
    // separate shared export needing its own provenance. A single-branch drive
    // would leave the other one classified but never exercised.
    drive: async () => {
      await db.deferFollowUp(5, { until: "2026-09-01T00:00:00.000Z" });
      await db.deferFollowUp(5, { skipFirstOutreach: true });
    },
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  setCompanyStageForCompany: {
    kind: "ownership",
    drive: () => db.setCompanyStageForCompany(9, "applied"),
    route: (q) =>
      q.table === "target_companies" && q.op === "select"
        ? { id: 21, active_cycle: 1, status: "researching" }
        : undefined,
  },
  // CAR-270 pipeline. The reader's root target_companies select is scoped to
  // uid(); everything under it keys on ids that read produced. The two writers
  // reach save_pipeline_cycle, an RPC with NO ownership check of its own, so the
  // target id they hand it must be one the same invocation already proved.
  getCompanyPipeline: {
    kind: "ownership",
    drive: () => db.getCompanyPipeline(9),
    route: (q) =>
      q.table === "target_companies" && q.op === "select"
        ? [{ id: 21, location_id: null, is_targeted: true, active_cycle: 1, status: "applied" }]
        : q.table === "pipeline_cycles"
          ? [{ id: 31, target_company_id: 21, cycle_number: 1, selected_stage: "applied", declined_next_cycle: false }]
          : undefined,
  },
  logApplication: {
    kind: "ownership",
    drive: () => db.logApplication(9, "all", undefined, { jobTitle: "APM" }),
    route: (q) =>
      q.table === "target_companies" && q.op === "select"
        ? [{ id: 21, location_id: null, is_targeted: true, active_cycle: 1, status: "applied" }]
        : q.table === "pipeline_cycles"
          ? [{ id: 31, target_company_id: 21, cycle_number: 1, selected_stage: "applied", declined_next_cycle: false }]
          : undefined,
    ownership: { allowedRpcs: ["save_pipeline_cycle"] },
  },
  logInterviewRound: {
    kind: "ownership",
    drive: () => db.logInterviewRound(9, "all", undefined, { interviewer: "Ada" }),
    route: (q) =>
      q.table === "target_companies" && q.op === "select"
        ? [{ id: 21, location_id: null, is_targeted: true, active_cycle: 1, status: "interviewing" }]
        : q.table === "pipeline_cycles"
          ? [{ id: 31, target_company_id: 21, cycle_number: 1, selected_stage: "interviewing", declined_next_cycle: false }]
          : undefined,
    ownership: { allowedRpcs: ["save_pipeline_cycle"] },
  },
  updateCompanyResearch: {
    kind: "ownership",
    drive: () => db.updateCompanyResearch(9, { next_app_date: "2026-10-01" }),
    route: (q) =>
      q.table === "target_companies" && q.op === "select" ? { id: 21, active_cycle: 1 } : undefined,
  },
  setNetworkStatus: {
    kind: "scoped",
    drive: () => db.setNetworkStatus(5, "active"),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  activateContactIfDormant: {
    kind: "scoped",
    drive: () => db.activateContactIfDormant(5),
  },
  setStageOverride: {
    kind: "scoped",
    drive: () => db.setStageOverride(5, "warm"),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  // CAR-281: a logged meeting with its transcript. Contacts are asserted owned
  // first; the meeting insert carries user_id and the links hang off it.
  logMeeting: {
    kind: "ownership",
    drive: () =>
      db.logMeeting({
        contactIds: [5],
        meetingType: "coffee",
        typeDetail: null,
        meetingDate: "2026-07-01T10:00",
        title: "Call with Jane",
        notes: "caught up",
        transcript: "Jane: hi",
      }),
    route: (q) => {
      if (q.table === "contacts" && q.resolution === "maybeSingle") return CONTACT_CORE;
      if (q.table === "meetings" && q.resolution === "single") return { id: 77 };
      return undefined;
    },
  },
  saveMeetingTranscript: {
    kind: "scoped",
    drive: () => db.saveMeetingTranscript(77, "Jane: hi", "caught up"),
    route: (q) =>
      q.table === "meetings" && q.resolution === "maybeSingle"
        ? { id: 77, title: "Call with Jane", meeting_date: "2026-07-01T10:00", transcript: null }
        : undefined,
  },
  logInteraction: {
    kind: "ownership",
    drive: () => db.logInteraction(5, "coffee", null, "2026-07-01", "caught up"),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  assertInteractionOwned: {
    kind: "scoped",
    drive: () => db.assertInteractionOwned(41),
    route: (q) => (q.table === "interactions" && q.resolution === "maybeSingle" ? INTERACTION_CORE : undefined),
  },
  editInteraction: {
    kind: "ownership",
    // Driven with a MOVE (contactId 7 differs from the fixture's 5) so the
    // reassignment leg — the destination ownership assert and the graduation
    // update on contacts — is exercised rather than skipped.
    drive: () => db.editInteraction(41, { contactId: 7, type: "coffee", summary: "trimmed" }),
    route: (q) => {
      if (q.table === "interactions" && q.resolution === "maybeSingle") return INTERACTION_CORE;
      // Answers with id 7, the contact the drive actually asserts. Returning
      // CONTACT_CORE's 5 here would make the fixture claim ownership of one
      // contact while the patch writes contact_id 7, which the gate rejects —
      // correctly, since that is precisely the unproven write it exists to catch.
      if (q.table === "contacts" && q.resolution === "maybeSingle") return { ...CONTACT_CORE, id: 7 };
      if (q.table === "interactions" && q.op === "update") return { id: 41 };
      return undefined;
    },
  },
  createActionItem: {
    kind: "ownership",
    drive: () => db.createActionItem({ title: "Send deck", contactIds: [5] }),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  listActionItems: {
    kind: "scoped",
    drive: () => db.listActionItems({ due: "week" }),
  },
  updateActionItem: {
    kind: "scoped",
    drive: () => db.updateActionItem(7, { complete: true }),
    route: (q) => (q.table === "follow_up_action_items" && q.op === "update" ? [{ id: 7 }] : undefined),
  },
  listDueFollowUps: {
    kind: "scoped",
    drive: () => db.listDueFollowUps(),
    route: (q) => (q.table === "contacts" && !q.headRequested ? [ACTIVE_CONTACT] : undefined),
  },
  getNetworkHealth: {
    kind: "scoped",
    drive: () => db.getNetworkHealth(),
    route: (q) => (q.table === "contacts" && !q.headRequested ? [ACTIVE_CONTACT] : undefined),
  },
  searchEmailHistory: {
    kind: "scoped",
    // Drive BOTH branches: the no-contactId query AND the contactId branch,
    // whose email_message_contacts!inner embed carries no user_id of its own —
    // so its .eq("user_id", uid()) is the only tenant scope, and this gate is
    // what would catch a future refactor dropping it (CAR-159 review F4).
    drive: async () => {
      await db.searchEmailHistory("intro (call)");
      await db.searchEmailHistory("intro (call)", 5);
    },
    // CAR-217 added a second query inside this function: a contact_emails
    // lookup that annotates outbound rows whose recipient has since bounced.
    // It only runs when the first query returned an OUTBOUND row with
    // recipients, so without this fixture the drive returns nothing, the
    // annotation query never fires, and this gate would silently stop covering
    // it — an unscoped version would then leak other tenants' bounce data past
    // a green test.
    route: (q) =>
      q.table === "email_messages"
        ? [{ gmail_message_id: "m1", direction: "outbound", to_addresses: ["dana@corp.com"] }]
        : undefined,
  },
  getCachedThreadMessages: {
    kind: "scoped",
    drive: () => db.getCachedThreadMessages("thread-1"),
  },
  createScheduledEmail: {
    kind: "scoped",
    drive: () =>
      db.createScheduledEmail({
        to: "jane@x.com",
        subject: "Hi",
        bodyHtml: "<p>Hi</p>",
        scheduledSendAt: "2026-08-01T09:00:00.000Z",
      }),
  },
  createAppDraft: {
    kind: "scoped",
    drive: () => db.createAppDraft({ to: "jane@x.com", subject: "Hi", bodyHtml: "<p>Hi</p>" }),
  },
  listScheduled: {
    kind: "scoped",
    drive: () => db.listScheduled(),
  },
  cancelScheduledEmail: {
    kind: "ownership",
    drive: () => db.cancelScheduledEmail(11),
    route: (q) =>
      q.table === "email_follow_ups" && q.op === "select" ? [{ id: 3 }] : undefined,
  },
  cancelFollowUpSequence: {
    kind: "ownership",
    drive: () => db.cancelFollowUpSequence(3),
  },
  rescheduleFollowUpSequence: {
    kind: "ownership",
    drive: () => db.rescheduleFollowUpSequence(3, "09:03"),
    // The ownership read must find a sequence, or the drive short-circuits on
    // "no active sequence" and the message queries below it are never observed.
    route: (q) => {
      if (q.table === "email_follow_ups" && q.op === "select") return { id: 3 };
      if (q.table === "email_follow_up_messages" && q.op === "select") {
        return [{ id: 1, sequence_number: 1, scheduled_send_at: "2026-12-01T16:03:00.000Z" }];
      }
      return undefined;
    },
  },
  getPendingScheduledEmail: {
    kind: "scoped",
    drive: () => db.getPendingScheduledEmail(12),
    route: (q) =>
      q.table === "scheduled_emails"
        ? {
            id: 12,
            recipient_email: "jane@x.com",
            subject: "Hi",
            scheduled_send_at: "2026-08-04T14:58:00.000Z",
            status: "pending",
            contact_name: "Jane",
            matched_contact_id: 7,
          }
        : undefined,
  },
  assertNoActiveSequenceForScheduledEmail: {
    kind: "scoped",
    drive: () => db.assertNoActiveSequenceForScheduledEmail(12),
  },
  findOriginalOutbound: {
    kind: "scoped",
    drive: () => db.findOriginalOutbound({ threadId: "t-1" }),
    route: (q) =>
      q.table === "email_messages"
        ? [{ gmail_message_id: "g1", thread_id: "t-1", subject: null, date: null, to_addresses: [] }]
        : undefined,
  },
  insertFollowUpSequence: {
    kind: "ownership",
    drive: () =>
      db.insertFollowUpSequence({
        originalGmailMessageId: "g1",
        threadId: "t-1",
        recipientEmail: "jane@x.com",
        contactName: "Jane",
        originalSubject: "Hi",
        originalSentAt: "2026-07-01T00:00:00.000Z",
        messageRows: [
          {
            follow_up_id: 0,
            sequence_number: 1,
            send_after_days: 3,
            subject: "Bump",
            body_html: "<p>Bump</p>",
            status: "pending",
            scheduled_send_at: "2026-07-04T09:05:00.000Z",
          },
        ],
      }),
  },
  getDossierBundle: {
    kind: "ownership",
    drive: () => db.getDossierBundle(9, "recent"),
    route: (q) => (q.table === "contacts" && q.resolution === "single" ? CONTACT_FULL : undefined),
  },
  // CAR-213. Scoped, not ownership: public.users is keyed BY the user id, so
  // .eq("id", uid()) is the scoping filter.
  getViewerSchool: {
    kind: "scoped",
    drive: () => db.getViewerSchool(USER),
    route: (q) => (q.table === "users" ? { university: "Brigham Young University" } : undefined),
  },
  listCalendarEvents: {
    kind: "scoped",
    drive: () => db.listCalendarEvents("2026-07-01T00:00:00.000Z", "2026-07-31T00:00:00.000Z"),
    route: (q) => {
      if (q.table === "calendar_events")
        return [{ id: 70, attendees: [{ email: "jane@x.com" }], title: "Sync", contact_id: null }];
      if (q.table === "contact_emails")
        return [{ email: "jane@x.com", contact_id: 5, contacts: { id: 5, name: "Jane", photo_url: null, user_id: USER } }];
      return undefined;
    },
  },
  cacheCalendarEvent: {
    kind: "ownership",
    drive: () =>
      db.cacheCalendarEvent({
        googleEventId: "ge-1",
        title: "Coffee",
        description: null,
        startAt: "2026-07-20T16:00:00.000Z",
        endAt: "2026-07-20T16:30:00.000Z",
        meetLink: null,
        attendeeEmails: ["jane@x.com"],
        contactId: 5,
      }),
    route: (q) => (q.table === "contacts" && q.resolution === "maybeSingle" ? CONTACT_CORE : undefined),
  },
  resolveCompanyId: {
    kind: "global",
    why: GLOBAL_TABLES.companies,
    drive: () => db.resolveCompanyId({ name: "Acme" }),
    route: (q) => (q.table === "companies" ? [{ id: 8, name: "Acme" }] : undefined),
  },
  getOrCreateTargetCompany: {
    kind: "scoped",
    drive: () => db.getOrCreateTargetCompany(8),
  },
  addTargetCompanyNote: {
    kind: "ownership",
    drive: () => db.addTargetCompanyNote(40, "Referral program open", null),
    route: (q) => (q.table === "target_companies" && q.resolution === "maybeSingle" ? { id: 40 } : undefined),
  },
  getCompanyName: {
    kind: "global",
    why: GLOBAL_TABLES.companies,
    drive: () => db.getCompanyName(8),
    route: (q) => (q.table === "companies" && q.resolution === "maybeSingle" ? { id: 8, name: "Acme" } : undefined),
  },
  // CAR-215: reads the caller's own timezone so follow-up steps land at 9:05
  // local. Route only gmail_connections so the users lookup falls through and
  // BOTH scoped reads are exercised by this gate, not just the first.
  getUserTimeZone: {
    kind: "scoped",
    drive: () => db.getUserTimeZone(),
    route: (q) =>
      q.table === "gmail_connections" && q.resolution === "maybeSingle"
        ? { calendar_timezone: "America/Denver" }
        : undefined,
  },
};

const DATA_TABLES: Record<string, Record<string, Entry>> = {
  // CAR-238. `add_company_intel` writes the same pipeline note the company page
  // writes, so the note lands in the visible Notes list instead of a fallback
  // block the first user-typed note hides forever.
  "@/lib/data/pipeline": {
    // Takes userId explicitly and asserts ownership on the parent target row
    // before writing; pipeline_notes itself carries no user_id.
    addPipelineNote: { kind: "scoped" },
    setCompanyStage: { kind: "mcp-covered", coveredBy: "setCompanyStageForCompany", touches: "pipeline_cycles" },
    updateTargetResearch: { kind: "mcp-covered", coveredBy: "updateCompanyResearch", touches: "target_companies" },
    // CAR-271. Reads the caller's own company tombstones, scoped by an explicit
    // .eq("user_id", userId) — which is the ONLY tenant boundary here, since MCP
    // drives this under the service client. resolveCompanyId consumes it to stop
    // a deleted company resolving by name or by a caller-supplied id.
    deletedCompanyIds: { kind: "scoped" },
    loadCompanyPipeline: { kind: "mcp-covered", coveredBy: "getCompanyPipeline", touches: "target_companies" },
    appendApplication: { kind: "mcp-covered", coveredBy: "logApplication", touches: "rpc:save_pipeline_cycle" },
    appendInterviewRound: { kind: "mcp-covered", coveredBy: "logInterviewRound", touches: "rpc:save_pipeline_cycle" },
  },
  "@/lib/data/client": {
    setDataClient: { kind: "context" },
    db: { kind: "context" },
    must: { kind: "context" },
  },
  // CAR-234. Cron-only: the scheduled Gmail sweeps run with no signed-in user
  // and are never reached from MCP, so neither is driven through db.ts.
  "@/lib/data/sync-targets": {
    // Deliberately cross-user — a cron must consider every account to work out
    // which ones it may sync. One row per connected user.
    getPremiumSyncUserIds: { kind: "global" },
    // Both legs carry .eq("user_id", userId) explicitly; the service client
    // bypasses RLS here, so that filter is the only tenant boundary.
    getRecentlyTouchedContactIds: { kind: "scoped" },
    RECENT_OUTBOUND_DAYS: { kind: "context" },
  },
  // CAR-281. Reached from the send path, the scheduled-email insert/cancel
  // (shared with MCP's schedule/cancel tools) and the follow-up cron's sweep.
  // Every leg filters user_id directly or through a user-owned embed
  // (email_messages / meetings / email_follow_ups), and contact ids always
  // come from a user-scoped read first.
  "@/lib/data/outreach-promotion": {
    OUTREACH_DEMOTION_DAYS: { kind: "context" },
    promoteForOutreach: { kind: "scoped" },
    contactIdsForAddress: { kind: "scoped" },
    hasEngagementSince: { kind: "scoped" },
    hasOutreachInFlight: { kind: "scoped" },
    lastOutboundSince: { kind: "scoped" },
    makePromotionPermanent: { kind: "scoped" },
    demoteToProspect: { kind: "scoped" },
    undoPromotionAfterCancel: { kind: "scoped" },
  },
  "@/lib/data/postgrest": {
    escapeIlike: { kind: "context" },
    chunkList: { kind: "context" },
    chunked: { kind: "context" },
    chunkedPaginated: { kind: "context" },
    paginateAll: { kind: "context" },
  },
  "@/lib/data/contacts": {
    getContactEmailLookup: { kind: "mcp-covered", coveredBy: "listCalendarEvents", touches: "contact_emails" },
    // CAR-217: annotates outbound search results whose recipient has bounced.
    getBouncedAddresses: { kind: "mcp-covered", coveredBy: "searchEmailHistory", touches: "contact_emails" },
    getContactById: { kind: "mcp-covered", coveredBy: "getContactFull", touches: "contacts" },
    createContact: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "contacts" },
    createContacts: { kind: "web-only" },
    appendContactNote: { kind: "mcp-covered", coveredBy: "appendNote", touches: "rpc:append_contact_note" },
    findOrCreateCompany: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "companies" },
    findOrCreateSchool: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "schools" },
    // Re-export: defined in ./locations (CAR-155); frames carry that file.
    findOrCreateLocation: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "locations", definedIn: "@/lib/data/locations" },
    addEmailToContact: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "contact_emails" },
    addPhoneToContact: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "contact_phones" },
    addCompanyToContact: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "contact_companies" },
    addSchoolToContact: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "contact_schools" },
    getContacts: { kind: "web-only" },
    getContactsSearchCorpus: { kind: "web-only" },
    getContactsStreamed: { kind: "web-only" },
    updateContact: { kind: "mcp-covered", coveredBy: "updateContactFields", touches: "contacts" },
    attachEmailToContact: { kind: "mcp-covered", coveredBy: "addContactEmail", touches: "contact_emails" },
    attachPhoneToContact: { kind: "mcp-covered", coveredBy: "addContactPhone", touches: "contact_phones" },
    removeContactTagsByName: { kind: "mcp-covered", coveredBy: "untagContact", touches: "contact_tags" },
    getFreshJobChangeContactIds: { kind: "web-only" },
    deleteContact: { kind: "web-only" },
    uploadContactPhoto: { kind: "web-only" },
    removeContactPhoto: { kind: "web-only" },
    getEmailProvenance: { kind: "web-only" },
    markEmailVerified: { kind: "web-only" },
    activateContacts: { kind: "web-only" },
    getNetworkTierCounts: { kind: "web-only" },
    activateContact: { kind: "web-only" },
    getTags: { kind: "web-only" },
    createTag: { kind: "web-only" },
    resolveManualCompanyLocation: { kind: "web-only" },
    removeCompaniesFromContact: { kind: "web-only" },
    removeSchoolsFromContact: { kind: "web-only" },
    removeEmailsFromContact: { kind: "web-only" },
    // CAR-279. Web surfaces only: the MCP reaches contact_emails through
    // add_contact_email (attachEmailToContact above), which already holds the
    // one-primary invariant these three maintain for the UI and the extension
    // import route. All four key on contact_id — contact_emails carries no
    // user_id — so every caller proves ownership of the contact first, exactly
    // as attachEmailToContact's docblock requires.
    setPrimaryEmail: { kind: "web-only" },
    deleteContactEmail: { kind: "web-only" },
    replaceContactEmails: { kind: "web-only" },
    applyImportedPrimaryEmail: { kind: "web-only" },
    // Pure ranking function, no query of its own.
    bestPrimaryEmailRow: { kind: "web-only" },
    removePhonesFromContact: { kind: "web-only" },
    addTagToContact: { kind: "web-only" },
    removeTagFromContact: { kind: "web-only" },
    // CAR-158: reads one contact's tag names for the availability picker's
    // priority detection. Browser/RLS surface; the MCP has no caller for it.
    getContactTagNames: { kind: "web-only" },
  },
  "@/lib/data/interactions": {
    getInteractions: { kind: "web-only" },
    getAllInteractions: { kind: "web-only" },
    // CAR-275: the ownership read behind every interaction edit. Scoped
    // through contacts!inner(user_id), since interactions carry no user_id.
    getInteractionForUser: {
      kind: "mcp-covered",
      coveredBy: "assertInteractionOwned",
      touches: "interactions",
    },
    createInteraction: { kind: "web-only" },
    // CAR-275: the row-level write under editInteraction, which asserts
    // ownership through contacts!inner in the same invocation before keying
    // this update on the id that assert proved.
    updateInteraction: { kind: "mcp-covered", coveredBy: "editInteraction", touches: "interactions" },
    deleteInteraction: { kind: "web-only" },
  },
  "@/lib/data/meetings": {
    getMeetings: { kind: "web-only" },
    getMeetingsForContact: { kind: "web-only" },
    // CAR-249: get-one read behind the contact timeline's detail modal.
    getMeetingById: { kind: "web-only" },
    createMeeting: { kind: "web-only" },
    updateMeeting: { kind: "web-only" },
    deleteMeeting: { kind: "web-only" },
    replaceContactsForMeeting: { kind: "web-only" },
    addContactsToMeeting: { kind: "web-only" },
    createTranscriptSegments: { kind: "web-only" },
    getTranscriptSegments: { kind: "web-only" },
    // CAR-229 batched/bounded reads for the activity and calendar timelines.
    getTranscriptSegmentsForMeetings: { kind: "web-only" },
    getFirstEmailByContactId: { kind: "web-only" },
    getContactsByEmail: { kind: "web-only" },
    updateSpeakerContact: { kind: "web-only" },
    deleteTranscriptSegments: { kind: "web-only" },
    // CAR-281: MCP's log_meeting / save_meeting_transcript.
    insertLoggedMeeting: { kind: "mcp-covered", coveredBy: "logMeeting", touches: "meetings" },
    getOwnedMeetingTranscript: { kind: "mcp-covered", coveredBy: "saveMeetingTranscript", touches: "meetings" },
    updateMeetingTranscript: { kind: "mcp-covered", coveredBy: "saveMeetingTranscript", touches: "meetings" },
  },
  "@/lib/data/action-items": {
    createActionItem: { kind: "mcp-covered", coveredBy: "createActionItem", touches: "follow_up_action_items" },
    getActionItems: { kind: "mcp-covered", coveredBy: "listActionItems", touches: "follow_up_action_items" },
    getActionItemsForMeeting: { kind: "web-only" },
    getActionItemsForMeetings: { kind: "web-only" },
    getActionItemsForContact: { kind: "web-only" },
    getCompletedActionItems: { kind: "web-only" },
    getCompletedActionItemsForContact: { kind: "web-only" },
    replaceContactsForActionItem: { kind: "web-only" },
    deleteActionItem: { kind: "web-only" },
    getOnboardingActionItemId: { kind: "web-only" },
    updateActionItem: { kind: "web-only" },
    snoozeActionItem: { kind: "web-only" },
  },
  "@/lib/data/locations": {
    findOrCreateLocation: { kind: "mcp-covered", coveredBy: "createContactFull", touches: "locations" },
  },
  "@/lib/data/follow-ups": {
    buildLastTouchMap: { kind: "mcp-covered", coveredBy: "buildLastTouchMap", touches: "meeting_contacts" },
    getDueFollowUps: { kind: "mcp-covered", coveredBy: "listDueFollowUps", touches: "contacts" },
    getContactsWithLastTouch: { kind: "mcp-covered", coveredBy: "getNetworkHealth", touches: "contacts" },
    getRelationshipsOnTrack: { kind: "mcp-covered", coveredBy: "getNetworkHealth", touches: "contacts" },
    getNeglectedContacts: { kind: "mcp-covered", coveredBy: "getNetworkHealth", touches: "contacts" },
    getNetworkHealthSummary: { kind: "web-only" },
    snoozeContact: { kind: "mcp-covered", coveredBy: "deferFollowUp", touches: "contacts" },
    skipContactFirstOutreach: { kind: "mcp-covered", coveredBy: "deferFollowUp", touches: "contacts" },
    setSuggestionCooldown: { kind: "web-only" },
  },
  "@/lib/data/home": {
    getNetworkingStreak: { kind: "mcp-covered", coveredBy: "getNetworkHealth", touches: "meetings" },
    getHomeCoreData: { kind: "web-only" },
    getActionListCounts: { kind: "web-only" },
    getHomeStats: { kind: "web-only" },
    getActivityHeatmap: { kind: "web-only" },
    // CAR-229: the dashboard's heatmap + streak off one activity scan. Browser
    // surface only — the MCP takes its streak from getNetworkingStreak, which
    // keeps its own narrower scan and its own mcp-covered entry above.
    getHomeActivity: { kind: "web-only" },
  },
  "@/lib/data/users": {
    // CAR-213: MCP-consumable, because the dossier's alum flag is relative to
    // the account holder's school. Scoped by the users table's own primary key.
    getUserSchool: {
      kind: "scoped",
      drive: () => getUserSchool(USER),
      route: (q) => (q.table === "users" ? { university: "Brigham Young University" } : undefined),
    },
    getUserProfile: { kind: "web-only" },
    updateUserProfile: { kind: "web-only" },
    getDismissedGettingStarted: { kind: "web-only" },
    setDismissedGettingStarted: { kind: "web-only" },
    getGmailConnection: { kind: "web-only" },
  },
  "@/lib/data/attachments": {
    uploadAttachment: { kind: "web-only" },
    addAttachmentToContact: { kind: "web-only" },
    addAttachmentToMeeting: { kind: "web-only" },
    getAttachmentsForContact: { kind: "web-only" },
    getAttachmentsForMeeting: { kind: "web-only" },
    getAttachmentsForMeetings: { kind: "web-only" },
    getAttachmentUrl: { kind: "web-only" },
    deleteAttachment: { kind: "web-only" },
  },
  "@/lib/data/emails": {
    insertScheduledEmail: { kind: "mcp-covered", coveredBy: "createScheduledEmail", touches: "scheduled_emails" },
    insertEmailDraft: { kind: "mcp-covered", coveredBy: "createAppDraft", touches: "email_drafts" },
    insertFollowUpSequenceRows: { kind: "mcp-covered", coveredBy: "insertFollowUpSequence", touches: "email_follow_ups" },
    getScheduledEmailForFollowUps: { kind: "mcp-covered", coveredBy: "getPendingScheduledEmail", touches: "scheduled_emails" },
    findActiveSequenceForScheduledEmail: { kind: "mcp-covered", coveredBy: "assertNoActiveSequenceForScheduledEmail", touches: "email_follow_ups" },
    cancelScheduledEmailCascade: { kind: "mcp-covered", coveredBy: "cancelScheduledEmail", touches: "scheduled_emails" },
    cancelFollowUpSequenceCascade: { kind: "mcp-covered", coveredBy: "cancelFollowUpSequence", touches: "email_follow_ups" },
    rescheduleFollowUpSequenceCascade: { kind: "mcp-covered", coveredBy: "rescheduleFollowUpSequence", touches: "email_follow_ups" },
  },
};

// Named imports MCP files may take from @/lib/company-queries. The four
// userId-parameterized entry points are driven below.
const ALLOWED_COMPANY_QUERIES_IMPORTS = new Set([
  "setCompanyQueriesClient",
  "getContactStages",
  "getCompanies",
  "getCompanyDetail",
  "ensureCompanyTargets",
  "CompanySummary",
  "ContactStage",
  "CompanyDetail",
]);

// ── Harness plumbing ───────────────────────────────────────────────────

function resetRecorder() {
  state.recorded.length = 0;
  state.route = () => undefined;
  state.nextId = 100;
}

function recorded(): RecordedQuery[] {
  return state.recorded as RecordedQuery[];
}

beforeEach(() => {
  resetRecorder();
  db.initDb(USER);
});

async function runDrive(name: string, entry: Entry) {
  resetRecorder();
  db.initDb(USER);
  state.route = (q) => entry.route?.(q as RouteCtx);
  await entry.drive!();
  // Snapshot before asserting. The recorder is a module-global shared by every
  // drive in this file, so a query from a floating promise could otherwise
  // land mid-assertion and be attributed to the wrong function.
  const captured = [...recorded()];
  expect(captured.length, `${name} drive issued no queries — the fixture no longer exercises it`).toBeGreaterThan(0);
  assertAllScoped(captured, USER, entry.ownership);
  return captured;
}

// ── 1. Export enumeration: every export classified, no stale entries ───

describe("export enumeration", () => {
  // A data module missing from DATA_TABLES is invisible to every check below —
  // src/mcp could import unclassified functions from it and nothing would
  // object (found via CAR-177: locations.ts had lived unenumerated since
  // CAR-155 split it out of contacts.ts).
  it("every src/lib/data module is enumerated in DATA_TABLES", () => {
    const dataDir = path.resolve(__dirname, "../../lib/data");
    const modules = fg
      .sync("*.ts", { cwd: dataDir })
      .map((f) => `@/lib/data/${f.replace(/\.ts$/, "")}`)
      .sort();
    const listed = Object.keys(DATA_TABLES).sort();
    expect(listed).toEqual(modules);
  });

  it("db.ts: every export has a table entry and every entry an export", () => {
    const exported = Object.keys(db).sort();
    const listed = Object.keys(DB_TABLE).sort();
    expect(listed).toEqual(exported);
  });

  for (const [modPath, table] of Object.entries(DATA_TABLES)) {
    it(`${modPath}: every export has a table entry and every entry an export`, async () => {
      const mod = (await import(/* @vite-ignore */ modPath)) as Record<string, unknown>;
      const exported = Object.keys(mod).sort();
      const listed = Object.keys(table).sort();
      expect(listed).toEqual(exported);
    });
  }

  it("mcp-covered entries point at driven db.ts entries", () => {
    for (const table of Object.values(DATA_TABLES)) {
      for (const [name, entry] of Object.entries(table)) {
        if (entry.kind !== "mcp-covered") continue;
        const target = DB_TABLE[entry.coveredBy ?? ""];
        expect(target?.drive, `${name} coveredBy "${entry.coveredBy}" must be a driven db.ts entry`).toBeTypeOf("function");
        expect(entry.touches, `${name} must declare the table it queries, so coverage can be proven`).toBeTruthy();
      }
    }
  });

  // Without this, "covered" means only that a driver exists — not that it
  // reaches the covered function. A real cross-tenant write bug survived the
  // suite after one line was trimmed from the createContactFull fixture
  // (CAR-151 review), because nothing noticed the function stopped running.
  //
  // Two layers, and the second is the load-bearing one (CAR-177, F10): the
  // touches-table check alone was satisfiable by the DRIVER querying the same
  // table for its own reasons, so a brand-new unscoped function classified
  // mcp-covered against any driver that happened to touch its table passed
  // green without ever running. The provenance check closes that: the query on
  // the touches table must carry a stack frame from the covered function
  // itself, in its own module.
  for (const [modPath, table] of Object.entries(DATA_TABLES)) {
    for (const [name, entry] of Object.entries(table)) {
      if (entry.kind !== "mcp-covered") continue;
      const moduleFile = `${(entry.definedIn ?? modPath).replace("@/", "src/")}.ts`;
      it(`${modPath}: ${name} is actually reached by its ${entry.coveredBy} drive`, async () => {
        const target = DB_TABLE[entry.coveredBy!];
        const captured = await runDrive(entry.coveredBy!, target);
        const hits = captured.filter((q) => q.table === entry.touches);
        expect(
          hits.length,
          `${name} declares touches:"${entry.touches}" but the ${entry.coveredBy} drive never queried it — the fixture no longer exercises this function`,
        ).toBeGreaterThan(0);
        expect(
          hits.some((q) => queryOriginatesFrom(q, name, moduleFile)),
          `${name} declares coveredBy:"${entry.coveredBy}", and that drive queries "${entry.touches}" — but no such query originated from ${name} itself (${moduleFile}). The classification is declarative, not real: drive the function, or fix the coveredBy claim.`,
        ).toBe(true);
      });
    }
  }

  // `context` is the only classification that is never driven, which makes it
  // the one place an unscoped query could hide behind a label. Every other kind
  // has mechanical enforcement (web-only via the import scan, global via a
  // required justification, mcp-covered via the touches assertion above), so
  // this closes the asymmetry (CAR-151 review).
  it("context-classified exports issue no queries of their own", () => {
    const bodyOf = (src: string, name: string): string | null => {
      const decl = new RegExp(`export (?:async )?function ${name}\\b`).exec(src);
      if (!decl) return null;
      const open = src.indexOf("{", decl.index);
      if (open === -1) return null;
      let depth = 0;
      for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}" && --depth === 0) return src.slice(open, i + 1);
      }
      return null;
    };

    const modules: Array<[string, Record<string, Entry>, string]> = [
      ["src/mcp/lib/db.ts", DB_TABLE, path.resolve(__dirname, "../lib/db.ts")],
      ...Object.entries(DATA_TABLES).map(([modPath, table]) =>
        [modPath, table, path.resolve(__dirname, "../../lib", `${modPath.replace("@/lib/", "")}.ts`)] as [string, Record<string, Entry>, string],
      ),
    ];

    const violations: string[] = [];
    for (const [label, table, file] of modules) {
      const src = readFileSync(file, "utf8");
      for (const [name, entry] of Object.entries(table)) {
        if (entry.kind !== "context") continue;
        const body = bodyOf(src, name);
        if (body == null) continue; // not a function declaration (const/type) — nothing to smuggle
        if (/\.from\(|\.rpc\(/.test(body)) {
          violations.push(`${label}: ${name} is classified "context" but issues queries — classify and drive it instead`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("global classifications carry justifications", () => {
    for (const [table, why] of Object.entries(GLOBAL_TABLES)) {
      expect(why.length, `GLOBAL_TABLES.${table} needs a justification`).toBeGreaterThan(20);
    }
    for (const [name, entry] of Object.entries(DB_TABLE)) {
      if (entry.kind === "global") {
        expect(entry.why, `${name} is global-classified and needs a justification`).toBeTruthy();
      }
    }
  });
});

// ── 2. MCP import closure: web-only names must stay web-only ───────────

describe("MCP import closure", () => {
  const mcpDir = path.resolve(__dirname, "..");
  const files = fg.sync("**/*.ts", { cwd: mcpDir, ignore: ["__tests__/**"] });

  const importedNames = (src: string, matcher: (source: string, file: string) => boolean, file: string) => {
    const names: string[] = [];
    const re = /import\s+(type\s+)?{([^}]*)}\s+from\s+["']([^"']+)["']/g;
    for (const m of src.matchAll(re)) {
      const [, typeOnly, namesBlob, source] = m;
      if (typeOnly || !matcher(source, file)) continue;
      for (const raw of namesBlob.split(",")) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("type ")) continue;
        names.push(trimmed.split(/\s+as\s+/)[0].trim());
      }
    }
    return names;
  };

  const resolvesTo = (source: string, file: string, target: string) => {
    if (source === `@/lib/${target}`) return true;
    if (!source.startsWith(".")) return false;
    const abs = path.resolve(mcpDir, path.dirname(file), source);
    return abs.endsWith(path.join("src", "lib", target));
  };

  it("never imports the frozen queries barrel", () => {
    for (const file of files) {
      const src = readFileSync(path.join(mcpDir, file), "utf8");
      const names = importedNames(src, (s, f) => resolvesTo(s, f, "queries"), file);
      expect(names, `${file} imports @/lib/queries — import the data module directly`).toEqual([]);
    }
  });

  // The named-import scan above reads only `import { x } from "..."`. These
  // three forms reach the same modules while presenting no braced name list,
  // so they would silently bypass the web-only classification (CAR-151 review).
  // None exist today; this keeps it that way rather than relying on that.
  it("never reaches the data layer through namespace, dynamic, or re-export forms", () => {
    const EVASIONS: Array<[RegExp, string]> = [
      [/import\s+\*\s+as\s+\w+\s+from\s+["']([^"']+)["']/g, "namespace import"],
      [/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, "dynamic import"],
      [/export\s+(?:\*|{[^}]*})\s+from\s+["']([^"']+)["']/g, "re-export"],
    ];
    const REACHES = /(?:@\/lib\/(?:queries|data\/|company-queries)|(?:\.\.?\/)+(?:lib\/)?(?:queries|data\/|company-queries))/;

    const violations: string[] = [];
    for (const file of files) {
      const src = readFileSync(path.join(mcpDir, file), "utf8");
      for (const [re, label] of EVASIONS) {
        for (const m of src.matchAll(re)) {
          if (REACHES.test(m[1])) {
            violations.push(`${file}: ${label} of "${m[1]}" bypasses the web-only classification scan`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("only imports data-layer names classified as MCP-consumable", () => {
    const violations: string[] = [];
    for (const file of files) {
      const src = readFileSync(path.join(mcpDir, file), "utf8");
      for (const [modPath, table] of Object.entries(DATA_TABLES)) {
        const target = modPath.replace("@/lib/", "");
        const names = importedNames(src, (s, f) => resolvesTo(s, f, target), file);
        for (const name of names) {
          const entry = table[name];
          if (!entry) {
            violations.push(`${file}: ${name} from ${modPath} has no classification entry`);
          } else if (entry.kind === "web-only") {
            violations.push(`${file}: ${name} from ${modPath} is classified web-only (RLS-reliant) and must not run under the service client`);
          }
          if (modPath === "@/lib/data/client" && !file.endsWith(path.join("lib", "db.ts"))) {
            violations.push(`${file}: only src/mcp/lib/db.ts may touch the data-client seam (${name})`);
          }
        }
      }
      const cq = importedNames(src, (s, f) => resolvesTo(s, f, "company-queries"), file);
      for (const name of cq) {
        if (!ALLOWED_COMPANY_QUERIES_IMPORTS.has(name)) {
          violations.push(`${file}: ${name} from @/lib/company-queries is not on the MCP-consumable allowlist`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

// ── 3. Scoping drives: every reachable query is user-scoped ────────────

describe("scoping drives (db.ts surface)", () => {
  const driven = Object.entries(DB_TABLE).filter(([, e]) => e.drive);

  it("every non-context db.ts export is driven", () => {
    const undriven = Object.entries(DB_TABLE)
      .filter(([, e]) => e.kind !== "context" && !e.drive)
      .map(([name]) => name);
    expect(undriven).toEqual([]);
  });

  for (const [name, entry] of driven) {
    it(`${name}: every query is user-scoped`, async () => {
      await runDrive(name, entry);
    });
  }
});

describe("scoping drives (company-queries entry points MCP calls)", () => {
  it("getContactStages scopes every query", async () => {
    resetRecorder();
    db.initDb(USER);
    await getContactStages(USER, [{ id: 5, stage_override: null }]);
    expect(recorded().length).toBeGreaterThan(0);
    assertAllScoped(recorded(), USER);
  });

  it("getCompanies scopes every query", async () => {
    resetRecorder();
    db.initDb(USER);
    await getCompanies(USER, {});
    expect(recorded().length).toBeGreaterThan(0);
    assertAllScoped(recorded(), USER);
  });

  it("ensureCompanyTargets scopes both its read and its write", async () => {
    // add_contact reaches this (CAR-263). The read must filter user_id and the
    // insert must carry it; the helper swallows its own errors, so an unscoped
    // version would fail silently in production rather than throw.
    resetRecorder();
    db.initDb(USER);
    state.route = () => [];
    await ensureCompanyTargets(USER, [7]);
    expect(recorded().length).toBeGreaterThan(0);
    expect(recorded().some((q) => q.table === "target_companies" && q.op === "insert")).toBe(true);
    assertAllScoped(recorded(), USER);
  });

  it("getCompanyDetail scopes every query", async () => {
    resetRecorder();
    db.initDb(USER);
    state.route = (q) => ((q as RouteCtx).table === "companies" && (q as RouteCtx).resolution === "maybeSingle" ? { id: 8, name: "Acme" } : undefined);
    await getCompanyDetail(USER, 8);
    expect(recorded().length).toBeGreaterThan(0);
    assertAllScoped(recorded(), USER);
  });
});

// ── 4. Guardrail self-tests: the checker actually rejects unscoped ops ──

describe("checker self-tests (a dropped user_id filter turns the suite red)", () => {
  it("rejects an unscoped read on a user-owned table", () => {
    const q: RecordedQuery = {
      table: "contacts", op: "select", resolution: "await",
      filters: [["eq", "id", 5]], orFilters: [], countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([q], USER)).toThrow(/not user-scoped/);
  });

  it("rejects a child write whose ownership was never established", () => {
    const q: RecordedQuery = {
      table: "contact_emails", op: "insert", resolution: "await",
      filters: [], orFilters: [], payload: { contact_id: 5, email: "a@b.c" },
      countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([q], USER)).toThrow(/not user-scoped/);
  });

  it("rejects an rpc without an ownership umbrella", () => {
    const q: RecordedQuery = {
      table: "rpc:append_contact_note", op: "rpc", resolution: "await", rpc: "append_contact_note",
      rpcArgs: { p_contact_id: 5 }, filters: [], orFilters: [], countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([q], USER)).toThrow(/ownership assertion/);
  });

  // The three below pin the holes the CAR-151 deep review found, each of which
  // let a real scoping regression ship green. Do not relax them without
  // re-running the mutation battery in that review.

  it("rejects a query constrained only by non-id columns, even after ownership exists", () => {
    // The vacuous-ownership hole: `usesOnlyOwnedKeys` used to return true when
    // it found no id to object to, so any query filtered purely on status/dates
    // passed once the owned set was non-empty.
    const scoped: RecordedQuery = {
      table: "contacts", op: "select", resolution: "maybeSingle",
      filters: [["eq", "user_id", USER], ["eq", "id", 5]], orFilters: [],
      countRequested: false, headRequested: false, orders: [], returned: { id: 5 },
    };
    const vacuous: RecordedQuery = {
      table: "email_follow_ups", op: "select", resolution: "await",
      filters: [["eq", "status", "active"]], orFilters: [],
      countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([scoped, vacuous], USER)).toThrow(/not user-scoped/);
  });

  it("does not treat a filtered id as owned unless the query returned or matched it", () => {
    // The circular-ownership hole: filtering `.in("contact_id", ids)` under a
    // scoped query used to mark those ids owned even when nothing came back,
    // blessing an unscoped sibling query keyed on the same caller-supplied ids.
    const scopedButEmpty: RecordedQuery = {
      table: "meeting_contacts", op: "select", resolution: "await",
      filters: [["eq", "meetings.user_id", USER], ["in", "contact_id", [1, 2]]], orFilters: [],
      selectCols: "contact_id, meetings!inner(meeting_date)",
      countRequested: false, headRequested: false, orders: [], returned: [],
    };
    const unscopedSibling: RecordedQuery = {
      table: "interactions", op: "select", resolution: "await",
      filters: [["in", "contact_id", [1, 2]]], orFilters: [],
      countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([scopedButEmpty, unscopedSibling], USER)).toThrow(/not user-scoped/);
  });

  it("rejects an embedded user_id filter whose embed is not an inner join", () => {
    // Without !inner, PostgREST returns the parent row anyway with the embed
    // nulled, so the filter restricts nothing. Same filters, one character of
    // difference in the select, opposite security properties.
    const base = {
      table: "interactions", op: "select", resolution: "await",
      filters: [["eq", "contacts.user_id", USER]] as Array<[string, string, unknown]>,
      orFilters: [], countRequested: false, headRequested: false, orders: [],
    };
    expect(() => assertAllScoped([{ ...base, selectCols: "contact_id, contacts!inner()" } as RecordedQuery], USER)).not.toThrow();
    expect(() => assertAllScoped([{ ...base, selectCols: "contact_id, contacts(user_id)" } as RecordedQuery], USER)).toThrow(/not user-scoped/);
  });
});

// ── 5. Web-vs-MCP parity: the MCP projections track the shared logic ───

describe("web-vs-MCP parity (contacts due / on-track / streak)", () => {
  const yesterday = () => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().split("T")[0];
  };

  const overdueContact = { ...ACTIVE_CONTACT };
  const touch = { contact_id: 5, interaction_date: "2026-06-01T12:00:00.000Z" };

  const parityRoute = (q: RouteCtx) => {
    if (q.table === "contacts" && !q.headRequested) return [overdueContact];
    if (q.table === "interactions" && q.op === "select" && !q.headRequested) return [touch];
    if (q.table === "meetings" && !q.headRequested) return [{ meeting_date: yesterday() }];
    return undefined;
  };

  it("list_due_follow_ups is exactly the shared derivation plus the has_email projection", async () => {
    resetRecorder();
    db.initDb(USER);
    state.route = (q) => parityRoute(q as RouteCtx);
    const mcp = await db.listDueFollowUps();

    const expected = deriveDueFollowUps(
      [overdueContact],
      new Map([[5, touch.interaction_date]]),
      new Date().toISOString(),
    );
    expect(mcp).toEqual(
      expected.map((e) => ({
        id: e.id,
        name: e.name,
        industry: e.industry,
        follow_up_frequency_days: e.follow_up_frequency_days,
        last_touch: e.last_touch,
        days_overdue: e.days_overdue,
        never_contacted: e.never_contacted,
        no_cadence: e.no_cadence,
        has_email: e.emails.length > 0,
      })),
    );
    expect(mcp.length).toBeGreaterThan(0); // the fixture really is overdue
  });

  // The dossier bundle is what the model reads before drafting outreach, so
  // every field in it is a field the model can quote. user_id is selected only
  // to scope the embed (CAR-151 review) and must not reach the payload.
  it("get_dossier does not leak user_id into the action items the model reads", async () => {
    resetRecorder();
    db.initDb(USER);
    state.route = (raw) => {
      const q = raw as RouteCtx;
      if (q.table === "contacts" && q.resolution === "single") return CONTACT_FULL;
      if (q.table === "action_item_contacts") {
        return [{ follow_up_action_items: { id: 11, title: "Send deck", is_completed: false, user_id: USER } }];
      }
      return undefined;
    };
    const bundle = await db.getDossierBundle(9, "recent");

    expect(bundle.openActionItems.length).toBeGreaterThan(0); // fixture flowed through
    for (const item of [...bundle.openActionItems, ...bundle.completedActionItems]) {
      expect(item).not.toHaveProperty("user_id");
    }
  });

  it("get_network_health serves the shared on-track, streak and neglected data verbatim", async () => {
    resetRecorder();
    db.initDb(USER);
    state.route = (q) => parityRoute(q as RouteCtx);
    const health = await db.getNetworkHealth();

    resetRecorder();
    db.initDb(USER);
    state.route = (q) => parityRoute(q as RouteCtx);
    const onTrack = await getRelationshipsOnTrack(USER);
    const streak = await getStreakShared(USER);
    const neglected = await getNeglectedContacts(USER);

    expect(health.onTrack).toEqual({
      percentage: onTrack.percentage,
      onTrack: onTrack.onTrack,
      total: onTrack.total,
    });
    expect(health.streakDays).toBe(streak.streak);
    // neglectedContacts was deliberately left unasserted when this suite was
    // first written, which is precisely where an undocumented behavior change
    // hid (CAR-151 review). It is the shared list, renamed and truncated —
    // pin it so any future divergence between the two surfaces is loud.
    expect(health.neglectedContacts).toEqual(
      neglected
        .map((n) => ({
          id: n.id,
          name: n.name,
          days_since_touch: n.days_since_touch,
          cadence_days: n.follow_up_frequency_days,
          status: n.status,
          days_until_due: n.days_until_due,
        }))
        .slice(0, 15),
    );
    expect(health.onTrack.total).toBeGreaterThan(0); // fixture flowed through
  });
});
