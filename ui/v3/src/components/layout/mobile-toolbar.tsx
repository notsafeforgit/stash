import type { ComponentProps } from "react";
import { useIntl } from "react-intl";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useMobileNavigation } from "./mobile-navigation";
import { useReviewAttentionSummary } from "@/hooks/use-review-attention";
import { ReviewAttentionDot, reviewAttentionLabel } from "./review-attention";

/** Every mobile toolbar keeps navigation first, including search and selection. */
export function MobileToolbarRow({
  className,
  children,
  onNavigate,
  ...props
}: ComponentProps<"div"> & { onNavigate?: () => void }) {
  const intl = useIntl();
  const openNavigation = useMobileNavigation();
  const reviewSummary = useReviewAttentionSummary();
  const reviews = reviewSummary.total;
  const label = intl.formatMessage({
    id: "accessibility.open_navigation_menu",
    defaultMessage: "Open navigation menu",
  });
  return (
    <div
      data-mobile-toolbar-row
      className={cn(
        "mobile-toolbar-row flex h-14 items-center gap-[var(--mobile-toolbar-gap)]",
        className,
      )}
      {...props}
    >
      <Button
        variant="ghost"
        size="icon-lg"
        className="relative size-11 shrink-0"
        onClick={() => {
          onNavigate?.();
          openNavigation();
        }}
        aria-label={
          reviews
            ? `${label}, ${reviewAttentionLabel(intl, reviewSummary)}`
            : label
        }
      >
        <Menu />
        {reviews > 0 && <ReviewAttentionDot className="top-2 right-2" />}
      </Button>
      {children}
    </div>
  );
}
