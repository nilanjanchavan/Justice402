"use client";

import React, { useId, useState } from "react";

/**
 * Restrained editorial hover trigger: displays only clean underlined text at rest
 * and opens a crisp monochrome popover card on hover, focus, or click.
 */
export function HoverTopicBadge({
  label,
  badgeClassName = "text-zinc-300",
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
      className="noir-peek-group relative inline-flex items-center"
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
        className={`inline-flex items-center gap-1 border-b border-dotted border-zinc-600 hover:border-white hover:text-white text-[11px] font-mono transition-colors ${badgeClassName}`}
      >
        <span>{label}</span>
      </button>

      <div
        id={tipId}
        role="tooltip"
        className={`noir-peek-card absolute top-full z-40 mt-2 w-72 rounded-md border border-white/15 bg-[#09090c] p-3.5 shadow-2xl text-left ${
          align === "right" ? "right-0" : "left-0"
        }`}
      >
        {title && (
          <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-zinc-400 mb-2 pb-1.5 border-b border-white/10">
            {title}
          </div>
        )}
        <div className="text-xs text-zinc-300 leading-relaxed space-y-1.5">{children}</div>
      </div>
    </span>
  );
}

/**
 * Quiet in-place detail reveal inside `.noir-panel` cards.
 * Expands smoothly on card hover or keyboard focus (`focus-within` on focusable `.noir-panel` / children).
 */
export function HoverExpandDrawer({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`noir-drawer ${className}`}>
      <div>{children}</div>
    </div>
  );
}
