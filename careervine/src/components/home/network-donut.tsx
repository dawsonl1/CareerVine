"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { useCursorTooltip } from "@/components/ui/cursor-tooltip";

interface NetworkHealthData {
  healthy: number;
  dueSoon: number;
  overdue: number;
  neverContacted: number;
  noCadence: number;
  total: number;
}

interface NetworkDonutProps {
  data: NetworkHealthData;
}

const SEGMENTS = [
  { key: "healthy" as const, color: "#4caf50", label: "Healthy", description: "Contacted on schedule" },
  { key: "dueSoon" as const, color: "#ff9800", label: "Due soon", description: "Check-in coming up" },
  { key: "overdue" as const, color: "#e05555", label: "Overdue", description: "Past their check-in date" },
  { key: "neverContacted" as const, color: "#9e9e9e", label: "Never contacted", description: "Added but never reached out to" },
  { key: "noCadence" as const, color: "#e0e0e0", label: "No cadence", description: "No check-in schedule set" },
];

export function NetworkDonut({ data }: NetworkDonutProps) {
  const [hoveredSegment, setHoveredSegment] = useState<string | null>(null);
  // Seed the tooltip's initial position from the enter event (not by reading a
  // ref during render); handleMouseMove takes over imperatively on subsequent moves.
  const [tipPos, setTipPos] = useState({ x: 0, y: 0 });
  const { tooltipRef, handleMouseMove } = useCursorTooltip();

  if (data.total === 0) return null;

  const size = 200;
  const strokeWidth = 24;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const center = size / 2;

  // Cumulative dash offset without a mutable accumulator (each arc starts where
  // the prior visible arcs ended). Functional so nothing is reassigned mid-render.
  const visibleSegments = SEGMENTS.map((seg) => {
    const value = data[seg.key];
    const pct = data.total > 0 ? value / data.total : 0;
    return { ...seg, value, pct, dashLength: pct * circumference };
  }).filter((a) => a.value > 0);
  const arcs = visibleSegments.map((seg, i) => {
    const dashOffset = -visibleSegments
      .slice(0, i)
      .reduce((sum, s) => sum + s.dashLength, 0);
    return { ...seg, dashOffset };
  });

  const hoveredArc = hoveredSegment ? arcs.find((a) => a.key === hoveredSegment) : null;

  return (
    <div className="flex flex-col items-center gap-3">
      <div className="relative" style={{ width: size, height: size }} onMouseMove={handleMouseMove}>
        <svg width={size} height={size} className="-rotate-90 overflow-visible">
          {arcs.map((arc) => (
            <circle
              key={arc.key}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={arc.color}
              strokeWidth={hoveredSegment === arc.key ? strokeWidth + 4 : strokeWidth}
              strokeDasharray={`${arc.dashLength} ${circumference - arc.dashLength}`}
              strokeDashoffset={arc.dashOffset}
              className="transition-all duration-200 cursor-default"
              onMouseEnter={(e) => {
                setTipPos({ x: e.clientX, y: e.clientY });
                setHoveredSegment(arc.key);
              }}
              onMouseLeave={() => setHoveredSegment(null)}
            />
          ))}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <span className="text-3xl font-semibold text-foreground">{data.total}</span>
        </div>

        {hoveredArc && createPortal(
          <div
            ref={tooltipRef}
            className="fixed z-[9999] px-4 py-2.5 rounded-xl bg-surface-container-highest border border-outline-variant shadow-lg pointer-events-none"
            style={{ left: tipPos.x + 14, top: tipPos.y - 60 }}
          >
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full" style={{ backgroundColor: hoveredArc.color }} />
              <span className="text-sm font-medium text-foreground">{hoveredArc.label}</span>
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              {hoveredArc.value} contact{hoveredArc.value !== 1 ? "s" : ""} · {Math.round(hoveredArc.pct * 100)}%
            </p>
            <p className="text-xs text-muted-foreground/70 mt-0.5">
              {hoveredArc.description}
            </p>
          </div>,
          // body-portal: hover tooltip for a chart arc, text only, nothing focusable.
          document.body
        )}
      </div>

      {/* Legend: one segment per line, pinned to the left edge under the chart */}
      <div className="self-start flex flex-col items-start gap-1.5">
        {arcs.map((arc) => (
          <span key={arc.key} className="flex items-center gap-2 text-sm text-muted-foreground">
            <span
              className="inline-block w-3 h-3 rounded-full"
              style={{ backgroundColor: arc.color }}
            />
            {Math.round(arc.pct * 100)}% {arc.label}
          </span>
        ))}
      </div>
    </div>
  );
}
