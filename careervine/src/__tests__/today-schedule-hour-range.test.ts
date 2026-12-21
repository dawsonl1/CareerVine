import { describe, it, expect } from "vitest";
import { computeHourRange } from "@/components/home/today-schedule";

/**
 * CAR-281: the Today grid always runs to at least 5 PM, extends past it only
 * for a later event or to match the Up Next column's height, and fills that
 * height from the morning (down to 7 AM) before it extends into the evening.
 */
const HOUR_HEIGHT = 52; // px per hour, mirrors today-schedule.tsx
const hoursOf = (n: number) => n * HOUR_HEIGHT;

describe("computeHourRange", () => {
  it("runs to 5 PM even when nothing is scheduled that late", () => {
    expect(computeHourRange(9, 14, 0)).toEqual([9, 17]);
  });

  it("extends past 5 PM for an event that ends later", () => {
    // getMinHourRange pads an hour after the event: a 7 to 8 PM call gives minEnd 21
    expect(computeHourRange(9, 21, 0)).toEqual([9, 21]);
  });

  it("does not extend past 5 PM when the Up Next column is short", () => {
    expect(computeHourRange(9, 17, hoursOf(3))).toEqual([9, 17]);
  });

  it("fills a taller Up Next column from the morning first, down to 7 AM", () => {
    expect(computeHourRange(13, 17, hoursOf(10))).toEqual([7, 17]);
  });

  it("extends past 5 PM only once the morning reaches 7 AM", () => {
    expect(computeHourRange(13, 17, hoursOf(14))).toEqual([7, 21]);
  });

  it("goes before 7 AM only after reaching midnight", () => {
    expect(computeHourRange(13, 17, hoursOf(20))).toEqual([4, 24]);
  });

  it("rounds a partial hour of height up so the grid is never shorter than the column", () => {
    expect(computeHourRange(9, 17, hoursOf(8) + 1)).toEqual([8, 17]);
  });

  it("keeps an evening-only window when it is already past 5 PM", () => {
    // No events at 7 PM: getMinHourRange gives [18, 23]
    expect(computeHourRange(18, 23, 0)).toEqual([18, 23]);
  });

  it("never runs past midnight or starts after it ends", () => {
    expect(computeHourRange(23, 24, hoursOf(1))).toEqual([23, 24]);
    const [start, end] = computeHourRange(20, 30, 0);
    expect(end).toBe(24);
    expect(start).toBeLessThan(end);
  });
});
