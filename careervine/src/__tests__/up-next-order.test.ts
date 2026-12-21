import { describe, it, expect } from "vitest";
import { compareUpNext, type UpNextOrderable } from "@/lib/rules/up-next-order";

/** CAR-281: Up Next orders by due date across row types, then by priority. */
type Row = UpNextOrderable & { id: string };
const order = (rows: Row[]) => [...rows].sort(compareUpNext).map((r) => r.id);

describe("compareUpNext", () => {
  it("interleaves action items and reach-outs by due date", () => {
    expect(
      order([
        { id: "laura-overdue", type: "reach_out", priority: 81, dueKey: "2026-11-30" },
        { id: "carson-due-soon", type: "reach_out", priority: 58.8, dueKey: "2026-12-23" },
        { id: "christian-due-soon", type: "reach_out", priority: 58.1, dueKey: "2026-12-30" },
        { id: "yoel-due-soon", type: "reach_out", priority: 58, dueKey: "2026-12-31" },
        { id: "caroline-action", type: "action_item", priority: 50, dueKey: "2026-12-23" },
      ]),
    ).toEqual(["laura-overdue", "carson-due-soon", "caroline-action", "christian-due-soon", "yoel-due-soon"]);
  });

  it("puts a newly added contact (due today) after overdue rows and before future ones", () => {
    expect(
      order([
        { id: "due-soon", type: "reach_out", priority: 58.8, dueKey: "2026-12-23" },
        { id: "angela-new", type: "recently_added", priority: 30, dueKey: "2026-12-21" },
        { id: "overdue", type: "reach_out", priority: 81, dueKey: "2026-11-30" },
      ]),
    ).toEqual(["overdue", "angela-new", "due-soon"]);
  });

  it("breaks a same-day tie by priority", () => {
    expect(
      order([
        { id: "low", type: "action_item", priority: 50, dueKey: "2026-12-23" },
        { id: "high", type: "reach_out", priority: 70, dueKey: "2026-12-23" },
      ]),
    ).toEqual(["high", "low"]);
  });

  it("puts undated rows after every dated one, by priority", () => {
    expect(
      order([
        { id: "undated-task", type: "action_item", priority: 95 },
        { id: "recent", type: "recently_added", priority: 30 },
        { id: "dated", type: "action_item", priority: 10, dueKey: "2027-03-01" },
      ]),
    ).toEqual(["dated", "undated-task", "recent"]);
  });

  it("keeps the getting-started row on top", () => {
    expect(
      order([
        { id: "overdue", type: "reach_out", priority: 90, dueKey: "2026-01-01" },
        { id: "onboarding", type: "onboarding", priority: 90 },
      ]),
    ).toEqual(["onboarding", "overdue"]);
  });
});
