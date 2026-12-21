/**
 * Home page — CareerVine hub
 *
 * Three-band layout:
 *   Band 1: Greeting + Log conversation button
 *   Band 2: Unified action list (left) + Today's schedule + New contacts (right)
 *   Band 3: Your Networking — stats, heatmap, donut, neglected contacts, trend
 */

"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { UI_EVENTS, onUiEvent } from "@/lib/ui-events";
import { useAuth } from "@/components/auth-provider";
import { ConversationType } from "@/lib/constants";
import LandingPage from "@/components/landing-page";
import Navigation from "@/components/navigation";
import { LoadErrorState, LoadErrorBanner } from "@/components/ui/load-error-state";
import {
  getHomeCoreData,
  getActionListCounts,
  getContactEmailLookup,
  getHomeStats,
  updateActionItem,
  appendContactNote,
  snoozeActionItem,
  snoozeContact,
  skipContactFirstOutreach,
  setSuggestionCooldown,
  getDismissedGettingStarted,
  setDismissedGettingStarted,
} from "@/lib/queries";
// New code imports the domain module directly; src/lib/queries is a frozen
// compatibility barrel.
import { getHomeActivity } from "@/lib/data/home";
import type { Database } from "@/lib/database.types";
import { useQuickCapture } from "@/components/quick-capture-context";
import { useExtensionOnboarding } from "@/components/onboarding/extension-onboarding-context";
import { useCompose } from "@/components/compose-email-context";
import { useToast } from "@/components/ui/toast";
import { useSuggestions } from "@/hooks/use-suggestions";
import { useGmailConnection } from "@/hooks/use-gmail-connection";

import { LogConversationFab } from "@/components/home/log-conversation-fab";
import { UnifiedActionList, type UnifiedActionItem, type SnoozeAction } from "@/components/home/unified-action-list";
import { TodaySchedule, type ScheduleEvent } from "@/components/home/today-schedule";
import { parseCalendarAttendees } from "@/lib/calendar-attendees";
import type { CalendarEventsResponse } from "@/app/api/calendar/events/route";
import { DiscoveryDigest } from "@/components/home/discovery-digest";
import { type NewContact } from "@/components/home/new-contacts";
import { NetworkingStats } from "@/components/home/networking-stats";
import { apiFetch, apiSend } from "@/lib/api-client";
import { dueDateKey, formatDueDate, todayDateKey, shiftDateKey } from "@/lib/due-date";
import { compareUpNext } from "@/lib/rules/up-next-order";
import { dateKeyOf, daysBetweenDateKeys, localMidnightIso } from "@/lib/calendar-day";

type ActionItem = Database["public"]["Tables"]["follow_up_action_items"]["Row"] & {
  // Null for contactless rows, e.g. the seeded CAR-68 onboarding to-do.
  contacts: Database["public"]["Tables"]["contacts"]["Row"] | null;
};

type HomeCoreData = Awaited<ReturnType<typeof getHomeCoreData>>;

type FollowUpContact = {
  id: number;
  name: string;
  industry: string | null;
  photo_url: string | null;
  follow_up_frequency_days: number;
  last_touch: string | null;
  days_overdue: number;
  never_contacted: boolean;
  no_cadence: boolean;
  emails: string[];
  due_soon?: boolean;
  days_until_due?: number;
};

function formatLastContacted(daysSince: number | null): string {
  if (daysSince === null) return "Never contacted";
  if (daysSince === 0) return "Contacted today";
  if (daysSince === 1) return "1 day ago";
  return `${daysSince}d ago`;
}

// SWR cache max age (module scope so it isn't a hook dependency). 5 minutes.
const CACHE_MAX_AGE_MS = 5 * 60 * 1000;

export default function Home() {
  const { user, loading } = useAuth();
  const { open: openQuickCapture } = useQuickCapture();
  const { open: openExtensionOnboarding } = useExtensionOnboarding();
  const { openCompose } = useCompose();
  const { toast } = useToast();
  const { calendarConnected, loading: gmailLoading } = useGmailConnection();

  // ── SWR cache: hydrate from localStorage on mount for instant revisit ──
  const cacheKey = user ? `careervine-home:${user.id}` : null;
  const cachedData = useMemo(() => {
    if (!cacheKey || typeof window === "undefined") return null;
    try {
      const raw = localStorage.getItem(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      // Expire cache after 5 minutes
      if (parsed._ts && Date.now() - parsed._ts > CACHE_MAX_AGE_MS) return null;
      return parsed;
    } catch { return null; }
  }, [cacheKey]);

  // ── Data state (hydrated from cache if available) ──
  const [actionItems, setActionItems] = useState<ActionItem[]>(cachedData?.actionItems ?? []);
  const [followUps, setFollowUps] = useState<FollowUpContact[]>(cachedData?.followUps ?? []);
  const [contactHealth, setContactHealth] = useState<{ id: number; name: string; days_since_touch: number | null; follow_up_frequency_days: number | null }[]>(cachedData?.contactHealth ?? []);
  const [dataLoaded, setDataLoaded] = useState(!!cachedData);
  // Distinguish a failed core-data fetch from a genuinely empty account, so a
  // failed first load renders a retryable error instead of the new-user state.
  const [coreError, setCoreError] = useState(false);
  // True once ANY core-data load has succeeded (even empty). Gates the error
  // screen so a transient background-refresh failure over a known-good empty
  // account can't replace the getting-started view (CAR-154 review).
  const [coreLoadedOnce, setCoreLoadedOnce] = useState(!!cachedData);

  // Band 2 right data
  const [scheduleEvents, setScheduleEvents] = useState<ScheduleEvent[]>([]);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [scheduleError, setScheduleError] = useState(false);
  const [newContacts, setNewContacts] = useState<NewContact[]>(cachedData?.newContacts ?? []);

  // Band 3 data. The three relationship rollups ride getHomeCoreData's fetch —
  // they derive from the same active contacts + last-touch map it already
  // paginates, so re-reading them here cost nine requests for identical rows.
  const [homeStats, setHomeStats] = useState<Awaited<ReturnType<typeof getHomeStats>> | null>(null);
  const [heatmapData, setHeatmapData] = useState<{ date: string; count: number; dayOfWeek: number }[]>([]);
  const [healthSummary, setHealthSummary] = useState<HomeCoreData["networkHealth"] | null>(null);
  const [neglectedContacts, setNeglectedContactsList] = useState<HomeCoreData["neglectedContacts"]>([]);
  const [band3Loading, setBand3Loading] = useState(true);
  const [relationshipsOnTrack, setRelationshipsOnTrack] = useState<HomeCoreData["relationshipsOnTrack"] | null>(null);
  // Band 3 renders as one block, so it stays in its skeleton until BOTH loaders
  // have reported: the rollups now arrive with core data rather than with the
  // aggregates beside them, and a cached first paint would otherwise flash an
  // empty donut while core data was still in flight.
  const [coreRollupsLoaded, setCoreRollupsLoaded] = useState(false);
  const [streak, setStreak] = useState(0);
  // Getting-started checklist rows the user has dismissed (CAR-73).
  const [dismissedGettingStarted, setDismissedGettingStartedState] = useState<string[]>([]);

  // Calendar height: the Today grid grows to at least the Up Next column's
  // height (CAR-281). The count-based prediction only sizes the first paint;
  // from then on the column is measured live, so the grid follows the list as
  // rows load, page, or get completed. The column is `lg:self-start` so it
  // reports its own content height rather than the grid row's (which the
  // calendar itself can stretch), keeping the measurement free of feedback.
  const [predictedListHeight, setPredictedListHeight] = useState(0);
  const [measuredListHeight, setMeasuredListHeight] = useState(0);

  // A callback ref, not a mount effect: the column first renders after the
  // loading and signed-out early returns, so an effect with [] deps would run
  // while it did not exist yet and never attach. React 19 runs the returned
  // cleanup when the element unmounts.
  const observeLeftCol = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setMeasuredListHeight(Math.round(entry.contentRect.height));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const calendarAvailableHeight = measuredListHeight > 0 ? measuredListHeight : predictedListHeight;

  // Suggestions
  const {
    suggestions,
    loading: suggestionsLoading,
    loadFailed: suggestionsLoadFailed,
    load: reloadSuggestions,
    save: saveSuggestionRaw,
    complete: completeSuggestionRaw,
    dismiss: dismissSuggestion,
    triggerOnce: triggerSuggestions,
  } = useSuggestions({
    onDismissFailed: () => toast("Couldn't dismiss that suggestion. Please try again.", { variant: "error" }),
  });

  // Last-touch lookup, used to label today's meetings with "last contacted".
  const lastTouchLookup = useMemo(() => {
    const map = new Map<number, number | null>();
    for (const c of contactHealth) map.set(c.id, c.days_since_touch);
    return map;
  }, [contactHealth]);
  // Mirror it into a ref so loadSchedule can read current last-touch data
  // WITHOUT depending on lastTouchLookup's identity (CAR-106). Every core-data
  // refresh rebuilds contactHealth → a new Map → new loadSchedule identity →
  // its effect re-fires a full POST /api/calendar/sync + GET /api/calendar/events,
  // on a 5-min loop, even on hidden tabs. Reading through the ref breaks that
  // cascade; meeting labels just refresh on the next genuine calendar load.
  const lastTouchLookupRef = useRef(lastTouchLookup);
  useEffect(() => {
    lastTouchLookupRef.current = lastTouchLookup;
  }, [lastTouchLookup]);

  // ── Data loading ──

  const loadCoreData = useCallback(async () => {
    if (!user) return;
    setCoreError(false);
    try {
      const data = await getHomeCoreData(user.id);
      const items = (data.actionItems as ActionItem[]).slice(0, 15);
      const nc = data.recentlyAdded.map((c) => ({
        id: c.id,
        name: c.name,
        photo_url: c.photo_url,
        emails: c.emails,
        created_at: c.created_at ?? null,
      }));
      setActionItems(items);
      setFollowUps(data.followUps);
      setContactHealth(data.contactHealth);
      setNewContacts(nc);
      // Band-3 rollups derived from the same fetch (CAR-229).
      setHealthSummary(data.networkHealth);
      setNeglectedContactsList(data.neglectedContacts);
      setRelationshipsOnTrack(data.relationshipsOnTrack);
      setCoreLoadedOnce(true);

      // Cache for instant revisit
      if (cacheKey) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({
            _ts: Date.now(),
            actionItems: items,
            followUps: data.followUps,
            contactHealth: data.contactHealth,
            newContacts: nc,
          }));
        } catch { /* storage full — ignore */ }
      }
    } catch {
      setCoreError(true);
    }
    setDataLoaded(true);
    // Reported either way: a failed core load must release band 3 from its
    // skeleton exactly as a failed rollup fetch used to.
    setCoreRollupsLoaded(true);
  }, [user, cacheKey]);

  const loadSchedule = useCallback(async () => {
    if (!user) return;
    if (gmailLoading) return;
    if (!calendarConnected) {
      setScheduleLoading(false);
      return;
    }
    setScheduleError(false);
    try {
      // Sync calendar from Google first (has built-in 5-min cooldown).
      // error-tolerated: opportunistic freshening. The events read below is the
      // load that matters, and it reports for itself.
      await apiSend("/api/calendar/sync", { method: "POST" }).catch(() => {});

      const today = new Date();
      const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();
      const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59).toISOString();

      const [data, emailLookup] = await Promise.all([
        apiFetch<CalendarEventsResponse>(
          `/api/calendar/events?start=${encodeURIComponent(startOfDay)}&end=${encodeURIComponent(endOfDay)}`,
        ),
        getContactEmailLookup(user.id),
      ]);

      setScheduleEvents(
          (data.events || []).map((e) => {
            // Match contact: try attendee emails first, then fall back to contact_id.
            // `attendees` is a jsonb column, so it narrows through the shared
            // parser rather than being trusted as-shaped (CAR-158).
            const attendees = parseCalendarAttendees(e.attendees);
            let contact: ScheduleEvent["contact"] | undefined;
            for (const a of attendees) {
              if (!a.email) continue;
              const match = emailLookup.get(a.email.toLowerCase());
              if (match) {
                const daysSince = lastTouchLookupRef.current.get(match.id);
                contact = {
                  id: match.id,
                  name: match.name,
                  photo_url: match.photo_url,
                  lastTouchLabel: formatLastContacted(daysSince ?? null),
                };
                break;
              }
            }
            // Fall back to contact_id stored on the calendar event
            if (!contact && e.contact_id) {
              // Build a by-ID lookup from the email lookup values
              for (const entry of emailLookup.values()) {
                if (entry.id === e.contact_id) {
                  const daysSince = lastTouchLookupRef.current.get(entry.id);
                  contact = {
                    id: entry.id,
                    name: entry.name,
                    photo_url: entry.photo_url,
                    lastTouchLabel: formatLastContacted(daysSince ?? null),
                  };
                  break;
                }
              }
            }
            return {
              id: e.id,
              title: e.title,
              start_at: e.start_at,
              end_at: e.end_at,
              description: e.description || null,
              location: e.location || null,
              meet_link: e.meet_link || null,
              attendees,
              contact,
              contact_id: e.contact_id ?? null,
            };
          })
      );
    } catch {
      // `if (eventsRes.ok)` with no else, plus a `// silent` catch and no error
      // state at all: a connected user whose events API 500s saw a bare hour
      // grid with zero blocks, i.e. "you have nothing on today" (CAR-188).
      setScheduleError(true);
    } finally {
      setScheduleLoading(false);
    }
    // lastTouchLookup intentionally omitted — read via ref so a core-data
    // refresh doesn't re-fire the calendar sync (CAR-106).
  }, [user, calendarConnected, gmailLoading]);

  // The activity half of band 3: the KPI counts (server-side aggregates, never
  // rows pulled here to be counted) plus ONE activity scan serving both the
  // heatmap and the streak, which read the same three tables (CAR-229). The
  // three relationship rollups arrive with core data instead — they derive
  // from the population it already holds.
  const loadBand3 = useCallback(async () => {
    if (!user) return;
    try {
      const results = await Promise.allSettled([
        getHomeStats(user.id),
        getHomeActivity(user.id),
      ]);

      if (results[0].status === "fulfilled") setHomeStats(results[0].value);
      if (results[1].status === "fulfilled") {
        setHeatmapData(results[1].value.heatmap);
        setStreak(results[1].value.streak);
      }
    } catch {
      // silent
    } finally {
      setBand3Loading(false);
    }
  }, [user]);

  // Predict action list height from fast counts — fires first so calendar sizes correctly
  const loadCounts = useCallback(async () => {
    if (!user) return;
    try {
      const counts = await getActionListCounts(user.id);
      const totalItems = counts.actionItems + counts.reachOut + counts.recentlyAdded;

      // Row height: py-5(40) + 60px avatar/content + badge(~24) + divider(1) ≈ 120px
      // Title: 28px font + mb-5(20) ≈ 56px
      // Filter bar: buttons(44) + mb-5(20) ≈ 64px
      // Pagination: height(40) + mt-3(12) ≈ 52px
      const ROW_HEIGHT = 120;
      const TITLE_HEIGHT = 56;
      const FILTER_HEIGHT = 64;
      const PAGINATION_HEIGHT = 52;

      if (totalItems < 3) {
        // Few items: predict with a +2 buffer until the live measurement lands
        const visibleRows = totalItems + 2;
        const height = TITLE_HEIGHT + FILTER_HEIGHT + visibleRows * ROW_HEIGHT;
        setPredictedListHeight(height);
      } else {
        // 3+ items: assume 5 visible rows (suggestions fill gaps, or paginated at 5)
        const height = TITLE_HEIGHT + FILTER_HEIGHT + 5 * ROW_HEIGHT + (totalItems > 5 ? PAGINATION_HEIGHT : 0);
        setPredictedListHeight(height);
      }
    } catch {
      // silent: the live measurement sizes the calendar once the list renders
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      // Fire count query first, then everything else in parallel.
      // All three loaders catch their own errors and clear their loading flags,
      // so they are deliberately fire-and-forget (same for every `void` below).
      void loadCounts();
      void loadCoreData();
      void loadBand3();
    }
  }, [user, loadCounts, loadCoreData, loadBand3]);

  // Load which getting-started checklist rows the user has dismissed (CAR-73).
  // Only surfaces for brand-new accounts, but the read is cheap and harmless.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    getDismissedGettingStarted(user.id)
      .then((ids) => {
        if (!cancelled) setDismissedGettingStartedState(ids);
      })
      .catch(() => {
        // Non-fatal: fall back to showing the full checklist.
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Load schedule after core data so lastTouchLookup is available for contact matching
  useEffect(() => {
    if (dataLoaded) void loadSchedule();
  }, [dataLoaded, loadSchedule]);

  // Refresh when a conversation is logged or an email is sent
  useEffect(() => {
    const handler = () => {
      void loadCoreData();
      void loadBand3();
    };
    const unsubscribers = [
      onUiEvent(UI_EVENTS.conversationLogged, handler),
      onUiEvent(UI_EVENTS.emailSent, handler),
      // Fired by the CAR-68 flow when it deletes or completes the seeded to-do.
      onUiEvent(UI_EVENTS.onboardingTodoChanged, handler),
    ];
    return () => unsubscribers.forEach((off) => off());
  }, [loadCoreData, loadBand3]);

  // Background refresh every 5 minutes — only while the tab is visible (CAR-106).
  // A hidden/backgrounded tab polling forever burns Fluid CPU (core data + a
  // calendar sync) for data no one is looking at. When the tab is refocused
  // after being away longer than the cache window, refresh once immediately.
  useEffect(() => {
    if (!user) return;
    let lastRefresh = Date.now();
    const refresh = () => {
      lastRefresh = Date.now();
      void loadCoreData();
      void loadBand3();
    };
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, CACHE_MAX_AGE_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - lastRefresh >= CACHE_MAX_AGE_MS) {
        refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user, loadCoreData, loadBand3]);

  // Load suggestions once after data loads
  useEffect(() => {
    if (dataLoaded) triggerSuggestions();
  }, [dataLoaded, triggerSuggestions]);

  // ── Action handlers ──

  const markActionDone = useCallback(
    async (itemId: number) => {
      try {
        await updateActionItem(itemId, { is_completed: true, completed_at: new Date().toISOString() });
        setActionItems((prev) => prev.filter((i) => i.id !== itemId));
        toast("Action item completed", { variant: "success" });
      } catch {
        toast("Failed to complete action item", { variant: "error" });
      }
    },
    [toast]
  );

  const dismissGettingStarted = useCallback(
    (id: string) => {
      if (!user) return;
      // Optimistic: hide the row now, persist the new full set, revert on failure.
      const prev = dismissedGettingStarted;
      if (prev.includes(id)) return;
      const next = [...prev, id];
      setDismissedGettingStartedState(next);
      setDismissedGettingStarted(user.id, next).catch(() => {
        setDismissedGettingStartedState(prev);
        toast("Couldn't dismiss that item", { variant: "error" });
      });
    },
    [user, dismissedGettingStarted, toast]
  );

  const saveSuggestion = useCallback(
    async (s: Parameters<typeof saveSuggestionRaw>[0]) => {
      const ok = await saveSuggestionRaw(s);
      if (ok) {
        toast("Saved to action items", { variant: "success" });
        void loadCoreData();
      } else {
        toast("Failed to save", { variant: "error" });
      }
    },
    [saveSuggestionRaw, toast, loadCoreData]
  );

  const completeSuggestion = useCallback(
    async (s: Parameters<typeof completeSuggestionRaw>[0]) => {
      const ok = await completeSuggestionRaw(s);
      if (ok) toast("Marked as done", { variant: "success" });
      else toast("Failed to mark as done", { variant: "error" });
    },
    [completeSuggestionRaw, toast]
  );

  // ── Build unified action list ──

  // Build last-touch lookup from contactHealth


  const unifiedItems = useMemo<UnifiedActionItem[]>(() => {
    const items: UnifiedActionItem[] = [];

    // Action items. Local calendar today, not the UTC one (CAR-206): a UTC
    // "today" flips every item due today to Overdue at 17:00 Mountain, and the
    // priority-100 slot below reshuffles this whole feed with it.
    const today = todayDateKey();
    for (const ai of actionItems) {
      if (ai.direction === "waiting_on") continue;

      // Seeded extension-onboarding to-do (CAR-68): renders as its own row
      // type — clicking opens the guided flow, not a contact page.
      if (ai.source === "onboarding") {
        items.push({
          id: `ob-${ai.id}`,
          type: "onboarding",
          contactId: 0,
          contactName: "Getting started",
          contactPhotoUrl: null,
          primaryText: ai.title,
          secondaryText: ai.description || "",
          lastContactedLabel: "",
          priority: 90, // Below overdue tasks (100) and act-now change events (95), above the rest
          actionItemId: ai.id,
        });
        continue;
      }
      const dueKey = dueDateKey(ai.due_at);
      const isOverdue = dueKey !== null && dueKey < today;
      const dueLabel = dueKey
        ? isOverdue
          ? `Overdue · Due ${formatDueDate(ai.due_at)}`
          : `Due ${formatDueDate(ai.due_at)}`
        : "No due date";
      const contactName = ai.contacts?.name || "Unknown";
      const contactId = ai.contacts?.id || 0;
      const daysSince = lastTouchLookupRef.current.get(contactId) ?? null;

      items.push({
        id: `ai-${ai.id}`,
        type: "action_item",
        contactId,
        contactName,
        contactPhotoUrl: ai.contacts?.photo_url || null,
        primaryText: `${ai.title} · ${dueLabel}`,
        secondaryText: ai.description || "",
        lastContactedLabel: formatLastContacted(daysSince),
        priority: isOverdue ? 100 : dueKey ? 50 : 10,
        actionItemId: ai.id,
        dueAt: ai.due_at || undefined,
        isOverdue,
        dueKey: dueKey ?? undefined,
      });
    }

    // Reach out contacts
    for (const f of followUps) {
      // Calendar days, not elapsed milliseconds (CAR-206): "Contacted today"
      // must not flip to "1 day ago" 24 hours later regardless of the hour.
      const daysSince = f.last_touch
        ? daysBetweenDateKeys(dateKeyOf(new Date(f.last_touch)), todayDateKey())
        : null;

      let primaryText: string;
      if (f.due_soon && f.days_until_due !== undefined) {
        primaryText = `Due in ${f.days_until_due} day${f.days_until_due === 1 ? "" : "s"}`;
      } else if (f.no_cadence) {
        primaryText = f.never_contacted ? "No cadence set · Never contacted" : "No cadence set";
      } else if (f.never_contacted) {
        primaryText = f.days_overdue > 0
          ? `Send first message · ${f.days_overdue}d overdue`
          : "Send first message · Due today";
      } else {
        primaryText = f.days_overdue > 0 ? `${f.days_overdue}d overdue` : "Due today";
      }

      items.push({
        id: `ro-${f.id}`,
        type: "reach_out",
        contactId: f.id,
        contactName: f.name,
        contactPhotoUrl: f.photo_url,
        primaryText,
        secondaryText: "",
        lastContactedLabel: f.never_contacted ? "Never contacted" : formatLastContacted(daysSince),
        // Due reach-outs rank 60-90 by how overdue they are. Coming-due ones
        // (CAR-281) sit just below every due one, soonest first, so they land
        // at the bottom of the Reach Out tab.
        priority: f.due_soon
          ? 59 - Math.min(f.days_until_due ?? 0, 30) * 0.1
          : 60 + Math.min(f.days_overdue, 30),
        daysOverdue: f.days_overdue,
        hasEmail: f.emails.length > 0,
        dueSoon: f.due_soon === true,
        // The day this reach-out falls due: in the past when overdue, ahead
        // when coming due. A contact with no cadence has no due day.
        dueKey: f.no_cadence
          ? undefined
          : shiftDateKey(todayDateKey(), f.due_soon ? (f.days_until_due ?? 0) : -f.days_overdue),
      });
    }

    // AI suggestions + persisted change events (plan 29). Change events get a
    // dedicated priority band so an "act now" profile change (Tier 1, score 88)
    // ranks just below overdue tasks and above reach-outs, and a touchpoint
    // (Tier 2, score 78) ranks above recently-added — rather than the AI
    // suggestion band (~12) which would bury them at the bottom of the feed.
    for (const s of suggestions) {
      let priority: number;
      if (s.changeEventId != null) {
        priority = s.score >= 85 ? 95 : 45;
      } else {
        priority = 5 + s.score / 10;
      }
      items.push({
        id: `sg-${s.id}`,
        type: "suggestion",
        contactId: s.contactId,
        contactName: s.contactName,
        contactPhotoUrl: s.contactPhotoUrl,
        primaryText: s.headline.length > 80 ? s.headline.slice(0, 77) + "…" : s.headline,
        secondaryText: s.suggestedTitle.length > 90 ? s.suggestedTitle.slice(0, 87) + "…" : s.suggestedTitle,
        lastContactedLabel: formatLastContacted(s.daysSinceContact),
        priority,
        daysSinceContact: s.daysSinceContact,
        suggestion: s,
      });
    }

    // Recently added contacts
    for (const nc of newContacts) {
      const daysAgo = nc.created_at
        ? Math.floor((Date.now() - new Date(nc.created_at).getTime()) / (1000 * 60 * 60 * 24))
        : 0;
      const addedLabel = daysAgo === 0 ? "Added today" : daysAgo === 1 ? "Added yesterday" : `Added ${daysAgo}d ago`;
      items.push({
        id: `nc-${nc.id}`,
        type: "recently_added",
        contactId: nc.id,
        contactName: nc.name,
        contactPhotoUrl: nc.photo_url,
        primaryText: addedLabel,
        secondaryText: "",
        lastContactedLabel: "Never contacted",
        priority: 30, // Below urgent action items & reach out, above suggestions
        hasEmail: nc.emails.length > 0,
      });
    }

    // By due date across every row type, then priority (CAR-281).
    items.sort(compareUpNext);

    return items;
  }, [actionItems, followUps, suggestions, newContacts]);

  // ── Unified action list callbacks ──

  const handleComplete = useCallback(
    (item: UnifiedActionItem) => {
      if (item.type === "action_item" && item.actionItemId) {
        // Both toast their own failures, so the handler stays synchronous.
        void markActionDone(item.actionItemId);
      } else if (item.type === "reach_out") {
        openQuickCapture(item.contactId);
      } else if (item.type === "suggestion" && item.suggestion) {
        void completeSuggestion(item.suggestion);
      }
    },
    [markActionDone, openQuickCapture, completeSuggestion]
  );

  const handleSnooze = useCallback(
    async (item: UnifiedActionItem, action: SnoozeAction) => {
      try {
        if (action.type === "skip_contact") {
          // Recently Added → permanent skip
          await skipContactFirstOutreach(item.contactId);
          setNewContacts((prev) => prev.filter((c) => c.id !== item.contactId));
          toast("Contact skipped", { variant: "info" });
          return;
        }

        // Calculate snooze-until timestamp
        let until: string;
        let label: string;

        if (action.type === "until_next_followup") {
          // "Is the due date still ahead?" is a calendar question: comparing the
          // stored midnight-UTC instant against `now` answered it wrong from
          // local afternoon onward west of UTC (CAR-206).
          //
          // `snoozed_until` is a genuine instant, though, and it must not be
          // the stored value: that is midnight UTC of the due date, which west
          // of UTC has ALREADY PASSED by late afternoon the day before. Writing
          // it made the snooze a silent no-op — the row failed the server's
          // `snoozed_until.lt.now` visibility filter immediately and came right
          // back. Local midnight ON the due date is provably still ahead
          // whenever the calendar test above passed.
          const dueKey = item.type === "action_item" ? dueDateKey(item.dueAt) : null;
          if (dueKey !== null && dueKey > todayDateKey()) {
            until = localMidnightIso(dueKey);
          } else {
            // Overdue action item, reach out, or suggestion: snooze for one cadence cycle from now
            const contact = followUps.find((f) => f.id === item.contactId);
            const freqDays = contact?.follow_up_frequency_days || 30;
            const nextDue = new Date();
            nextDue.setDate(nextDue.getDate() + freqDays);
            until = nextDue.toISOString();
          }
          label = "Snoozed until next follow-up";
        } else {
          const snoozeDate = new Date();
          snoozeDate.setDate(snoozeDate.getDate() + action.days);
          until = snoozeDate.toISOString();
          label = `Snoozed for ${action.days} day${action.days > 1 ? "s" : ""}`;
        }

        if (item.type === "action_item" && item.actionItemId) {
          await snoozeActionItem(item.actionItemId, until);
          setActionItems((prev) => prev.filter((i) => i.id !== item.actionItemId));
        } else if (item.type === "reach_out") {
          await snoozeContact(item.contactId, until);
          setFollowUps((prev) => prev.filter((f) => f.id !== item.contactId));
        } else if (item.type === "recently_added") {
          await snoozeContact(item.contactId, until);
          setNewContacts((prev) => prev.filter((c) => c.id !== item.contactId));
        } else if (item.type === "suggestion" && item.suggestion) {
          // Save the suggestion as an action item, snooze it, and set cooldown.
          const ok = await saveSuggestionRaw(item.suggestion);
          if (!ok) {
            // The save IS the snooze for a suggestion: it creates the action
            // item and marks the change event. Without it there is nothing to
            // snooze, so reporting success here would be the CAR-188 lie in the
            // other direction. `saveSuggestion` leaves the card in place on
            // failure, so the user can retry.
            toast("Couldn't snooze that suggestion. Please try again.", { variant: "error" });
            return;
          }
          await setSuggestionCooldown(item.contactId);
          await snoozeContact(item.contactId, until);
          // No dismiss call here, and no gate on one (CAR-204). The save above
          // already did both halves of it: `saveSuggestion` removes the card
          // locally, and /api/suggestions/save marks the change event
          // `actioned`, which `fetchChangeEventSuggestions` filters out (it
          // selects status='new'). So the event cannot resurface, and the extra
          // /api/change-events/dismiss round trip only moved 'actioned' to
          // 'dismissed'.
          //
          // Gating the success toast on that redundant call was the bug: every
          // write the user asked for had landed, and a failure on it re-inserted
          // the card, said "Couldn't dismiss that suggestion", and swallowed
          // "Snoozed for 7 days". `createActionItem` has no idempotency, so the
          // retry that invited duplicated the action item.
        }

        toast(label, { variant: "info" });
      } catch {
        toast("Failed to snooze", { variant: "error" });
      }
    },
    [toast, followUps, saveSuggestionRaw]
  );

  const handleDismiss = useCallback(
    async (item: UnifiedActionItem) => {
      if (item.suggestion) {
        // Unlike the snooze path above, the dismiss IS the operation here, so
        // gating on it is right: the cooldown should only follow a dismissal
        // that landed. The toast for the failure is the hook's
        // `onDismissFailed`, not here, or the user would get it twice.
        if (!(await dismissSuggestion(item.suggestion))) return;
        try {
          await setSuggestionCooldown(item.contactId);
        } catch {
          // error-tolerated: the dismissal itself landed, so the card is gone
          // for good. The cooldown only suppresses re-suggesting this contact
          // for a while, and it is re-set the next time one is dismissed.
        }
      }
    },
    [dismissSuggestion]
  );

  const handleSave = useCallback(
    (item: UnifiedActionItem) => {
      if (item.suggestion) void saveSuggestion(item.suggestion);
    },
    [saveSuggestion]
  );

  const handleLogInteraction = useCallback(
    (contactId: number) => openQuickCapture(contactId),
    [openQuickCapture]
  );

  const handleDraftEmail = useCallback(
    (cId: number) => {
      const contact = followUps.find((f) => f.id === cId);
      if (contact) {
        const email = contact.emails[0] || "";
        openCompose({
          to: email,
          name: contact.name,
          subject: "",
          bodyHtml: "",
          isIntro: contact.never_contacted,
          contactId: cId,
        });
      }
    },
    [followUps, openCompose]
  );

  // ── New contacts handlers ──

  // reentry-safe: NotePopover.handleSave holds the savingRef for this path; guarding here too would double-latch one logical submit
  const handleNewContactNote = useCallback(
    async (contactId: number, note: string) => {
      try {
        await appendContactNote(contactId, note);
        toast("Note saved", { variant: "success" });
      } catch {
        toast("Failed to save note", { variant: "error" });
      }
    },
    [toast]
  );

  const handleNewContactIntro = useCallback(
    (cId: number) => {
      const contact = newContacts.find((c) => c.id === cId);
      if (!contact) return;
      const email = contact.emails[0] || "";
      openCompose({
        to: email,
        name: contact.name,
        subject: "",
        bodyHtml: "",
        isIntro: true,
        contactId: cId,
      });
    },
    [newContacts, openCompose]
  );

  // ── Render ──

  if (loading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="animate-spin rounded-full h-8 w-8 border-2 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">Loading...</p>
        </div>
      </div>
    );
  }

  if (!user) return <LandingPage />;

  // A failed core-data load with nothing cached to fall back on renders a
  // retryable error, not the misleading getting-started/new-user state.
  // `!coreLoadedOnce` scopes this to the INITIAL load: once any load has
  // succeeded (even empty), a transient background-refresh failure keeps the
  // known-good view instead of blanking it. The retry resets `dataLoaded` so
  // the in-flight window shows the action-list skeleton, not the empty
  // getting-started state (CAR-154 review).
  const hasCoreData =
    actionItems.length > 0 ||
    followUps.length > 0 ||
    contactHealth.length > 0 ||
    newContacts.length > 0;
  if (coreError && !hasCoreData && !coreLoadedOnce) {
    return (
      <div className="min-h-screen bg-background">
        <Navigation />
        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
          <LoadErrorState
            message="We could not load your dashboard"
            onRetry={() => { setDataLoaded(false); void loadCounts(); void loadCoreData(); void loadBand3(); }}
          />
        </main>
      </div>
    );
  }

  // The seeded onboarding to-do (CAR-68) doesn't count toward "has real
  // items": a brand-new account still gets the getting-started checklist,
  // with the onboarding row rendered above it.
  const isNewUser = dataLoaded && contactHealth.length === 0;
  const realActionItems = actionItems.filter((ai) => ai.source !== "onboarding");
  const isEmpty = isNewUser && realActionItems.length === 0 && followUps.length === 0 && suggestions.length === 0;

  return (
    <div className="min-h-screen bg-background">
      <Navigation />

      <LogConversationFab onClick={() => openQuickCapture()} />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
        {/* ═══ Band 2: Workspace ═══ */}
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-8 mb-8">
          {/* Left: Unified action list */}
          <div ref={observeLeftCol} className="lg:self-start">
            {/* The suggestion rows are merged into unifiedItems, so both sources
                failing just makes them absent — indistinguishable from having
                none. A banner above the list keeps the rest of it usable while
                still saying what happened (CAR-204). */}
            {suggestionsLoadFailed && !suggestionsLoading && (
              <LoadErrorBanner
                className="mb-4"
                message="Couldn't load your suggestions."
                onRetry={() => { void reloadSuggestions(); }}
              />
            )}
            <UnifiedActionList
              items={unifiedItems}
              loading={!dataLoaded || suggestionsLoading}
              onComplete={handleComplete}
              onSnooze={handleSnooze}
              onDismiss={handleDismiss}
              onSave={handleSave}
              onLogInteraction={handleLogInteraction}
              onDraftEmail={handleDraftEmail}
              onNote={handleNewContactNote}
              onIntro={handleNewContactIntro}
              onOpenOnboarding={(item) => openExtensionOnboarding(item.actionItemId)}
              isEmpty={isEmpty}
              onLogConversation={() => openQuickCapture()}
              calendarConnected={calendarConnected}
              dismissedGettingStarted={dismissedGettingStarted}
              onDismissGettingStarted={dismissGettingStarted}
            />
          </div>

          {/* Right: Schedule */}
          <div>
            <TodaySchedule
              events={scheduleEvents}
              loading={scheduleLoading}
              loadFailed={scheduleError}
              onRetry={() => { setScheduleLoading(true); void loadSchedule(); }}
              calendarConnected={calendarConnected}
              availableHeight={calendarAvailableHeight}
              onLogConversation={(ev) => {
                const start = ev.startAt ? new Date(ev.startAt) : null;
                openQuickCapture({
                  contactId: ev.contactId,
                  title: ev.title,
                  date: start ? `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}` : undefined,
                  time: start ? `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}` : undefined,
                  // Coffee Chat covers video calls (CAR-242), so a Meet link
                  // still prefills a real type rather than nothing.
                  meetingType: ev.meetLink ? ConversationType.Coffee : undefined,
                });
              }}
              onEventCreated={loadSchedule}
            />
            <DiscoveryDigest />
          </div>
        </div>

        {/* ═══ Band 3: Reflection ═══ */}
        {dataLoaded && !isNewUser && (
          <NetworkingStats
            stats={homeStats}
            heatmapData={heatmapData}
            healthSummary={healthSummary}
            neglectedContacts={neglectedContacts}
            relationshipsOnTrack={relationshipsOnTrack}
            streak={streak}
            loading={band3Loading || !coreRollupsLoaded}
          />
        )}
      </main>
    </div>
  );
}
