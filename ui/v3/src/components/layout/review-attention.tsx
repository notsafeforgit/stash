import { useIntl, type IntlShape } from "react-intl";
import { Badge } from "@/components/ui/badge";
import { reviewSummaryLimit } from "@/core/native-archive/review-queue-api";
import type { ReviewAttentionSummary } from "@/hooks/use-review-attention";
import { cn } from "@/lib/utils";

export function reviewAttentionLabel(
  intl: IntlShape,
  attention: number | ReviewAttentionSummary,
) {
  const summary: ReviewAttentionSummary =
    typeof attention === "number"
      ? { sources: attention, runs: 0, pauses: 0, total: attention }
      : attention;
  const count = summary.total;
  const onlySources =
    summary.sources > 0 && summary.runs === 0 && summary.pauses === 0;
  const onlyRuns =
    summary.runs > 0 && summary.sources === 0 && summary.pauses === 0;
  const onlyPauses =
    summary.pauses > 0 && summary.sources === 0 && summary.runs === 0;

  if (count >= reviewSummaryLimit) {
    const limit = reviewSummaryLimit - 1;
    if (onlySources)
      return intl.formatMessage(
        {
          id: "review_queue.attention_many",
          defaultMessage: "More than {limit} held sources to review",
        },
        { limit },
      );
    if (onlyRuns)
      return intl.formatMessage(
        {
          id: "review_queue.attention_runs_many",
          defaultMessage: "More than {limit} deferred runs to review",
        },
        { limit },
      );
    return intl.formatMessage(
      {
        id: "review_queue.attention_items_many",
        defaultMessage: "More than {limit} archive items to review",
      },
      { limit },
    );
  }
  if (onlySources)
    return intl.formatMessage(
      {
        id: "review_queue.attention",
        defaultMessage:
          "{count, plural, one {# held source} other {# held sources}} to review",
      },
      { count },
    );
  if (onlyRuns)
    return intl.formatMessage(
      {
        id: "review_queue.attention_runs",
        defaultMessage:
          "{count, plural, one {# deferred run} other {# deferred runs}} to review",
      },
      { count },
    );
  if (onlyPauses)
    return intl.formatMessage(
      {
        id: "review_queue.attention_pauses",
        defaultMessage:
          "{count, plural, one {# paused site} other {# paused sites}} to review",
      },
      { count },
    );
  return intl.formatMessage(
    {
      id: "review_queue.attention_items",
      defaultMessage:
        "{count, plural, one {# archive item} other {# archive items}} to review",
    },
    { count },
  );
}

/** Count on the navigation item that leads to the decisions. */
export function ReviewAttentionBadge({
  count,
  className,
}: {
  count?: number;
  className?: string;
}) {
  const intl = useIntl();
  if (!count) return null;
  return (
    <Badge className={className}>
      <span aria-hidden="true">
        {count >= reviewSummaryLimit ? `${reviewSummaryLimit - 1}+` : count}
      </span>
      <span className="sr-only">{reviewAttentionLabel(intl, count)}</span>
    </Badge>
  );
}

/** Marks a menu trigger whose menu holds a badged item. Its button names the
 * count in its accessible label. */
export function ReviewAttentionDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full bg-primary ring-2 ring-background",
        className,
      )}
    />
  );
}
