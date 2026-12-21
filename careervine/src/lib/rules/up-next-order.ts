/**
 * Rule: Up Next ordering (CAR-281).
 *
 * Anything with a due date sorts by that date, soonest (most overdue) first,
 * whatever kind of row it is, so an action item due Wednesday sits between the
 * reach-outs due Wednesday and Thursday instead of under all of them. Ties keep
 * the old priority order. Rows with no due date (suggestions, recently added,
 * undated action items, no-cadence reach-outs) follow, by priority.
 *
 * The one exception is the getting-started row (type "onboarding"): it is the
 * setup step a new account works through first, so it stays on top.
 *
 * Pure: the caller supplies each row's due date as a local YYYY-MM-DD key.
 */

export interface UpNextOrderable {
  type: string;
  priority: number;
  /** Local calendar day the row falls due (YYYY-MM-DD), or undefined when it has none. */
  dueKey?: string;
}

export function compareUpNext(a: UpNextOrderable, b: UpNextOrderable): number {
  const aPinned = a.type === "onboarding", bPinned = b.type === "onboarding";
  if (aPinned !== bPinned) return aPinned ? -1 : 1;

  const aDated = a.dueKey !== undefined, bDated = b.dueKey !== undefined;
  if (aDated !== bDated) return aDated ? -1 : 1;
  if (aDated && bDated && a.dueKey !== b.dueKey) return a.dueKey! < b.dueKey! ? -1 : 1;

  return b.priority - a.priority;
}
