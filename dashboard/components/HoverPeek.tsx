"use client";

import React, { useId, useState } from "react";

/**
 * Compact topic chip that hides verbose technical information at rest and smoothly
 * reveals a frosted hovercard on pointer hover, keyboard focus, or tap.
 * Escape strictly overrides hover/focus/pinned state until the user re-interacts.
 */
export function HoverTopicBadge({
  label,
  badgeClassName = "text-zinc-300 border-white/10 bg-white/[0.03]",
  title,
  children,
  align = "left",
}: {
  label: React.ReactNode;
  badgeClassName?: string;
  title?: string;
  children: React.ReactNode;
  align?: "left" | "right";
}) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const tipId = useId();

  const isVisible = !dismissed && (pinned || hovered || focused);

  return (
    <span
      className="hover-peek-group relative inline-flex items-center"
      data-open={pinned ? "true" : undefined}
      data-dismissed={dismissed ? "true" : undefined}
      onMouseEnter={() => {
        setDismissed(false);
        setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        setPinned(false);
        setDismissed(false);
      }}
      onFocus={() => {
        setDismissed(false);
        setFocused(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
          setPinned(false);
          setDismissed(false);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          setPinned(false);
          setDismissed(true);
        }
      }}
    >
      <button
        type="button"
        aria-expanded={isVisible}
        aria-controls={tipId}
        onClick={(e) => {
          e.stopPropagation();
          setDismissed(false);
          setPinned((prev) => !prev);
        }}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono transition-colors hover:border-teal-400/40 hover:text-white ${badgeClassName}`}
      >
        <span>{label}</span>
        <span aria-hidden="true" className="text-[10px] text-teal-400/80">
          ⓘ
        </span>
      </button>

      <div
        id={tipId}
        role="tooltip"
        className={`hover-peek-card absolute top-full z-40 mt-2 w-72 sm:w-80 rounded-2xl border border-teal-400/20 bg-[#0d121c]/95 backdrop-blur-xl p-3.5 shadow-2xl text-left ${
          align === "right" ? "right-0" : "left-0"
        }`}
      >
        {title && (
          <div className="text-[11px] font-mono font-semibold text-teal-300 mb-1.5 pb-1.5 border-b border-white/10">
            {title}
          </div>
        )}
        <div className="text-xs text-zinc-300 leading-relaxed space-y-1.5">{children}</div>
      </div>
    </span>
  );
}

/**
 * Smoothly expands secondary details inside a `.hynex-card` on hover or focus,
 * and includes a compact keyboard-focusable trigger so details stay reachable
 * even when cards contain no other focusable elements.
 */
export function HoverExpandDrawer({
  children,
  className = "",
  summaryLabel = "Details",
}: {
  children: React.ReactNode;
  className?: string;
  summaryLabel?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const drawerId = useId();

  return (
    <div
      className="hover-drawer-wrap"
      data-expanded={expanded ? "true" : undefined}
    >
      <div className="flex items-center justify-end">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={drawerId}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((prev) => !prev);
          }}
          className="text-[10px] font-mono text-zinc-500 hover:text-teal-300 focus-visible:text-teal-300 transition-colors"
        >
          {expanded ? `Hide ${summaryLabel} ▴` : `${summaryLabel} ▾`}
        </button>
      </div>
      <div id={drawerId} className={`hover-drawer ${className}`}>
        <div>{children}</div>
      </div>
    </div>
  );
}
