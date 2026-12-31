import { useState } from "react";
import { useIntl } from "react-intl";
import { useMsg } from "@/hooks/message";
import { NativeArchiveError } from "@/core/native-archive/client";
import {
  createSourceRunAdminAPI,
  type ReviewedSourceRun,
  type SourceRunAdminAPI,
} from "@/core/native-archive/source-run-admin-api";
import type { RunActivity } from "@/core/native-archive/activity-schema";
import { refreshReviewAttention } from "@/hooks/use-review-attention";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { toast } from "@/components/ui/toast";

const recheckableErrors = new Set([
  "access_denied",
  "account_not_found",
  "account_suspended",
  "account_unavailable",
  "account_deleted",
]);

export function useRunErrorExplanation(errorCode: string): string | undefined {
  const msg = useMsg();
  const intl = useIntl();
  const explanations: Record<string, string> = {
    source_rejected: msg(
      "archive_activity.error_source_rejected",
      "The website rejected this scrape request. Retrying resumes from saved progress without redownloading completed files.",
    ),
    source_access_or_configuration: msg(
      "archive_activity.error_source_access_or_configuration",
      "The worker could not access the source or its profile configuration. Check credentials or source settings, then retry or cancel.",
    ),
    source_history_limit: msg(
      "archive_activity.error_source_history_limit",
      "The run paused at its configured history limit. Retrying continues from the saved cursor while respecting site pacing.",
    ),
    outbox_capacity: msg(
      "archive_activity.error_outbox_capacity",
      "The local producer outbox reached its capacity limit. Retry once queued uploads have drained.",
    ),
    authentication: msg(
      "archive_activity.error_authentication",
      "The website rejected the session credentials. Refresh cookies for this site, then resume the site or retry.",
    ),
    challenge: msg(
      "archive_activity.error_challenge",
      "The website presented a verification challenge. Resolve the challenge and refresh cookies, then resume the site or retry.",
    ),
    access_denied: msg(
      "archive_activity.error_access_denied",
      "Access was denied by the website. If you refreshed cookies or regained access, recheck now.",
    ),
    account_not_found: msg(
      "archive_activity.error_account_not_found",
      "The website reported this account as missing. It is scheduled for a later recheck unless you recheck now or retire the source.",
    ),
    account_suspended: msg(
      "archive_activity.error_account_suspended",
      "The website reported this account as suspended. It is scheduled for a later recheck unless you recheck now or retire the source.",
    ),
    account_unavailable: msg(
      "archive_activity.error_account_unavailable",
      "The website reported this account as unavailable. It is scheduled for a later recheck unless you recheck now or retire the source.",
    ),
    account_deleted: msg(
      "archive_activity.error_account_deleted",
      "The website reported this account as deleted. Retire the source to stop all future retries.",
    ),
    rate_limited: msg(
      "archive_activity.error_rate_limited",
      "The website rate-limited requests; the run will resume automatically after its cooldown.",
    ),
    source_download_failed: msg(
      "archive_activity.error_source_download_failed",
      "The worker failed to fetch media or page data from the website and scheduled a retry.",
    ),
    lease_expired: msg(
      "archive_activity.error_lease_expired",
      "The previous worker attempt timed out before reporting completion and will be retried.",
    ),
  };
  return errorCode ? explanations[errorCode] : undefined;
}

export function canReviewRun(run: Pick<RunActivity, "state" | "error_code">) {
  const retry =
    run.state === "deferred" ||
    (run.state === "queued" && run.error_code === "outbox_capacity");
  const recheck =
    run.state === "queued" && recheckableErrors.has(run.error_code);
  const cancel =
    run.state === "deferred" ||
    run.state === "queued" ||
    run.state === "running";
  return { retry, recheck, cancel, any: retry || recheck || cancel };
}

export function SourceRunActions({
  run,
  api: providedApi,
  onResolved,
}: {
  run: Pick<
    RunActivity,
    "uuid" | "revision" | "state" | "error_code" | "collection_label"
  >;
  api?: SourceRunAdminAPI;
  onResolved: (updated: ReviewedSourceRun) => void;
}) {
  const msg = useMsg();
  const intl = useIntl();
  const [fallbackApi] = useState(() => createSourceRunAdminAPI());
  const api = providedApi ?? fallbackApi;
  const [busy, setBusy] = useState<
    "retry" | "recheck" | "cancel" | "retire" | null
  >(null);
  const [error, setError] = useState<unknown>();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [retireOpen, setRetireOpen] = useState(false);

  const actions = canReviewRun(run);
  if (!actions.any) return null;

  async function submit(
    kind: "retry" | "recheck" | "cancel" | "retire",
    input: {
      expected_revision: number;
      action: "retry" | "cancel";
      credentials_repaired?: boolean;
      retire_source?: boolean;
    },
  ) {
    setBusy(kind);
    setError(undefined);
    try {
      const updated = await api.reviewRun(run.uuid, input);
      refreshReviewAttention();
      if (kind === "retire") {
        setRetireOpen(false);
        toast.success(
          msg(
            "archive_activity.source_retired",
            "Source retired and pending runs cancelled",
          ),
        );
      } else if (kind === "cancel") {
        setCancelOpen(false);
        toast.success(
          msg("archive_activity.run_cancelled", "Scrape run cancelled"),
        );
      } else if (kind === "recheck") {
        toast.success(
          msg(
            "archive_activity.run_recheck_queued",
            "Scrape run queued for immediate recheck",
          ),
        );
      } else {
        toast.success(
          msg("archive_activity.run_requeued", "Scrape run queued for retry"),
        );
      }
      onResolved(updated);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  }

  const isConflict =
    error instanceof NativeArchiveError && error.status === 409;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {actions.retry && (
          <Button
            disabled={busy !== null}
            onClick={() =>
              void submit("retry", {
                expected_revision: run.revision,
                action: "retry",
              })
            }
          >
            {msg("archive_activity.retry_run", "Retry run")}
          </Button>
        )}
        {actions.recheck && (
          <Button
            variant="outline"
            disabled={busy !== null}
            onClick={() =>
              void submit("recheck", {
                expected_revision: run.revision,
                action: "retry",
                credentials_repaired: true,
              })
            }
          >
            {msg(
              "archive_activity.recheck_now",
              "Recheck now (credentials repaired)",
            )}
          </Button>
        )}
        {actions.cancel && (
          <>
            <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
              <AlertDialogTrigger
                render={<Button variant="outline" disabled={busy !== null} />}
              >
                {msg("archive_activity.cancel_run", "Cancel run")}
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {msg(
                      "archive_activity.cancel_run_title",
                      "Cancel this scrape run?",
                    )}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {intl.formatMessage(
                      {
                        id: "archive_activity.cancel_run_description",
                        defaultMessage:
                          "This permanently cancels the run for {label}. Already downloaded files stay in your library, but pending windows will not resume automatically.",
                      },
                      { label: run.collection_label },
                    )}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose
                    render={
                      <Button variant="outline" disabled={busy !== null} />
                    }
                  >
                    {msg("archive_activity.keep_run", "Keep run")}
                  </AlertDialogClose>
                  <Button
                    variant="destructive"
                    disabled={busy !== null}
                    onClick={() =>
                      void submit("cancel", {
                        expected_revision: run.revision,
                        action: "cancel",
                      })
                    }
                  >
                    {msg("archive_activity.confirm_cancel_run", "Cancel run")}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <AlertDialog open={retireOpen} onOpenChange={setRetireOpen}>
              <AlertDialogTrigger
                render={
                  <Button variant="destructive" disabled={busy !== null} />
                }
              >
                {msg("archive_activity.retire_source", "Retire source")}
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {msg(
                      "archive_activity.retire_source_title",
                      "Retire this source and stop all retries?",
                    )}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {intl.formatMessage(
                      {
                        id: "archive_activity.retire_source_description",
                        defaultMessage:
                          "Turns off automatic monitoring, marks {label} as retired, and cancels this run along with any other queued, deferred, or running scrapes for it. Already downloaded media and history stay in your library.",
                      },
                      { label: run.collection_label },
                    )}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose
                    render={
                      <Button variant="outline" disabled={busy !== null} />
                    }
                  >
                    {msg("archive_activity.keep_source", "Keep source")}
                  </AlertDialogClose>
                  <Button
                    variant="destructive"
                    disabled={busy !== null}
                    onClick={() =>
                      void submit("retire", {
                        expected_revision: run.revision,
                        action: "cancel",
                        retire_source: true,
                      })
                    }
                  >
                    {msg(
                      "archive_activity.confirm_retire_source",
                      "Retire source",
                    )}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )}
        {busy !== null && (
          <Spinner
            aria-label={msg(
              "archive_activity.saving_run_decision",
              "Updating scrape run",
            )}
          />
        )}
      </div>
      {error !== undefined && (
        <Alert variant="destructive">
          <AlertTitle>
            {isConflict
              ? msg(
                  "archive_activity.run_conflict_title",
                  "This run changed while you were reviewing it",
                )
              : msg(
                  "archive_activity.run_action_failed",
                  "Could not update scrape run",
                )}
          </AlertTitle>
          <AlertDescription>
            <p>
              {isConflict
                ? msg(
                    "archive_activity.run_conflict_help",
                    "A worker updated this run. Refresh to load its latest state before taking action.",
                  )
                : msg(
                    "archive_activity.run_action_failed_help",
                    "Check your connection and Stash permissions, then try again.",
                  )}
            </p>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
