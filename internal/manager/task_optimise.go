package manager

import (
	"context"
	"fmt"
	"time"

	"github.com/stashapp/stash/pkg/job"
	"github.com/stashapp/stash/pkg/logger"
	"github.com/stashapp/stash/pkg/sqlite"
)

type Optimiser interface {
	PruneOperationalHistory(ctx context.Context, cutoff time.Time, progress func(phase string, count int64)) (*sqlite.OperationalHistoryPruneResult, error)
	Analyze(ctx context.Context) error
	Vacuum(ctx context.Context) error
}

type OptimiseDatabaseJob struct {
	Optimiser Optimiser
}

func (j *OptimiseDatabaseJob) Execute(ctx context.Context, progress *job.Progress) error {
	logger.Info("Optimising database")
	progress.SetTotal(3)

	start := time.Now()

	var err error
	var pruneResult *sqlite.OperationalHistoryPruneResult

	progress.ExecuteTask("Pruning operational history", func() {
		cutoff := time.Now().Add(-sqlite.DefaultOperationalHistoryRetention)
		lastLoggedPhase := ""
		var lastLoggedCount int64
		pruneResult, err = j.Optimiser.PruneOperationalHistory(ctx, cutoff, func(phase string, count int64) {
			if phase != lastLoggedPhase || count-lastLoggedCount >= 50000 {
				logger.Infof("Pruning operational history (%s): %d deleted", phase, count)
				lastLoggedPhase = phase
				lastLoggedCount = count
			}
		})
		progress.Increment()
	})
	if job.IsCancelled(ctx) {
		logger.Info("Stopping due to user request")
		return nil
	}
	if err != nil {
		return fmt.Errorf("error pruning operational history: %w", err)
	}
	if pruneResult != nil && pruneResult.TotalDeleted() > 0 {
		logger.Infof(
			"Pruned operational history older than 30 days: downloads=%d receipts=%d jobs=%d attempts=%d submissions=%d translation_targets=%d",
			pruneResult.AttachmentDownloads,
			pruneResult.IngestReceipts,
			pruneResult.ArchiveJobs,
			pruneResult.ArchiveJobAttempts,
			pruneResult.ArchiveJobSubmissions,
			pruneResult.TranslationJobTargets,
		)
	}

	progress.ExecuteTask("Analyzing database", func() {
		err = j.Optimiser.Analyze(ctx)
		progress.Increment()
	})
	if job.IsCancelled(ctx) {
		logger.Info("Stopping due to user request")
		return nil
	}
	if err != nil {
		return fmt.Errorf("error analyzing database: %w", err)
	}

	progress.ExecuteTask("Vacuuming database", func() {
		err = j.Optimiser.Vacuum(ctx)
		progress.Increment()
	})
	if job.IsCancelled(ctx) {
		logger.Info("Stopping due to user request")
		return nil
	}
	if err != nil {
		return fmt.Errorf("error vacuuming database: %w", err)
	}

	elapsed := time.Since(start)
	logger.Infof("Finished optimising database after %s", elapsed)
	return nil
}
