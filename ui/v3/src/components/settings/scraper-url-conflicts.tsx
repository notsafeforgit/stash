import {
  useApolloClient,
  useMutation,
  useSubscription,
} from "@apollo/client/react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { FormattedMessage, useIntl } from "react-intl";
import { Badge } from "src/components/ui/badge";
import { Button } from "src/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "src/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "src/components/ui/tooltip";
import * as GQL from "src/core/generated-graphql";
import { useToast } from "src/hooks/toast";

export type ScraperURLConflict =
  GQL.ScraperUrlConflictsQuery["scraperURLConflicts"][number];
type ConflictSide = GQL.ScraperUrlConflictSideDataFragment;
type ConflictPackage = NonNullable<ConflictSide["package"]>;

export interface IPatternConflicts {
  pattern: ConflictSide;
  conflictsWith: ConflictSide[];
}

export function findConflicts(
  conflicts: ScraperURLConflict[] | undefined,
  contentType: GQL.ScrapeContentType,
  scraperID: string,
  url: string,
): IPatternConflicts | undefined {
  const isPattern = (s: ConflictSide) =>
    s.scraper_id === scraperID && s.pattern === url;

  let pattern: ConflictSide | undefined;
  const conflictsWith: ConflictSide[] = [];
  for (const c of conflicts ?? []) {
    if (c.type !== contentType) continue;
    const pairs: [ConflictSide, ConflictSide][] = [
      [c.scraper, c.other],
      [c.other, c.scraper],
    ];
    for (const [side, other] of pairs) {
      if (isPattern(side)) {
        pattern = side;
        conflictsWith.push(other);
      }
    }
  }

  return pattern ? { pattern, conflictsWith } : undefined;
}

// Marks packages older than the newest package in the conflict group.
// Returns none unless every side has a dated package so the hint isn't misleading.
function olderScraperIDs(sides: ConflictSide[]) {
  const dates = sides.map((s) => s.package?.package.date);
  if (dates.some((d) => !d)) return new Set<string>();

  const times = dates.map((d) => new Date(d!).getTime());
  const newest = Math.max(...times);
  return new Set(
    sides
      .filter((_, i) => (times[i] ?? newest) < newest)
      .map((s) => s.scraper_id),
  );
}

function ConflictSideDetails({
  side,
  older,
  disabled,
  onUninstall,
}: {
  side: ConflictSide;
  older: boolean;
  disabled: boolean;
  onUninstall: (pkg: ConflictPackage) => void;
}) {
  const intl = useIntl();
  const { package: pkg, scraper_name: name } = side;

  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm font-medium">{name}</strong>
        {older && (
          <Badge
            variant="outline"
            className="border-amber-500/40 text-amber-600 dark:text-amber-400"
          >
            <FormattedMessage
              id="config.scraping.url_conflict.older"
              defaultMessage="Older package"
            />
          </Badge>
        )}
      </div>
      <div>
        <code className="break-all text-xs" data-selectable-text>
          {side.pattern}
        </code>
      </div>
      {pkg ? (
        <>
          <div className="text-xs text-muted-foreground">
            {pkg.package.version ?? pkg.package.package_id}
            {pkg.package.date &&
              ` (${intl.formatDate(new Date(pkg.package.date), { timeZone: "utc" })})`}
          </div>
          <div className="pt-1">
            <Button
              type="button"
              size="sm"
              variant={older ? "destructive" : "secondary"}
              disabled={disabled}
              onClick={() => onUninstall(pkg)}
            >
              <Trash2 data-icon="inline-start" />
              <span>
                <FormattedMessage
                  id="config.scraping.url_conflict.uninstall"
                  defaultMessage="Uninstall {name}"
                  values={{ name }}
                />
              </span>
            </Button>
          </div>
        </>
      ) : (
        <div className="text-xs text-muted-foreground">
          <FormattedMessage
            id="config.scraping.url_conflict.no_package"
            defaultMessage="This scraper was not installed from a package: it must be removed manually."
          />
        </div>
      )}
    </div>
  );
}

function ScraperConflictDialog({
  conflicts,
  onClose,
  onResolved,
}: {
  conflicts: IPatternConflicts;
  onClose: () => void;
  onResolved: () => void;
}) {
  const intl = useIntl();
  const Toast = useToast();
  const apolloClient = useApolloClient();
  const [uninstallTarget, setUninstallTarget] = useState<{
    name: string;
    pkg: ConflictPackage;
  } | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const [uninstallScraperPackages] = useMutation(
    GQL.UninstallScraperPackagesDocument,
  );

  function finishJob(jobId: string, error?: string | null) {
    if (activeJobIdRef.current !== jobId) return;
    activeJobIdRef.current = null;
    setActiveJobId(null);
    if (error) {
      Toast.error(error);
    } else {
      Toast.success(
        intl.formatMessage({
          id: "package_manager.uninstall_complete",
          defaultMessage: "Package uninstall complete",
        }),
      );
      onResolved();
      onClose();
    }
  }

  useSubscription(GQL.JobsLifecycleSubscribeDocument, {
    skip: !activeJobId,
    fetchPolicy: "no-cache",
    onData: ({ data: payload }) => {
      const event = payload.data?.jobsLifecycleSubscribe;
      if (!event || event.type !== GQL.JobStatusUpdateType.Remove) return;
      finishJob(event.job.id, event.job.error);
    },
  });

  const sides = [conflicts.pattern, ...conflicts.conflictsWith];
  const older = olderScraperIDs(sides);
  const siblings = uninstallTarget?.pkg.sibling_scraper_ids ?? [];
  const busy = activeJobId !== null;

  async function confirmUninstall() {
    if (!uninstallTarget) return;
    const { package_id, sourceURL } = uninstallTarget.pkg.package;
    setUninstallTarget(null);
    try {
      const r = await uninstallScraperPackages({
        variables: { packages: [{ id: package_id, sourceURL }] },
      });
      const jobId = r.data?.uninstallPackages;
      if (!jobId) return;
      activeJobIdRef.current = jobId;
      setActiveJobId(jobId);

      const { data } = await apolloClient.query({
        query: GQL.FindJobDocument,
        variables: { input: { id: jobId } },
        fetchPolicy: "network-only",
      });
      const found = data?.findJob;
      const terminal =
        !found ||
        found.status === GQL.JobStatus.Finished ||
        found.status === GQL.JobStatus.Failed ||
        found.status === GQL.JobStatus.Cancelled ||
        found.status === GQL.JobStatus.Interrupted;
      if (terminal) {
        finishJob(
          jobId,
          found
            ? found.error
            : intl.formatMessage({
                id: "job.outcome_unavailable",
                defaultMessage: "The job outcome could not be confirmed.",
              }),
        );
      }
    } catch (e) {
      Toast.error(e);
    }
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) onClose();
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-amber-500" />
              <FormattedMessage
                id="config.scraping.url_conflict.heading"
                defaultMessage="Conflicting URL patterns"
              />
            </DialogTitle>
            <DialogDescription>
              <FormattedMessage
                id="config.scraping.url_conflict.description"
                defaultMessage="These installed scrapers declare URL patterns that overlap, so Stash cannot reliably choose between them when scraping by URL. This often happens when a scraper is replaced or consolidated upstream. Uninstalling the one with the older package is usually the correct fix."
              />
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {sides.map((side) => (
              <ConflictSideDetails
                key={`${side.scraper_id}:${side.pattern}`}
                side={side}
                older={older.has(side.scraper_id)}
                disabled={busy}
                onUninstall={(pkg) =>
                  setUninstallTarget({ name: side.scraper_name, pkg })
                }
              />
            ))}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={onClose}
            >
              <FormattedMessage id="actions.close" defaultMessage="Close" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <FormattedMessage
                id="config.scraping.url_conflict.heading"
                defaultMessage="Conflicting URL patterns"
              />
            </DialogTitle>
            <DialogDescription>
              <FormattedMessage
                id="config.scraping.url_conflict.confirm_uninstall"
                defaultMessage="Are you sure you want to uninstall {name}?{siblingCount, plural, =0 {} other { This will also remove: {siblings}}}"
                values={{
                  name: uninstallTarget?.name ?? "",
                  siblings: siblings.join(", "),
                  siblingCount: siblings.length,
                }}
              />
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setUninstallTarget(null)}
            >
              <FormattedMessage id="actions.cancel" defaultMessage="Cancel" />
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void confirmUninstall()}
            >
              <FormattedMessage id="actions.confirm" defaultMessage="Confirm" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function ConflictBadge({
  conflicts,
  onResolved,
}: {
  conflicts: IPatternConflicts;
  onResolved: () => void;
}) {
  const intl = useIntl();
  const [showDialog, setShowDialog] = useState(false);

  const names = [
    ...new Set(conflicts.conflictsWith.map((s) => s.scraper_name)),
  ];
  const tooltip = intl.formatMessage(
    {
      id: "config.scraping.url_conflict.tooltip",
      defaultMessage:
        "This URL pattern overlaps with a pattern from {names}. Click for details",
    },
    { names: intl.formatList(names) },
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-amber-500 hover:text-amber-600 dark:hover:text-amber-400"
              aria-label={tooltip}
              onClick={() => setShowDialog(true)}
            />
          }
        >
          <AlertTriangle />
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
      {showDialog && (
        <ScraperConflictDialog
          conflicts={conflicts}
          onClose={() => setShowDialog(false)}
          onResolved={onResolved}
        />
      )}
    </>
  );
}
