import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * CAR-281: GET /api/gmail/emails/[messageId] serves the user's cached
 * email_messages row when Gmail says the message does not exist (404 / 400),
 * and only then. Any other Gmail failure must still surface, and a message
 * Gmail returns must never be replaced by cache.
 */

let authedUser: FakeAuthUser | null = { id: "u-1" };
const caps = new Set<string>(["mailbox:read"]);
const getFullMessage = vi.fn();

let cachedRow: { data: unknown; error: unknown } = { data: null, error: null };
const filters: Array<[string, unknown]> = [];
// The cached read goes through the request-scoped (RLS) client, never the service client.
vi.mock("@/lib/supabase/server-client", () =>
  mockServerClientModule({
    user: () => authedUser,
    client: () => ({
    from: () => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = (col: string, val: unknown) => {
        filters.push([col, val]);
        return chain;
      };
      chain.maybeSingle = () => Promise.resolve(cachedRow);
      return chain;
    },
    }),
  }),
);

vi.mock("@/lib/gmail", () => ({ getFullMessage: (...a: unknown[]) => getFullMessage(...a) }));
vi.mock("@/lib/capabilities/resolve", () => ({ resolveCapabilities: vi.fn(async () => caps) }));

import { mockServerClientModule, type FakeAuthUser } from "./helpers/mock-supabase";
import { GET } from "@/app/api/gmail/emails/[messageId]/route";

function gaxiosError(status: number) {
  return Object.assign(new Error(`Request failed with status ${status}`), { code: status, response: { status } });
}

async function call(messageId = "demo-abc") {
  const url = `http://localhost:3000/api/gmail/emails/${messageId}`;
  const req = { method: "GET", nextUrl: new URL(url), url, headers: new Headers(), json: async () => ({}) } as never;
  const res = await GET(req, { params: Promise.resolve({ messageId }) });
  return { status: res.status, data: await res.json() };
}

const ROW = {
  subject: "Quick question from a BYU student",
  from_address: "me@gmail.com",
  to_addresses: ["laura@gmail.com"],
  date: "2026-09-01T16:10:00.000Z",
  body_html: "<div>Hi Laura,</div>",
  snippet: "Hi Laura,",
  gmail_message_id: "demo-abc",
  thread_id: "demo-t-1",
};

describe("GET /api/gmail/emails/[messageId] — cached fallback (CAR-281)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    filters.length = 0;
    authedUser = { id: "u-1" };
    cachedRow = { data: ROW, error: null };
  });

  it("serves Gmail's copy when Gmail has the message, without reading the cache", async () => {
    getFullMessage.mockResolvedValue({ subject: "Live", bodyHtml: "<p>live</p>" });
    const { status, data } = await call();
    expect(status).toBe(200);
    expect(data.message.subject).toBe("Live");
    expect(filters).toHaveLength(0);
  });

  it.each([404, 400])("falls back to the user's cached row when Gmail answers %i", async (code) => {
    getFullMessage.mockRejectedValue(gaxiosError(code));
    const { status, data } = await call();
    expect(status).toBe(200);
    expect(data.message).toMatchObject({
      subject: ROW.subject,
      from: "me@gmail.com",
      to: "laura@gmail.com",
      bodyHtml: ROW.body_html,
      gmailMessageId: "demo-abc",
      threadId: "demo-t-1",
    });
    // scoped to the signed-in user, by the requested id
    expect(filters).toEqual([["user_id", "u-1"], ["gmail_message_id", "demo-abc"]]);
  });

  it("uses the snippet as text when the cached row has no html", async () => {
    getFullMessage.mockRejectedValue(gaxiosError(404));
    cachedRow = { data: { ...ROW, body_html: null }, error: null };
    const { data } = await call();
    expect(data.message.bodyHtml).toBeNull();
    expect(data.message.bodyText).toBe("Hi Laura,");
  });

  it("still fails when Gmail answers 404 and nothing is cached", async () => {
    getFullMessage.mockRejectedValue(gaxiosError(404));
    cachedRow = { data: null, error: null };
    const { status } = await call();
    expect(status).toBeGreaterThanOrEqual(400);
  });

  it.each([401, 403, 429, 500])("does not mask a Gmail %i with cache", async (code) => {
    getFullMessage.mockRejectedValue(gaxiosError(code));
    const { status } = await call();
    expect(status).toBeGreaterThanOrEqual(400);
    expect(filters).toHaveLength(0);
  });
});
