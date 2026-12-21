"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { TrendingUp, TrendingDown } from "lucide-react";
import { useCursorTooltip } from "@/components/ui/cursor-tooltip";

export interface StatCard {
  label: string;
  value: number;
  previousValue: number;
  isPercentage?: boolean;
  tooltipLines?: string[];
}

interface StatCountersProps {
  stats: StatCard[];
}

function TrendArrow({ current, previous }: { current: number; previous: number }) {
  const diff = current - previous;
  if (diff > 0) return <TrendingUp className="h-6 w-6 text-primary" />;
  if (diff < 0) return <TrendingDown className="h-6 w-6 text-destructive" />;
  // A flat week shows no mark at all: a dash read as a glyph with no meaning.
  return null;
}

export function StatCounters({ stats }: StatCountersProps) {
  const [hoveredStat, setHoveredStat] = useState<string | null>(null);
  // Seed the tooltip's initial position from the enter event (not by reading a
  // ref during render); handleMouseMove takes over imperatively on subsequent moves.
  const [tipPos, setTipPos] = useState({ x: 0, y: 0 });
  const { tooltipRef, handleMouseMove } = useCursorTooltip();

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
      {stats.map((stat) => {
        const diff = stat.value - stat.previousValue;
        const hasTooltip = stat.tooltipLines && stat.tooltipLines.length > 0;
        return (
          <div
            key={stat.label}
            className={`rounded-xl bg-surface-container-low px-7 py-6 relative ${hasTooltip ? "cursor-default" : ""}`}
            onMouseEnter={(e) => {
              if (hasTooltip) {
                setTipPos({ x: e.clientX, y: e.clientY });
                setHoveredStat(stat.label);
              }
            }}
            onMouseLeave={() => setHoveredStat(null)}
            onMouseMove={hasTooltip ? handleMouseMove : undefined}
          >
            {hoveredStat === stat.label && stat.tooltipLines && (
              createPortal(
                <div
                  ref={tooltipRef}
                  className="fixed z-[9999] px-4 py-3 rounded-xl bg-surface-container-highest border border-outline-variant shadow-lg min-w-[220px] pointer-events-none"
                  style={{ left: tipPos.x + 14, top: tipPos.y - 60 }}
                >
                  {stat.tooltipLines.map((line, i) => (
                    <p key={i} className="text-sm text-foreground whitespace-nowrap">
                      {line}
                    </p>
                  ))}
                </div>,
                // body-portal: hover tooltip, text only, nothing focusable inside.
                document.body
              )
            )}
            <div className="flex items-center gap-2.5">
              <span className="text-5xl font-semibold text-foreground tabular-nums">
                {stat.value}{stat.isPercentage ? "%" : ""}
              </span>
              <TrendArrow current={stat.value} previous={stat.previousValue} />
            </div>
            <p className="text-lg text-muted-foreground mt-1.5">{stat.label}</p>
            {diff !== 0 && (
              <p className={`text-base mt-0.5 ${diff > 0 ? "text-primary" : "text-destructive"}`}>
                {diff > 0 ? "+" : ""}
                {diff}{stat.isPercentage ? "%" : ""} vs prior 7 days
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
