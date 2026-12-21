import { describe, it, expect, vi } from "vitest";

vi.mock("../lib/db", () => ({}));
import { toMeetingWallClock } from "../tools/upkeep";

/** CAR-281: log_meeting stores meetings.meeting_date as the user's wall clock. */
describe("toMeetingWallClock", () => {
  it("converts an instant to the wall clock in the user's timezone", () => {
    expect(toMeetingWallClock(new Date("2026-12-17T17:30:00Z"), "America/Denver")).toBe("2026-12-17T10:30");
  });

  it("rolls the date when the local day differs from UTC", () => {
    expect(toMeetingWallClock(new Date("2026-12-18T03:15:00Z"), "America/Denver")).toBe("2026-12-17T20:15");
  });
});
