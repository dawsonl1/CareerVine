/**
 * CAR-281: outreach promotes a prospect to a contact; unanswered outreach sends
 * them back a week after its last email; engagement makes it permanent.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

interface Call { table: string; ops: Array<{ m: string; args: unknown[] }> }
type Resp = { data?: unknown; count?: number | null; error?: unknown };

const h = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (_c: Call): Resp => ({ data: [], count: 0, error: null }),
  threadMessages: [] as Array<{ from: string }>,
  threadError: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/gmail-send-core", () => ({
  getGmailClient: async () => ({
    users: { threads: { get: async () => {
      if (h.threadError) throw new Error("gmail down");
      return { data: { messages: h.threadMessages.map((m) => ({ payload: { headers: [{ name: "From", value: m.from }] } })) } };
    } } },
  }),
}));

function makeClient() {
  return {
    from: (table: string) => {
      const call: Call = { table, ops: [] };
      h.calls.push(call);
      const b: Record<string, unknown> = {};
      for (const m of ["select", "update", "eq", "neq", "in", "not", "gte", "lte", "order", "limit"]) {
        b[m] = (...args: unknown[]) => { call.ops.push({ m, args }); return b; };
      }
      b.maybeSingle = async () => h.respond(call);
      b.then = (f: (v: unknown) => unknown, r?: (e: unknown) => unknown) =>
        Promise.resolve({ data: [], count: 0, error: null, ...h.respond(call) }).then(f, r);
      return b;
    },
  } as never;
}

import { promoteForOutreach, OUTREACH_DEMOTION_DAYS } from "@/lib/data/outreach-promotion";
import { sweepOutreachPromotions } from "@/lib/outreach-promotion-sweep";

const has = (c: Call, m: string, ...args: unknown[]) =>
  c.ops.some((o) => o.m === m && JSON.stringify(o.args) === JSON.stringify(args));
const NOW = new Date("2026-12-21T19:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

/** Scenario knobs for the sweep. */
let S: { promotedAt: string; status: string; engaged: boolean; inFlight: boolean; lastOutbound: string | null; premium: boolean };

beforeEach(() => {
  h.calls = [];
  h.threadMessages = [];
  h.threadError = false;
  S = { promotedAt: daysAgo(20), status: "active", engaged: false, inFlight: false, lastOutbound: daysAgo(8), premium: false };
  h.respond = (c) => {
    const isUpdate = c.ops.some((o) => o.m === "update");
    if (c.table === "contacts" && isUpdate) return { count: 1 };
    if (c.table === "contacts") return { data: [{ id: 7, user_id: "u1", network_status: S.status, outreach_promoted_at: S.promotedAt }] };
    if (c.table === "gmail_connections") return { data: [{ user_id: "u1", gmail_address: "me@example.com", send_as_aliases: null, modify_scope_granted: S.premium }] };
    if (c.table === "email_message_contacts") {
      const inbound = has(c, "eq", "email_messages.direction", "inbound");
      if (inbound) return { count: S.engaged ? 1 : 0 };
      return { data: S.lastOutbound ? [{ email_messages: { date: S.lastOutbound, thread_id: "t-real" } }] : [] };
    }
    if (c.table === "contact_emails") return { data: [{ email: "pat@example.com" }] };
    if (c.table === "scheduled_emails" || c.table === "email_follow_ups") {
      const active = has(c, "eq", "status", "active") || has(c, "in", "status", ["pending", "failed"]);
      return { count: active && S.inFlight ? 1 : 0 };
    }
    return { data: [], count: 0 };
  };
});

const demoted = () => h.calls.some((c) => c.table === "contacts" && c.ops.some((o) => o.m === "update" && (o.args[0] as { network_status?: string }).network_status === "prospect"));
const cleared = () => h.calls.some((c) => c.table === "contacts" && c.ops.some((o) => o.m === "update" && JSON.stringify(o.args[0]) === JSON.stringify({ outreach_promoted_at: null })));

describe("promoteForOutreach", () => {
  it("moves only this user's prospect/bench contacts to active and stamps them", async () => {
    await promoteForOutreach(makeClient(), "u1", [7, 7, 9], "2026-12-21T19:00:00.000Z");
    const c = h.calls[0];
    expect(has(c, "update", { network_status: "active", outreach_promoted_at: "2026-12-21T19:00:00.000Z" }, { count: "exact" })).toBe(true);
    expect(has(c, "eq", "user_id", "u1")).toBe(true);
    expect(has(c, "in", "id", [7, 9])).toBe(true);
    expect(has(c, "in", "network_status", ["prospect", "bench"])).toBe(true);
  });

  it("does nothing for an empty list", async () => {
    await promoteForOutreach(makeClient(), "u1", []);
    expect(h.calls).toHaveLength(0);
  });
});

describe("sweepOutreachPromotions", () => {
  it(`demotes a week after the last email when nobody replied (${OUTREACH_DEMOTION_DAYS} days)`, async () => {
    const r = await sweepOutreachPromotions(makeClient(), NOW);
    expect(r.demoted).toBe(1);
    expect(demoted()).toBe(true);
  });

  it("waits while the last email is less than a week old", async () => {
    S.lastOutbound = daysAgo(6);
    expect((await sweepOutreachPromotions(makeClient(), NOW)).demoted).toBe(0);
    expect(demoted()).toBe(false);
  });

  it("waits while a follow-up or scheduled email is still to send", async () => {
    S.inFlight = true;
    expect((await sweepOutreachPromotions(makeClient(), NOW)).demoted).toBe(0);
  });

  it("makes the promotion permanent once they replied", async () => {
    S.engaged = true;
    const r = await sweepOutreachPromotions(makeClient(), NOW);
    expect(r).toMatchObject({ demoted: 0, madePermanent: 1 });
    expect(cleared()).toBe(true);
    expect(demoted()).toBe(false);
  });

  it("reads the Gmail thread live for premium users and keeps them on a reply", async () => {
    S.premium = true;
    h.threadMessages = [{ from: "me@example.com" }, { from: "Pat <pat@example.com>" }];
    const r = await sweepOutreachPromotions(makeClient(), NOW);
    expect(r).toMatchObject({ demoted: 0, madePermanent: 1 });
  });

  it("never demotes when Gmail cannot be read", async () => {
    S.premium = true;
    h.threadError = true;
    expect((await sweepOutreachPromotions(makeClient(), NOW)).demoted).toBe(0);
    expect(demoted()).toBe(false);
  });

  it("drops the stamp without demoting a contact the user moved by hand", async () => {
    S.status = "prospect";
    expect((await sweepOutreachPromotions(makeClient(), NOW)).demoted).toBe(0);
    expect(cleared()).toBe(true);
  });
});
