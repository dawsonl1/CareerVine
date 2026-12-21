"use client";

import { useState } from "react";
import Link from "next/link";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { NeglectedContact, ReachOutStatus } from "@/lib/rules/neglected";

interface NeglectedContactsProps {
  contacts: NeglectedContact[];
}

const PAGE_SIZE = 20; // 5x4 grid

// Same colors as the health donut (network-donut.tsx), so a contact reads the
// same in both places. Order matches the rule's priority order.
const STATUS_STYLE: Record<ReachOutStatus, { ring: string; label: string }> = {
  overdue: { ring: "ring-[#e05555]", label: "Overdue" },
  never: { ring: "ring-[#9e9e9e]", label: "Never contacted" },
  due_soon: { ring: "ring-[#ff9800]", label: "Due soon" },
  healthy: { ring: "ring-[#4caf50]", label: "On track" },
  no_cadence: { ring: "ring-[#e0e0e0]", label: "No cadence" },
};
const LEGEND_ORDER: ReachOutStatus[] = ["overdue", "never", "due_soon", "healthy", "no_cadence"];

const plural = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

function reachOutLabel(c: NeglectedContact): string {
  const cadence = c.follow_up_frequency_days ? ` · every ${c.follow_up_frequency_days}d` : "";
  if (c.days_since_touch === null) return `Never contacted${cadence}`;
  if (c.days_until_due === null) return `${c.days_since_touch}d since contact`;
  if (c.days_until_due < 0) return `${plural(-c.days_until_due)} overdue${cadence}`;
  if (c.days_until_due === 0) return `Due today${cadence}`;
  return `Reach out in ${plural(c.days_until_due)}${cadence}`;
}

export function NeglectedContacts({ contacts }: NeglectedContactsProps) {
  const [page, setPage] = useState(0);

  if (contacts.length === 0) {
    return (
      <div className="rounded-xl bg-surface-container-low p-4 text-center">
        <p className="text-lg text-foreground font-medium">No contacts yet</p>
        <p className="text-base text-muted-foreground mt-0.5">
          Add contacts and set a check-in cadence to see who to reach out to next
        </p>
      </div>
    );
  }

  const totalPages = Math.ceil(contacts.length / PAGE_SIZE);
  const pageContacts = contacts.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <p className="text-lg font-medium text-foreground">
          Reach out next
          <span className="text-base text-muted-foreground font-normal ml-2">
            {contacts.length}
          </span>
        </p>
        {totalPages > 1 && (
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="p-1 rounded-md hover:bg-surface-container-highest disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft className="h-4 w-4 text-muted-foreground" />
            </button>
            <span className="text-sm text-muted-foreground tabular-nums min-w-[3ch] text-center">
              {page + 1}/{totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={page === totalPages - 1}
              className="p-1 rounded-md hover:bg-surface-container-highest disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
            </button>
          </div>
        )}
      </div>

      {/* Legend: only the statuses actually in the list, in priority order */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3">
        {LEGEND_ORDER.filter((st) => contacts.some((c) => c.status === st)).map((st) => (
          <div key={st} className="flex items-center gap-1.5">
            <span className={`w-3 h-3 rounded-full ring-[2.5px] bg-transparent ${STATUS_STYLE[st].ring}`} />
            <span className="text-sm text-muted-foreground">{STATUS_STYLE[st].label}</span>
          </div>
        ))}
      </div>

      {/* Photo grid */}
      <div className="grid grid-cols-5 gap-3">
        {pageContacts.map((c) => {
          const label = reachOutLabel(c);
          const borderClass = STATUS_STYLE[c.status].ring;
          return (
            <Link
              key={c.id}
              href={`/contacts/${c.id}`}
              className="group relative flex flex-col items-center"
            >
              <ContactAvatar
                name={c.name}
                photoUrl={c.photo_url}
                className="w-14 h-14 text-lg group-hover:scale-110 transition-transform"
                ringClassName={borderClass}
              />
              {/* Tooltip on hover */}
              <div className="absolute -bottom-1 translate-y-full opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10 bg-surface-container-highest text-foreground text-sm rounded-lg px-3 py-1.5 shadow-lg whitespace-nowrap text-center">
                <p className="font-medium">{c.name}</p>
                <p className="text-xs text-muted-foreground">{label}</p>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
