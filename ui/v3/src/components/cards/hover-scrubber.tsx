import type React from "react";
import { useRef, useCallback } from "react";
import { cn } from "src/lib/utils";

interface HoverScrubberProps {
  count: number;
  onIndex: (index: number) => void;
  enabled?: boolean;
  className?: string;
  children?: React.ReactNode;
}

/**
 * Maps pointer X position over a container to a discrete index in [0, count).
 * Invokes onIndex only when the discrete index changes. Renders a thin vertical
 * indicator line driven via GPU-composited transform. Desktop-only.
 */
export const HoverScrubber: React.FC<HoverScrubberProps> = ({
  count,
  onIndex,
  enabled = true,
  className,
  children,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const lastIndexRef = useRef<number | null>(null);

  const handleMouseEnter = useCallback(() => {
    if (!enabled || !containerRef.current) return;
    rectRef.current = containerRef.current.getBoundingClientRect();
    lastIndexRef.current = null;
  }, [enabled]);

  const handleMouseLeave = useCallback(() => {
    rectRef.current = null;
    lastIndexRef.current = null;
  }, []);

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!enabled || !containerRef.current || count <= 0) return;
      let rect = rectRef.current;
      if (!rect || rect.width <= 0) {
        rect = containerRef.current.getBoundingClientRect();
        rectRef.current = rect;
      }
      if (rect.width <= 0) return;
      const ratio = Math.max(
        0,
        Math.min(1, (e.clientX - rect.left) / rect.width),
      );
      const index = Math.min(count - 1, Math.floor(ratio * count));

      if (indicatorRef.current) {
        indicatorRef.current.style.transform = `translateX(${ratio * rect.width}px)`;
      }

      if (lastIndexRef.current !== index) {
        lastIndexRef.current = index;
        onIndex(index);
      }
    },
    [enabled, count, onIndex],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: This optional pointer preview has no action; the card link and preview button remain keyboard accessible.
    <div
      ref={containerRef}
      className={cn("relative", className)}
      onMouseEnter={enabled ? handleMouseEnter : undefined}
      onMouseLeave={enabled ? handleMouseLeave : undefined}
      onMouseMove={enabled ? handleMouseMove : undefined}
    >
      {children}
      {/* Thin vertical scrub-position indicator */}
      {enabled && count > 0 && (
        <div
          ref={indicatorRef}
          className="pointer-events-none absolute inset-y-0 left-0 w-px bg-white/70 shadow will-change-transform"
          style={{ transform: "translateX(0px)" }}
        />
      )}
    </div>
  );
};
