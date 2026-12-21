/**
 * CAR-281 (temporary demo support): an account listed in lib/demo-accounts.ts
 * never calls Gmail's send; every other account still does.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  authEmail: "someone@example.com" as string | null,
  gmailAddress: "someone@example.com" as string | null,
  send: vi.fn(async () => ({ data: { id: "real-msg", threadId: "real-thread" } })),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/service-client", () =>
  mockServiceClientModule(() => ({
    auth: { admin: { getUserById: async () => ({ data: { user: { email: h.authEmail } } }) } },
    from: () => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq"]) b[m] = () => b;
      b.maybeSingle = async () => ({ data: { gmail_address: h.gmailAddress, access_token: "a", refresh_token: "r", token_expires_at: new Date(Date.now() + 3_600_000).toISOString() }, error: null });
      b.single = b.maybeSingle;
      return b;
    },
  })),
);
vi.mock("@/lib/oauth-helpers", () => ({
  getOAuth2Client: () => ({ setCredentials: () => {} }),
  refreshTokenIfNeeded: async () => {},
  decryptOAuthToken: (v: string) => v,
}));
vi.mock("@googleapis/gmail", () => ({ gmail: () => ({ users: { messages: { send: h.send } } }) }));

import { mockServiceClientModule } from "./helpers/mock-supabase";
import { sendEmail } from "@/lib/gmail-send-core";
import { isDemoAccountEmail } from "@/lib/demo-accounts";

const opts = { to: "contact@example.com", subject: "Hi", bodyHtml: "<p>Hello</p>" };

beforeEach(() => {
  h.send.mockClear();
  h.authEmail = "someone@example.com";
  h.gmailAddress = "someone@example.com";
});

describe("demo account simulated send", () => {
  it("matches the demo address case-insensitively and nothing else", () => {
    expect(isDemoAccountEmail("DawsonLucasPitcher@gmail.com")).toBe(true);
    expect(isDemoAccountEmail("pitcherdawson12@gmail.com")).toBe(false);
    expect(isDemoAccountEmail(null)).toBe(false);
  });

  it("returns synthetic ids and never calls Gmail for the demo sign-in email", async () => {
    h.authEmail = "dawsonlucaspitcher@gmail.com";
    const r = await sendEmail("u1", opts);
    expect(h.send).not.toHaveBeenCalled();
    expect(r.simulated).toBe(true);
    expect(r.messageId).toMatch(/^demo-[0-9a-f]{16}$/);
    expect(r.threadId).toMatch(/^demo-t-[0-9a-f]{16}$/);
  });

  it("also simulates when only the connected Gmail address is the demo one", async () => {
    h.gmailAddress = "dawsonlucaspitcher@gmail.com";
    const r = await sendEmail("u1", { ...opts, threadId: "existing-thread" });
    expect(h.send).not.toHaveBeenCalled();
    expect(r.threadId).toBe("existing-thread");
  });

  it("sends for real for every other account", async () => {
    const r = await sendEmail("u1", opts);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ messageId: "real-msg", threadId: "real-thread" });
  });
});
