"use client";

import React, { useId, useState } from "react";

/**
 * Compact topic chip that hides verbose technical information at rest and smoothly
 * reveals a frosted hovercard on pointer hover, keyboard focus, or tap.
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
  const tipId = useId();

  return (
    <span
      className="hover-peek-group relative inline-flex items-center"
      data-open={pinned ? "true" : undefined}
      onMouseLeave={() => setPinned(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setPinned(false);
      }}
    >
      <button
        type="button"
        aria-expanded={pinned}
        aria-controls={tipId}
        onClick={(e) => {
          e.stopPropagation();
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
 * Smoothly expands secondary details inside a `.hynex-card` when hovered or focused.
 */
export function HoverExpandDrawer({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`hover-drawer ${className}`}>
      <div>{children}</div>
    </div>
  );
}

