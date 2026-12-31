import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { useMsg } from "@/hooks/message";
import {
  createSourceRunAdminAPI,
  type SourcePacingState,
  type SourceRunAdminAPI,
} from "@/core/native-archive/source-run-admin-api";
import { refreshReviewAttention } from "@/hooks/use-review-attention";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ActivityTime, useActivityRead } from "./activity/shared";

function formatScopeLabel(scope: string): string {
  const known: Record<string, string> = {
    "service:twitter": "Twitter / X",
    "service:reddit": "Reddit",
    "service:redgifs": "Redgifs",
    "service:instagram": "Instagram",
    "service:bluesky": "Bluesky",
    "service:tiktok": "TikTok",
    "service:imgur": "Imgur",
    "mirror:coomer": "Coomer",
    "mirror:kemono": "Kemono",
  };
  return known[scope] ?? scope.replace(/^(service|host|mirror):/, "");
}

function PausedScopeAlert({
  item,
  api,
  onResumed,
}: {
  item: SourcePacingState;
  api: SourceRunAdminAPI;
  onResumed: () => void;
}) {
  const msg = useMsg();
  const intl = useIntl();
  const [requeueDeferred, setRequeueDeferred] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const checkboxId = `resume-requeue-${item.scope.replace(/[^a-z0-9_-]/gi, "-")}`;
  const label = formatScopeLabel(item.scope);
  const reasonLabel =
    item.reason === "challenge"
      ? msg(
          "source_pacing.reason_challenge",
          "Paused after a website verification challenge",
        )
      : msg(
          "source_pacing.reason_authentication",
          "Paused after an authentication failure",
        );

  async function resume() {
    setBusy(true);
    setError(false);
    try {
      const result = await api.resumeSourcePacing(item.scope, requeueDeferred);
      refreshReviewAttention();
      toast.success(
        result.requeued_runs > 0
          ? intl.formatMessage(
              {
                id: "source_pacing.resumed_with_requeued",
                defaultMessage:
                  "Resumed {site} and requeued {count, plural, one {# deferred run} other {# deferred runs}}",
              },
              { site: label, count: result.requeued_runs },
            )
          : intl.formatMessage(
              {
                id: "source_pacing.resumed",
                defaultMessage: "Resumed {site}",
              },
              { site: label },
            ),
      );
      onResumed();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Alert variant="destructive">
      <AlertTitle>
        {intl.formatMessage(
          {
            id: "source_pacing.paused_title",
            defaultMessage: "{site} fetching is paused",
          },
          { site: label },
        )}
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>
          {reasonLabel}
          {item.available_at && (
            <>
              {" · "}
              {msg("source_pacing.paused_until", "Paused until")}{" "}
              <ActivityTime value={item.available_at} />
            </>
          )}
        </p>
        <div className="flex items-center gap-2">
          <Checkbox
            id={checkboxId}
            checked={requeueDeferred}
            disabled={busy}
            onCheckedChange={(checked) => setRequeueDeferred(checked)}
          />
          <Label htmlFor={checkboxId} className="text-sm font-normal">
            {msg(
              "source_pacing.requeue_deferred",
              "Also requeue deferred runs on this site",
            )}
          </Label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void resume()}
          >
            {msg("source_pacing.resume_site", "Resume site")}
          </Button>
          {busy && (
            <Spinner
              aria-label={msg("source_pacing.resuming", "Resuming site")}
            />
          )}
        </div>
        {error && (
          <p className="text-xs">
            {msg(
              "source_pacing.resume_failed",
              "Could not resume this site. Refresh and try again.",
            )}
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function SourcePacingBanner({
  refresh,
  api: providedApi,
  onResumed,
}: {
  refresh: number;
  api?: SourceRunAdminAPI;
  onResumed: () => void;
}) {
  const [fallbackApi] = useState(() => createSourceRunAdminAPI());
  const api = providedApi ?? fallbackApi;
  const load = useCallback(
    (signal: AbortSignal) => api.sourcePacing(signal),
    [api],
  );
  const read = useActivityRead("source-pacing", load, refresh);
  const paused = (read.current ?? []).filter(
    (item) =>
      item.paused &&
      (item.reason === "authentication" || item.reason === "challenge"),
  );
  if (paused.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      {paused.map((item) => (
        <PausedScopeAlert
          key={item.scope}
          item={item}
          api={api}
          onResumed={onResumed}
        />
      ))}
    </div>
  );
}
