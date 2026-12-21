"use client";

import { useMemo, useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { Calendar, MapPin, Video, Clock, Users, X } from "lucide-react";
import { packOverlappingEvents } from "@/lib/calendar-layout";

// Single-sourced in lib/calendar-attendees (CAR-158): the same shape is read
// from the jsonb column on more than one surface, so the narrowing lives with
// the type rather than being re-cast per consumer.
export type { CalendarAttendee as ScheduleEventAttendee } from "@/lib/calendar-attendees";
import type { CalendarAttendee } from "@/lib/calendar-attendees";
import { apiSend, jsonBody } from "@/lib/api-client";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { useToast } from "@/components/ui/toast";

export interface ScheduleEvent {
  id: number;
  title: string | null;
  start_at: string;
  end_at: string;
  description: string | null;
  location: string | null;
  meet_link: string | null;
  attendees: CalendarAttendee[];
  /** Resolved contact (from attendee matching or contact_id lookup) */
  contact?: {
    id: number;
    name: string;
    photo_url: string | null;
    lastTouchLabel: string;
  };
  /** Raw contact_id from the calendar event — fallback when contact object isn't resolved */
  contact_id?: number | null;
}

export interface LogConversationEvent {
  contactId?: number;
  title?: string;
  startAt?: string;
  endAt?: string;
  meetLink?: string | null;
}

interface TodayScheduleProps {
  events: ScheduleEvent[];
  loading: boolean;
  /**
   * The events read failed. Without this the hour grid rendered empty, which
   * a connected user reads as "nothing on today" rather than "we could not
   * check" (CAR-188).
   */
  loadFailed?: boolean;
  /** Re-runs the parent's schedule load. Required when `loadFailed` is set. */
  onRetry?: () => void;
  calendarConnected: boolean;
  /** Live height of the Up Next column beside the grid, in px: the grid grows to at least match it (CAR-281). */
  availableHeight: number;
  onLogConversation?: (event: LogConversationEvent) => void;
  onEventCreated?: () => void;
}

// ── Drag-to-create types ──

interface DragState {
  startY: number;
  currentY: number;
  // Grid-hour positions, converted in the pointer handlers (where reading the
  // grid ref is allowed) so the render-time preview never touches the ref.
  startH: number;
  currentH: number;
  isDragging: boolean;
}

interface NewEventDraft {
  startHour: number;
  endHour: number;
}

const SNAP_MINUTES = 15; // Snap to 15-minute intervals

function snapToInterval(hourFrac: number): number {
  const totalMinutes = hourFrac * 60;
  const snapped = Math.round(totalMinutes / SNAP_MINUTES) * SNAP_MINUTES;
  return snapped / 60;
}

function formatTime(hourFrac: number): string {
  const hours = Math.floor(hourFrac);
  const minutes = Math.round((hourFrac - hours) * 60);
  if (hours === 0 || hours === 24) return `12:${String(minutes).padStart(2, "0")} AM`;
  const period = hours >= 12 ? "PM" : "AM";
  const h = hours > 12 ? hours - 12 : hours;
  return `${h}:${String(minutes).padStart(2, "0")} ${period}`;
}

const HOUR_HEIGHT = 52; // px per hour
const MIN_EVENT_HEIGHT = 28; // minimum event block height
const LABEL_WIDTH = 48; // width for hour labels
const TITLE_HEIGHT = 48; // approximate height of the "Today" heading + margin
const MIN_END_HOUR = 17; // the grid always runs to at least 5 PM
const MIN_EARLY_HOUR = 8; // filling height reaches back to 8 AM before it extends past 5 PM
const MAX_FILL_END_HOUR = 21; // filling height never adds rows past 9 PM; only a later event can

/**
 * Compute the minimum hour range needed to show all events.
 * 1 hour padding before earliest event, 1 hour after latest.
 * If no events, center around current hour with a small window.
 */
export function getMinHourRange(events: ScheduleEvent[]): [number, number] {
  if (events.length === 0) {
    const currentHour = new Date().getHours();
    return [Math.max(0, currentHour - 1), Math.min(24, currentHour + 4)];
  }

  let earliest = 24;
  let latest = 0;

  for (const e of events) {
    const start = new Date(e.start_at);
    const end = new Date(e.end_at);
    const startHr = start.getHours();
    let endHr = end.getHours() + (end.getMinutes() > 0 ? 1 : 0);
    // If event ends past midnight, clamp to 24 so the grid extends to cover it
    if (endHr <= startHr) endHr = 24;
    earliest = Math.min(earliest, startHr);
    latest = Math.max(latest, endHr);
  }

  return [Math.max(0, earliest - 1), Math.min(24, latest + 1)];
}

/**
 * The grid's hour range (CAR-281).
 *
 * - Always runs to at least 5 PM, and past it only when an event ends later
 *   (getMinHourRange already pads an hour after the latest event) or when the
 *   Up Next column beside it is taller than the grid would otherwise be.
 * - To match that height it reaches earlier into the morning first, down to
 *   8 AM, so extra rows go to the working day before the evening. Only then
 *   does it extend past 5 PM, and never past 9 PM: late-night rows are empty
 *   noise. Any height still left over is taken up by taller rows instead
 *   (computeHourHeight), not by more hours.
 *
 * `availableHeight` is the grid area in px; 0 means "no height to match".
 */
export function computeHourRange(
  minStart: number,
  minEnd: number,
  availableHeight: number
): [number, number] {
  const hoursNeeded = Math.ceil(Math.max(0, availableHeight) / HOUR_HEIGHT);
  let end = Math.min(24, Math.max(MIN_END_HOUR, minEnd));
  let start = Math.max(0, Math.min(minStart, end - 1));

  while (end - start < hoursNeeded && start > MIN_EARLY_HOUR) start--;
  while (end - start < hoursNeeded && end < MAX_FILL_END_HOUR) end++;

  return [start, end];
}

/**
 * Pixel height of one hour row: the standard height, stretched so the grid
 * still fills `availableHeight` once computeHourRange has stopped adding hours
 * at 9 PM (CAR-281). Never shorter than the standard height.
 */
export function computeHourHeight(start: number, end: number, availableHeight: number): number {
  const hours = Math.max(1, end - start);
  return Math.max(HOUR_HEIGHT, Math.max(0, availableHeight) / hours);
}

function formatHour(hour: number): string {
  if (hour === 0 || hour === 24) return "12 AM";
  if (hour === 12) return "12 PM";
  if (hour < 12) return `${hour} AM`;
  return `${hour - 12} PM`;
}

function formatTimeRange(startAt: string, endAt: string): string {
  const start = new Date(startAt);
  const end = new Date(endAt);
  const fmt = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${fmt(start)} – ${fmt(end)}`;
}

function formatDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
}

// ── Event Detail Popover ──

function EventPopover({
  event,
  onClose,
  onLogConversation,
}: {
  event: ScheduleEvent & { top: number; height: number; timeLabel: string };
  onClose: () => void;
  onLogConversation?: (event: LogConversationEvent) => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);

  // Close on click outside
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    // Delay to avoid the click that opened it from immediately closing it
    const timer = setTimeout(() => document.addEventListener("mousedown", handler), 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handler);
    };
  }, [onClose]);

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const meetingLink = event.meet_link;
  const attendees = (event.attendees || []).filter((a) => a.email);

  return (
    <div
      ref={popoverRef}
      // Same exposure as QuickAddCard: this sits inside the drag surface too, so
      // without the marker a mousedown on any control in here reaches the grid
      // handler. Less visibly broken than the quick-add card only because that
      // handler's first arm (data-event-block) already covers the wrapper this
      // popover is rendered beside.
      data-popover
      className="absolute z-50 bg-surface-container-high rounded-xl shadow-lg border border-outline-variant w-[300px] overflow-hidden animate-in fade-in zoom-in-95 duration-150"
      style={{
        // Beside the event block (wrapper is already offset by event.top)
        right: "calc(100% + 8px)",
        top: 0,
      }}
    >
      {/* Action bar */}
      <div className="flex items-center justify-end gap-1 px-3 pt-3 pb-1">
        {onLogConversation && (
          <button
            type="button"
            onClick={() => {
              onLogConversation({ contactId: event.contact?.id ?? event.contact_id ?? undefined, title: event.title ?? undefined, startAt: event.start_at, endAt: event.end_at, meetLink: event.meet_link });
              onClose();
            }}
            className="p-2 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-container-highest transition-colors cursor-pointer"
            title="Log conversation"
          >
            <Calendar className="h-4 w-4" />
          </button>
        )}
        {meetingLink && (
          <a
            href={meetingLink}
            target="_blank"
            rel="noopener noreferrer"
            className="p-2 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-container-highest transition-colors"
            title="Join meeting"
          >
            <Video className="h-4 w-4" />
          </a>
        )}
        <button
          type="button"
          onClick={onClose}
          className="p-2 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-container-highest transition-colors cursor-pointer"
          title="Close"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Event details */}
      <div className="px-4 pb-4">
        {/* Title */}
        <div className="flex items-start gap-2.5 mb-2">
          <div className="w-3 h-3 rounded-sm bg-primary mt-1.5 shrink-0" />
          <div>
            <p className="text-base font-medium text-foreground leading-snug">
              {event.title || "Untitled event"}
            </p>
            <p className="text-sm text-muted-foreground mt-0.5">
              {formatDate(event.start_at)} · {formatTimeRange(event.start_at, event.end_at)}
            </p>
          </div>
        </div>

        {/* Location */}
        {event.location && (
          <div className="flex items-start gap-2.5 mt-3">
            <MapPin className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
            <p className="text-sm text-muted-foreground">{event.location}</p>
          </div>
        )}

        {/* Meeting link */}
        {meetingLink && (
          <div className="flex items-start gap-2.5 mt-2">
            <Video className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
            <a
              href={meetingLink}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-primary hover:underline truncate"
            >
              Join Google Meet
            </a>
          </div>
        )}

        {/* Attendees */}
        {attendees.length > 0 && (
          <div className="flex items-start gap-2.5 mt-3">
            <Users className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              {attendees.slice(0, 5).map((a, i) => (
                <p key={i} className="text-sm text-muted-foreground truncate">
                  {a.name || a.email}
                  {a.responseStatus === "declined" && (
                    <span className="text-xs text-destructive ml-1.5">declined</span>
                  )}
                  {a.responseStatus === "tentative" && (
                    <span className="text-xs text-muted-foreground ml-1.5">maybe</span>
                  )}
                </p>
              ))}
              {attendees.length > 5 && (
                <p className="text-xs text-muted-foreground mt-0.5">
                  +{attendees.length - 5} more
                </p>
              )}
            </div>
          </div>
        )}

        {/* Description */}
        {event.description && (
          <div className="mt-3 pt-3 border-t border-outline-variant/50">
            <p className="text-sm text-muted-foreground line-clamp-4 whitespace-pre-wrap">
              {event.description}
            </p>
          </div>
        )}

        {/* Contact context */}
        {event.contact && (
          <div className="mt-3 pt-3 border-t border-outline-variant/50">
            <Link
              href={`/contacts/${event.contact.id}`}
              className="flex items-center gap-2 hover:bg-surface-container-low rounded-lg p-1.5 -mx-1.5 transition-colors"
            >
              <ContactAvatar
                name={event.contact.name}
                photoUrl={event.contact.photo_url}
                className="w-7 h-7 text-xs"
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-foreground truncate">{event.contact.name}</p>
                <p className="text-xs text-muted-foreground">{event.contact.lastTouchLabel}</p>
              </div>
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Quick-add event card ──

function QuickAddCard({
  draft,
  onSave,
  onCancel,
}: {
  draft: NewEventDraft;
  // CAR-158: widened from `void` because the only call site
  // (handleSaveNewEvent) is async. Type honesty, NOT a behaviour fix: type
  // annotations erase, so at runtime the `await` below always received a real
  // Promise and the try/catch always caught a failed create-event. The old
  // annotation made that `await` look redundant, which `await-thenable` now
  // flags and which a future cleanup could have "simplified" away — and THAT
  // would have killed the error path for real.
  onSave: (title: string, addMeet: boolean) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [addMeet, setAddMeet] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 50);
  }, []);

  // Close on click outside
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        onCancel();
      }
    };
    const timer = setTimeout(() => document.addEventListener("mousedown", handler), 0);
    return () => { clearTimeout(timer); document.removeEventListener("mousedown", handler); };
  }, [onCancel]);

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onCancel(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onCancel]);

  // Synchronous re-entry guard, not just `disabled={saving}` (CAR-190). The
  // title input fires this on every Enter keydown, which the disabled button
  // cannot gate and which key repeat delivers many of; /api/calendar/create-event
  // takes no idempotency key, so each extra call created a distinct Google
  // Calendar event, a distinct cache row, and a distinct Meet link to delete by
  // hand. `saving` is state, so it is not set until after the next render.
  const savingRef = useRef(false);

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await onSave(title || "(No title)", addMeet);
    } catch {
      setError("Failed to create event");
    } finally {
      // ALWAYS re-arm, in `finally` like every other guarded handler in the
      // app. A first draft re-armed only in `catch`, reasoning that success
      // unmounts the popover — which missed a third outcome: the parent can
      // REFUSE. Dismiss a popover mid-save, draw a second draft, and the
      // parent's own in-flight guard early-returns; the promise then resolves
      // without throwing, the catch never runs, and the second popover sat at
      // a disabled "Saving…" forever with the user's event silently never
      // created. On success these two setState calls are no-ops on an
      // unmounted component, which is why the original reasoning looked right.
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div
      ref={cardRef}
      // The marker `handleGridMouseDown` has always tested for and nothing ever
      // set (CAR-205 review). This card is a DOM descendant of the drag surface,
      // so without it EVERY mousedown inside here bubbled to that handler, hit
      // its "close any open draft" arm, and unmounted the card before the click
      // landed: Save and the Meet toggle were unreachable with a mouse, and
      // clicking into the title to move the caret discarded what you had typed.
      // Only drag-then-Enter worked, which is why every test missed it (they all
      // drive this by keyboard or by a bare synthetic click with no mousedown).
      data-popover
      className="absolute z-50 bg-surface-container-high rounded-xl shadow-lg border border-outline-variant w-[280px] overflow-hidden animate-in fade-in zoom-in-95 duration-150"
      style={{
        right: "calc(100% + 8px)",
        top: 0,
      }}
    >
      <div className="p-4">
        {/* Title input */}
        <input
          ref={inputRef}
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void handleSave(); }}
          placeholder="Add title"
          className="w-full text-lg font-medium text-foreground bg-transparent border-b-2 border-primary pb-2 placeholder:text-muted-foreground/50 focus:outline-none"
        />

        {/* Time range */}
        <div className="flex items-center gap-2 mt-3 text-sm text-muted-foreground">
          <Clock className="h-4 w-4 shrink-0" />
          <span>{formatTime(draft.startHour)} – {formatTime(draft.endHour)}</span>
        </div>

        {/* Google Meet toggle */}
        <label className="flex items-center gap-2 mt-2.5 text-sm text-muted-foreground cursor-pointer">
          <Video className="h-4 w-4 shrink-0" />
          <span className="flex-1">Add Google Meet</span>
          <input
            type="checkbox"
            checked={addMeet}
            onChange={(e) => setAddMeet(e.target.checked)}
            className="w-4 h-4 accent-primary cursor-pointer"
          />
        </label>
      </div>

      {error && <p className="text-xs text-destructive px-4 pb-1">{error}</p>}
      <div className="flex items-center justify-end gap-2 px-4 pb-3">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer rounded-full"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="px-5 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-full hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

// ── Main component ──

export function TodaySchedule({ events, loading, loadFailed = false, onRetry, calendarConnected, availableHeight, onLogConversation, onEventCreated }: TodayScheduleProps) {
  const [now, setNow] = useState(new Date());
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);
  const { error: toastError } = useToast();

  // Drag-to-create state
  const gridRef = useRef<HTMLDivElement>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [newEventDraft, setNewEventDraft] = useState<NewEventDraft | null>(null);
  /**
   * The live draft, readable from a stale closure. `handleSaveNewEvent` captures
   * the draft it was invoked for, so on a rejection it cannot otherwise tell
   * "the popover is still open and will show the inline error" from "the popover
   * was dismissed and nobody is listening" — the two need opposite handling
   * (CAR-205 review). Synced in an effect rather than during render.
   */
  const liveDraftRef = useRef<NewEventDraft | null>(null);
  useEffect(() => { liveDraftRef.current = newEventDraft; }, [newEventDraft]);

  // Update "now" every minute for the current-time indicator
  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(interval);
  }, []);

  const [minStart, minEnd] = useMemo(() => getMinHourRange(events), [events]);

  // Available height for the grid = left column height minus the title area
  const gridAvailable = Math.max(0, availableHeight - TITLE_HEIGHT);

  const [startHour, endHour] = useMemo(
    () => computeHourRange(minStart, minEnd, gridAvailable),
    [minStart, minEnd, gridAvailable]
  );

  const hourHeight = computeHourHeight(startHour, endHour, gridAvailable);
  const totalHeight = (endHour - startHour) * hourHeight;

  // Current time position
  const nowHour = now.getHours() + now.getMinutes() / 60;
  const showNowLine = nowHour >= startHour && nowHour <= endHour;
  const nowTop = (nowHour - startHour) * hourHeight;

  // Position events with side-by-side packing for overlaps
  const positionedEvents = useMemo(() => {
    const withGeometry = events.map((event) => {
      const start = new Date(event.start_at);
      const end = new Date(event.end_at);
      const startFrac = start.getHours() + start.getMinutes() / 60;
      let endFrac = end.getHours() + end.getMinutes() / 60;
      // Clamp midnight-spanning events to end of grid
      if (endFrac <= startFrac) endFrac = 24;
      const top = (startFrac - startHour) * hourHeight;
      const height = Math.max((endFrac - startFrac) * hourHeight, MIN_EVENT_HEIGHT);
      const timeLabel = start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return {
        ...event,
        top,
        height,
        timeLabel,
        startMs: start.getTime(),
        endMs: end.getTime(),
      };
    });
    const packed = packOverlappingEvents(
      withGeometry.map((e) => ({ id: e.id, startMs: e.startMs, endMs: e.endMs }))
    );
    return withGeometry.map((event) => {
      const slot = packed.get(event.id) ?? { columnIndex: 0, columnCount: 1 };
      return { ...event, columnIndex: slot.columnIndex, columnCount: slot.columnCount };
    });
  }, [events, startHour, hourHeight]);

  // ── Drag-to-create handlers ──

  const yToHour = useCallback((y: number): number => {
    if (!gridRef.current) return startHour;
    const rect = gridRef.current.getBoundingClientRect();
    const relativeY = y - rect.top;
    const raw = snapToInterval(startHour + relativeY / hourHeight);
    return Math.max(startHour, Math.min(endHour, raw));
  }, [startHour, endHour, hourHeight]);

  const handleGridMouseDown = useCallback((e: React.MouseEvent) => {
    // Only start drag on the grid background, not on events or popovers
    const target = e.target as HTMLElement;
    if (target.closest("[data-event-block]") || target.closest("[data-popover]")) return;
    if (newEventDraft) { setNewEventDraft(null); return; } // Close any open draft

    e.preventDefault(); // Prevent browser text-selection / drag that scrolls the page
    setSelectedEventId(null);
    const h = yToHour(e.clientY);
    setDragState({ startY: e.clientY, currentY: e.clientY, startH: h, currentH: h, isDragging: false });
  }, [newEventDraft, yToHour]);

  const handleGridMouseMove = useCallback((e: React.MouseEvent) => {
    if (!dragState) return;
    const dy = Math.abs(e.clientY - dragState.startY);
    if (dy > 4) {
      setDragState({ ...dragState, currentY: e.clientY, currentH: yToHour(e.clientY), isDragging: true });
    }
  }, [dragState, yToHour]);

  const handleGridMouseUp = useCallback((e: React.MouseEvent) => {
    if (!dragState) return;

    if (dragState.isDragging) {
      const h1 = yToHour(dragState.startY);
      const h2 = yToHour(e.clientY);
      const draftStart = Math.min(h1, h2);
      const draftEnd = Math.max(h1, h2);
      // Minimum 15 minutes
      const finalEnd = draftEnd - draftStart < 0.25 ? draftStart + 0.25 : draftEnd;

      // Hours only. Pixel geometry is DERIVED at render from the live `startHour`
      // (see the draft block below), never frozen here: `startHour` is a memo over
      // `events`, and now that a draft survives the post-create refresh, freezing
      // its offset let the block drift up to an hour away from the time printed on
      // its own card when that refresh changed the grid's origin (CAR-205 review).
      setNewEventDraft({ startHour: draftStart, endHour: finalEnd });
    }

    setDragState(null);
    // `startHour` dropped out with the frozen geometry: this handler now stores
    // hours only, so it no longer reads the grid origin at all.
  }, [dragState, yToHour]);

  // Drag preview dimensions. Hours are precomputed in the pointer handlers, so
  // this stays a pure render with no ref access.
  const dragPreview = useMemo(() => {
    if (!dragState?.isDragging) return null;
    const s = Math.min(dragState.startH, dragState.currentH);
    const e = Math.max(dragState.startH, dragState.currentH);
    const finalEnd = e - s < 0.25 ? s + 0.25 : e;
    return {
      top: (s - startHour) * hourHeight,
      height: (finalEnd - s) * hourHeight,
      label: `${formatTime(s)} – ${formatTime(finalEnd)}`,
    };
  }, [dragState, startHour, hourHeight]);

  // The POST chokepoint gets its own guard as well as the popover's (CAR-190):
  // this is the call that creates the Google event, so it is the one place a
  // second entry from any future caller must not get through.
  //
  // Keyed on the DRAFT, not a bare boolean. A boolean is wrong here because
  // this ref outlives the popover it guards: the popover unmounts on dismissal
  // while its request is still in flight, so a bare flag left the NEXT draft
  // refused by the PREVIOUS draft's request and the user's second event was
  // silently never created. Two different drafts are two different events and
  // must both be allowed; only a second save of the SAME draft is a duplicate.
  const creatingRef = useRef<NewEventDraft | null>(null);

  const handleSaveNewEvent = useCallback(async (title: string, addMeet: boolean) => {
    if (!newEventDraft) return;
    if (creatingRef.current === newEventDraft) return;
    creatingRef.current = newEventDraft;
    const today = new Date();
    const startDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const startMs = startDate.getTime() + newEventDraft.startHour * 60 * 60 * 1000;
    const endMs = startDate.getTime() + newEventDraft.endHour * 60 * 60 * 1000;

    try {
      await apiSend("/api/calendar/create-event", jsonBody({
        summary: title,
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(endMs).toISOString(),
        conferenceType: addMeet ? "meet" : "none",
      }));
      // Close only the draft this request was for. The popover unmounts on
      // dismissal while the request is still on the wire, so by the time this
      // resolves the user may be composing a DIFFERENT draft, and an
      // unconditional `setNewEventDraft(null)` closed that one under them
      // (CAR-205). Drafts are fresh objects per drag, so identity is the key.
      //
      // Compared against the live draft rather than `creatingRef.current`: the
      // ref still holds THIS draft whenever the next one has been drawn but not
      // yet saved, so a ref comparison would pass and close it anyway.
      setNewEventDraft((current) => (current === newEventDraft ? null : current));
      // Unconditional on purpose. The event really was created in Google
      // Calendar, so the parent must refetch whichever draft is on screen now;
      // gating this would hide a real event until some unrelated refresh.
      onEventCreated?.();
    } catch (e) {
      // An orphaned failure has nobody to report to (CAR-205 review). apiSend
      // throws, and the only handler is QuickAddCard's catch, which renders
      // "Failed to create event" into its own state. Dismiss the popover
      // mid-flight and that component is gone, so React discards the update
      // silently: no toast, no console, no unhandled rejection. The user pressed
      // Enter, closed the card, and believes the event exists. It does not.
      //
      // Only the orphaned case is handled here. While the popover is still
      // mounted its inline message and Retry are the better surface, so that
      // path rethrows and is unchanged.
      if (liveDraftRef.current !== newEventDraft) {
        toastError("Couldn't create that event. Please try again.");
        return;
      }
      throw e;
    } finally {
      // Re-arm even on success: apiSend throws on a non-2xx and the popover
      // catches it to offer a retry, so a guard that stayed latched would make
      // that retry a no-op. On success the popover has already unmounted.
      //
      // Release only our OWN claim. A superseded request clearing the ref
      // outright unlatched the newer draft's claim while its request was still
      // in flight, handing back the double-submit hole this ref exists to close.
      if (creatingRef.current === newEventDraft) creatingRef.current = null;
    }
  }, [newEventDraft, onEventCreated, toastError]);

  if (loading) {
    return (
      <div>
        <h3 className="text-[28px] font-medium text-foreground mb-8">Today</h3>
        <div className="space-y-2">
          {[1, 2].map((i) => (
            <div key={i} className="h-16 rounded-lg bg-surface-container-highest animate-pulse" />
          ))}
        </div>
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div>
        <h3 className="text-[28px] font-medium text-foreground mb-8">Today</h3>
        <LoadErrorState
          message="Couldn't load today's schedule."
          onRetry={() => onRetry?.()}
        />
      </div>
    );
  }

  return (
    <div>
      <h3 className="text-[28px] font-medium text-foreground mb-8">Today</h3>

      {!calendarConnected && !loading && (
        <Link
          href="/settings?tab=integrations"
          className="block rounded-xl border border-dashed border-outline-variant p-5 text-center hover:bg-surface-container-low transition-colors"
        >
          <Calendar className="h-8 w-8 text-muted-foreground mx-auto mb-2" />
          <p className="text-lg text-muted-foreground">
            Connect Google Calendar to see your schedule
          </p>
        </Link>
      )}

      {calendarConnected && (
        <div
          ref={gridRef}
          // Named for the tests: the drag-to-create surface is otherwise only
          // addressable as ".relative", which is a class it happens to share
          // with nothing today and could share with anything tomorrow.
          data-hour-grid
          className="relative select-none"
          style={{ height: totalHeight, cursor: dragState?.isDragging ? "ns-resize" : undefined }}
          onMouseDown={handleGridMouseDown}
          onMouseMove={handleGridMouseMove}
          onMouseUp={handleGridMouseUp}
          onMouseLeave={() => { if (dragState) setDragState(null); }}
        >
          {/* Hour grid lines + labels */}
          {Array.from({ length: endHour - startHour + 1 }, (_, i) => {
            const hour = startHour + i;
            const top = i * hourHeight;
            return (
              <div key={hour} className="absolute left-0 right-0" style={{ top }}>
                <div className="flex items-start">
                  <span
                    className="text-xs text-muted-foreground/60 tabular-nums shrink-0 -translate-y-1/2"
                    style={{ width: LABEL_WIDTH }}
                  >
                    {hour < 24 ? formatHour(hour) : ""}
                  </span>
                  <div className="flex-1 border-t border-outline-variant/30" />
                </div>
              </div>
            );
          })}

          {/* Current time indicator */}
          {showNowLine && (
            <div
              className="absolute right-0 z-20 flex items-center"
              style={{ top: nowTop, left: LABEL_WIDTH - 4 }}
            >
              <div className="w-2 h-2 rounded-full bg-destructive" />
              <div className="flex-1 border-t-2 border-destructive" />
            </div>
          )}

          {/* Event blocks */}
          {positionedEvents.map((event) => {
            const contentLeft = LABEL_WIDTH + 4;
            const colCount = event.columnCount;
            const colIndex = event.columnIndex;
            return (
            <div
              key={event.id}
              data-event-block
              className="absolute"
              style={{
                top: event.top,
                height: event.height,
                left: `calc(${contentLeft}px + (100% - ${contentLeft}px) * ${colIndex} / ${colCount})`,
                width: `calc((100% - ${contentLeft}px) / ${colCount} - 2px)`,
              }}
            >
              <div
                onClick={() => {
                  setSelectedEventId(selectedEventId === event.id ? null : event.id);
                }}
                className={`h-full rounded-lg border-l-[3px] border-primary px-3 py-1.5 overflow-hidden transition-colors cursor-pointer ${
                  selectedEventId === event.id ? "bg-primary/20" : "bg-primary/10 hover:bg-primary/15"
                }`}
              >
                <p className="text-sm font-medium text-foreground truncate leading-tight">
                  {event.title || "Untitled event"}
                </p>
                {event.height >= 40 && (
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {event.timeLabel}
                  </p>
                )}
                {event.contact && event.height >= 56 && (
                  <div className="flex items-center gap-1.5 mt-1">
                    <ContactAvatar
                      name={event.contact.name}
                      photoUrl={event.contact.photo_url}
                      className="w-5 h-5 text-[10px]"
                    />
                    <span className="text-xs text-muted-foreground truncate">
                      {event.contact.name}
                    </span>
                  </div>
                )}
              </div>

              {/* Event detail popover */}
              {selectedEventId === event.id && (
                <EventPopover
                  event={event}
                  onClose={() => setSelectedEventId(null)}
                  onLogConversation={onLogConversation}
                />
              )}
            </div>
            );
          })}

          {/* Drag preview */}
          {dragPreview && (
            <div
              className="absolute rounded-lg bg-primary/20 border-2 border-dashed border-primary/50 px-3 py-1.5 pointer-events-none"
              style={{
                top: dragPreview.top,
                height: dragPreview.height,
                left: LABEL_WIDTH + 4,
                right: 0,
              }}
            >
              <p className="text-xs font-medium text-primary">{dragPreview.label}</p>
            </div>
          )}

          {/* New event draft + quick-add card */}
          {newEventDraft && (
            <div
              className="absolute"
              style={{
                // Derived from the live origin, like dragPreview and positionedEvents.
                top: (newEventDraft.startHour - startHour) * hourHeight,
                height: (newEventDraft.endHour - newEventDraft.startHour) * hourHeight,
                left: LABEL_WIDTH + 4,
                right: 0,
              }}
            >
              <div className="h-full rounded-lg bg-primary/15 border-l-[3px] border-primary px-3 py-1.5">
                <p className="text-xs font-medium text-primary">(No title)</p>
                <p className="text-xs text-primary/70">
                  {formatTime(newEventDraft.startHour)} – {formatTime(newEventDraft.endHour)}
                </p>
              </div>
              <QuickAddCard
                draft={newEventDraft}
                onSave={handleSaveNewEvent}
                onCancel={() => setNewEventDraft(null)}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
