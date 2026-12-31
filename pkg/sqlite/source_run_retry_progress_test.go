package sqlite_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stretchr/testify/require"
)

func TestSourceRunReviewDrainedOutboxPreservesCrawlAndSharedPacing(t *testing.T) {
	f := newSourceRunFixture(t)
	run := f.claim(t, f.submit(t, f.request()))
	progress := models.SourceRunProgress{ItemsSeen: 9000, FilesCompleted: 18, Cursor: "page-93"}
	_, err := f.coordinator.Progress(t.Context(), f.token, run.Lease(), progress)
	require.NoError(t, err)
	run, err = f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "retry", ErrorCode: "outbox_capacity"})
	require.NoError(t, err)
	require.True(t, run.AvailableAt.After(f.now))
	require.Zero(t, run.Failures, "local queue capacity must not consume website retries")
	require.Equal(t, 30*time.Second, run.AvailableAt.Sub(f.now))
	attempts, err := f.coordinator.Attempts(t.Context(), f.token, run.UUID, 0)
	require.NoError(t, err)
	raw := openRawDB(t, f.db.DatabasePath())
	defer raw.Close()
	blockedUntil := f.now.Add(time.Minute)
	_, err = raw.Exec("UPDATE source_pacing SET available_at_ms=? WHERE scope='service:reddit'", blockedUntil.UnixMilli())
	require.NoError(t, err)
	review := func(revision int64) (*models.SourceRun, error) {
		var result *models.SourceRun
		err := f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
			var err error
			result, err = f.repo.SourceRun.Review(ctx, run.UUID, revision, "retry", f.now)
			return err
		})
		return result, err
	}
	_, err = review(run.Revision - 1)
	require.ErrorIs(t, err, models.ErrSourceRunConflict)
	ready, err := review(run.Revision)
	require.NoError(t, err)
	require.Equal(t, f.now, ready.AvailableAt)
	require.Equal(t, run.Pending, ready.Pending)
	require.Equal(t, run.Completed, ready.Completed)
	require.Equal(t, progress, ready.Progress)
	require.Equal(t, run.Fence, ready.Fence)
	require.Zero(t, ready.Failures)
	require.Empty(t, ready.ErrorCode)
	remaining, err := f.coordinator.Attempts(t.Context(), f.token, run.UUID, 0)
	require.NoError(t, err)
	require.Equal(t, attempts, remaining)
	require.EqualValues(t, 1, queryUint(t, raw, "SELECT count(*) FROM source_run_reviews WHERE action='retry'"))
	require.Nil(t, f.claim(t, ready), "clearing a local capacity delay must not bypass shared site pacing")
	f.now = blockedUntil
	active := f.claim(t, ready)
	require.NotNil(t, active)
	require.Equal(t, progress, active.Progress)
}

func TestSourceRunReviewCannotBypassWebsiteRetryDelays(t *testing.T) {
	for _, code := range []string{"rate_limited", "not_found", "access_denied", "network_unreachable"} {
		t.Run(code, func(t *testing.T) {
			f := newSourceRunFixture(t)
			run := f.claim(t, f.submit(t, f.request()))
			run, err := f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "retry", ErrorCode: code})
			require.NoError(t, err)
			err = f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
				_, err := f.repo.SourceRun.Review(ctx, run.UUID, run.Revision, "retry", f.now)
				return err
			})
			require.ErrorIs(t, err, models.ErrSourceRunConflict)
			require.Equal(t, run, f.find(t, run.UUID))
		})
	}
}

func TestSourceRunReviewHistoryLimitPreservesProgressAndWebsitePacing(t *testing.T) {
	f := newSourceRunFixture(t)
	run := f.claim(t, f.submit(t, f.request()))
	progress := models.SourceRunProgress{ItemsSeen: 10000, FilesCompleted: 25, Cursor: "last-item"}
	_, err := f.coordinator.Progress(t.Context(), f.token, run.Lease(), progress)
	require.NoError(t, err)
	run, err = f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "deferred", ErrorCode: "source_history_limit"})
	require.NoError(t, err)
	require.True(t, run.AvailableAt.After(f.now))
	raw := openRawDB(t, f.db.DatabasePath())
	defer raw.Close()
	blockedUntil := f.now.Add(time.Minute)
	_, err = raw.Exec("UPDATE source_pacing SET available_at_ms=? WHERE scope='service:reddit'", blockedUntil.UnixMilli())
	require.NoError(t, err)
	var reviewed *models.SourceRun
	err = f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		reviewed, err = f.repo.SourceRun.Review(ctx, run.UUID, run.Revision, "retry", f.now)
		return err
	})
	require.NoError(t, err)
	require.Equal(t, "queued", reviewed.State)
	require.Equal(t, f.now, reviewed.AvailableAt)
	require.Equal(t, progress, reviewed.Progress)
	require.Equal(t, run.Pending, reviewed.Pending)
	require.Equal(t, run.Completed, reviewed.Completed)
	require.Equal(t, run.Fence, reviewed.Fence)
	require.Nil(t, f.claim(t, reviewed), "review must not clear shared website pacing")
	f.now = blockedUntil
	require.NotNil(t, f.claim(t, reviewed))
}

func TestSourceRunNewScheduledWindowFinishesInterruptedCrawlFirst(t *testing.T) {
	f := newSourceRunFixture(t)
	request := f.request()
	request.Window.Since = nil
	run := f.claim(t, f.submit(t, request))
	progress := models.SourceRunProgress{ItemsSeen: 9994, FilesCompleted: 30, Cursor: "last-attachment"}
	_, err := f.coordinator.Progress(t.Context(), f.token, run.Lease(), progress)
	require.NoError(t, err)
	f.finish(t, run, "retry")
	f.now = f.now.Add(24 * time.Hour)
	later := request
	later.RequestUUID = uuid.NewString()
	later.Window.Until = f.now
	run = f.submit(t, later)
	require.Len(t, run.Pending, 1)
	require.Equal(t, later.Window, run.Pending[0])
	run = f.claim(t, run)
	require.NotNil(t, run)
	require.Equal(t, request.Window, *run.Window)
	require.Equal(t, progress, run.Progress)
	require.Equal(t, []models.SourceWindow{{Since: &request.Window.Until, Until: later.Window.Until}}, run.Pending)
	run = f.finish(t, run, "succeeded")
	require.Equal(t, "queued", run.State, "newer requested coverage remains unfinished")
	require.Equal(t, []models.SourceWindow{request.Window}, run.Completed)
	f.now = run.AvailableAt.Add(time.Second)
	run = f.claim(t, run)
	require.NotNil(t, run)
	require.Equal(t, request.Window.Until, *run.Window.Since)
	require.Equal(t, later.Window.Until, run.Window.Until)
	require.Equal(t, models.SourceRunProgress{}, run.Progress)
	run = f.finish(t, run, "succeeded")
	require.Equal(t, "succeeded", run.State)
	require.Equal(t, []models.SourceWindow{later.Window}, run.Completed)
	require.Empty(t, run.Pending)
}

func TestSourceRunMissingProfileRechecksMonthlyAndPrivateProfileDaily(t *testing.T) {
	for _, test := range []struct {
		code  string
		delay time.Duration
	}{{"not_found", 30 * 24 * time.Hour}, {"access_denied", 24 * time.Hour},
		{"account_not_found", 30 * 24 * time.Hour}, {"account_suspended", 30 * 24 * time.Hour},
		{"account_deactivated", 30 * 24 * time.Hour}, {"account_unavailable", 30 * 24 * time.Hour}} {
		t.Run(test.code, func(t *testing.T) {
			f := newSourceRunFixture(t)
			request := f.request()
			run := f.claim(t, f.submit(t, request))
			run, err := f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "retry", ErrorCode: test.code, ErrorScope: "service:reddit"})
			require.NoError(t, err)
			require.Equal(t, test.delay, run.AvailableAt.Sub(f.now))
			require.Zero(t, run.Failures)
			require.Empty(t, run.Completed)
			attempts, err := f.coordinator.Attempts(t.Context(), f.token, run.UUID, 0)
			require.NoError(t, err)
			require.Equal(t, test.code, attempts[0].ErrorCode)
			require.Equal(t, "service:reddit", attempts[0].ErrorScope)
			request.RequestUUID = uuid.NewString()
			request.Window.Since = nil
			repeated := f.submit(t, request)
			require.Equal(t, run.AvailableAt, repeated.AvailableAt)
			f.now = run.AvailableAt.Add(-time.Second)
			require.Nil(t, f.claim(t, repeated))
			f.now = run.AvailableAt
			require.NotNil(t, f.claim(t, repeated))
		})
	}
}

func TestSourceRunRecheckAccountAfterCredentialRepair(t *testing.T) {
	for _, tc := range []struct {
		code string
		wait time.Duration
	}{{"not_found", 30 * 24 * time.Hour}, {"access_denied", 24 * time.Hour}} {
		t.Run(tc.code, func(t *testing.T) {
			f := newSourceRunFixture(t)
			run := f.claim(t, f.submit(t, f.request()))
			progress := models.SourceRunProgress{ItemsSeen: 23, FilesCompleted: 23, Cursor: "page-2"}
			_, err := f.coordinator.Progress(t.Context(), f.token, run.Lease(), progress)
			require.NoError(t, err)
			run, err = f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "retry", ErrorCode: tc.code})
			require.NoError(t, err)
			require.Equal(t, "queued", run.State)
			require.Equal(t, tc.wait, run.AvailableAt.Sub(f.now))
			recheck := func(revision int64) (*models.SourceRun, error) {
				var result *models.SourceRun
				err := f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
					var err error
					result, err = f.repo.SourceRun.RecheckAccount(ctx, run.UUID, revision, f.now)
					return err
				})
				return result, err
			}
			_, err = recheck(run.Revision - 1)
			require.ErrorIs(t, err, models.ErrSourceRunConflict)
			ready, err := recheck(run.Revision)
			require.NoError(t, err)
			require.Equal(t, "queued", ready.State)
			require.Equal(t, f.now, ready.AvailableAt)
			require.Empty(t, ready.ErrorCode)
			require.Equal(t, run.Pending, ready.Pending)
			require.Equal(t, progress, ready.Progress)
			raw := openRawDB(t, f.db.DatabasePath())
			defer raw.Close()
			require.EqualValues(t, 1, queryUint(t, raw, "SELECT count(*) FROM source_run_reviews WHERE action='retry'"))
			require.Nil(t, f.claim(t, ready), "a recheck must keep the target's ordinary cooldown")
			f.now = f.now.Add(5 * time.Second)
			active := f.claim(t, ready)
			require.NotNil(t, active)
			require.Equal(t, progress, active.Progress)
		})
	}
}

func TestSourceRunRecheckKeepsOrdinaryFailureBackoff(t *testing.T) {
	f := newSourceRunFixture(t)
	run := f.claim(t, f.submit(t, f.request()))
	run, err := f.coordinator.Finish(t.Context(), f.token, run.Lease(), models.SourceRunOutcome{State: "retry", ErrorCode: "extraction_failed"})
	require.NoError(t, err)
	require.Equal(t, "queued", run.State)
	err = f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		_, err := f.repo.SourceRun.RecheckAccount(ctx, run.UUID, run.Revision, f.now)
		return err
	})
	require.ErrorIs(t, err, models.ErrSourceRunConflict)
	require.Equal(t, run, f.find(t, run.UUID))
}

func TestSourceRunRetireSource(t *testing.T) {
	f := newSourceRunFixture(t)
	var sub *models.SourceSubscription
	require.NoError(t, f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		sub, err = f.repo.SourceSubscription.Put(ctx, f.collection.UUID, models.SourceSubscriptionInput{
			ExpectedRevision: 0,
			Enabled:          true,
		})
		return err
	}))
	require.True(t, sub.Enabled)

	// 1. Deferred backfill run (non-subscription).
	deferred := f.claim(t, f.submit(t, f.request()))
	deferred, err := f.coordinator.Finish(t.Context(), f.token, deferred.Lease(), models.SourceRunOutcome{
		State: "deferred", ErrorCode: "source_rejected",
	})
	require.NoError(t, err)
	require.Equal(t, "deferred", deferred.State)

	// 2. Sibling queued subscription run (e.g. scheduled recheck after account_suspended).
	subReq := f.request()
	subReq.SubscriptionRevision = sub.Revision
	subReq.Operation = "enrich"
	subRun := f.submit(t, subReq)
	require.Equal(t, "queued", subRun.State)

	// 3. Sibling active running run (different policy so it doesn't coalesce).
	runningReq := f.request()
	runningReq.PolicySHA256 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	f.now = deferred.AvailableAt.Add(10 * time.Second)
	runningRun := f.claim(t, f.submit(t, runningReq))
	require.NotNil(t, runningRun)
	require.Equal(t, "running", runningRun.State)

	// Stale revision fails atomically without mutating subscription, collection, or siblings.
	err = f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		_, err := f.repo.SourceRun.RetireSource(ctx, deferred.UUID, deferred.Revision-1, "Account suspended", f.now)
		return err
	})
	require.ErrorIs(t, err, models.ErrSourceRunConflict)
	require.NoError(t, f.repo.WithReadTxn(t.Context(), func(ctx context.Context) error {
		c, err := f.repo.SourceCollection.Find(ctx, f.collection.UUID)
		require.NoError(t, err)
		require.Equal(t, "active", c.State)
		curSub, err := f.repo.SourceSubscription.Find(ctx, f.collection.UUID)
		require.NoError(t, err)
		require.True(t, curSub.Enabled)
		return nil
	}))

	// Valid RetireSource cancels target + sibling runs, disables monitoring, and retires collection.
	var retired *models.SourceRun
	require.NoError(t, f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		retired, err = f.repo.SourceRun.RetireSource(ctx, deferred.UUID, deferred.Revision, "Account suspended (404)", f.now)
		return err
	}))
	require.Equal(t, "cancelled", retired.State)
	require.Equal(t, "cancelled", f.find(t, subRun.UUID).State)
	require.Equal(t, "monitoring_stopped", f.find(t, subRun.UUID).ErrorCode)
	require.Equal(t, "cancelled", f.find(t, runningRun.UUID).State)

	require.NoError(t, f.repo.WithReadTxn(t.Context(), func(ctx context.Context) error {
		c, err := f.repo.SourceCollection.Find(ctx, f.collection.UUID)
		require.NoError(t, err)
		require.Equal(t, "retired", c.State)
		curSub, err := f.repo.SourceSubscription.Find(ctx, f.collection.UUID)
		require.NoError(t, err)
		require.False(t, curSub.Enabled)
		history, err := f.repo.SourceCollection.History(ctx, f.collection.UUID, 0, 10)
		require.NoError(t, err)
		require.NotEmpty(t, history)
		require.Equal(t, "Account suspended (404)", history[len(history)-1].Reason)
		return nil
	}))
}
