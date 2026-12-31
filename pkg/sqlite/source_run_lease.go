package sqlite

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"reflect"
	"strings"
	"time"
	"unicode"

	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/scrape"
)

func (s *SourceRunStore) Claim(ctx context.Context, id, producer, owner, policy string, now time.Time, duration time.Duration) (*models.SourceRun, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if !validSourceRunUUID(id) || !validSourceRunUUID(producer) || !validSourceRunUUID(owner) || !validJobLease(now, duration) {
		return nil, models.ErrSourceRunInvalid
	}
	if _, err := s.Recover(ctx, now, 100); err != nil {
		return nil, err
	}
	if _, err := (&EnrichmentJobStore{}).Maintain(ctx, now); err != nil {
		return nil, err
	}
	row, err := findSourceRun(ctx, "SELECT * FROM source_runs WHERE uuid=?", id)
	if err != nil || row == nil {
		return nil, err
	}
	executionPolicy, err := sourceRunExecutionPolicy(ctx, id, row.Policy)
	if err != nil {
		return nil, err
	}
	if executionPolicy != policy {
		return nil, models.ErrSourceRunConflict
	}
	if row.State == "running" && row.Producer.String == producer && row.Owner.String == owner && row.LeaseUntil.Int64 > now.UnixMilli() {
		r, err := row.resolve(ctx)
		if err != nil {
			return nil, err
		}
		if _, _, err := sourceRunDefinition(ctx, r); err != nil {
			return nil, err
		}
		if err := attachmentRetryFinalizationSource(ctx, r); err != nil {
			return nil, err
		}
		return r, nil // a lost claim response does not create a second attempt
	}
	if row.State != "queued" || row.Available > now.UnixMilli() {
		return nil, nil
	}
	if active, err := sourceRunSubscriptionActive(ctx, id); err != nil {
		return nil, err
	} else if !active {
		_, err := dbWrapper.Exec(ctx, "UPDATE source_runs SET state='cancelled',error_code='monitoring_stopped',revision=revision+1,updated_at_ms=? WHERE uuid=?", now.UnixMilli(), id)
		return nil, err
	}
	r, err := row.resolve(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.prepareAttachmentRetryFinalization(ctx, r, now); err != nil {
		return nil, err
	}
	collection, root, err := sourceRunDefinition(ctx, r)
	if errors.Is(err, models.ErrSourceDefinitionConflict) {
		_, err = dbWrapper.Exec(ctx, "UPDATE source_runs SET state='deferred',error_code='definition_changed',revision=revision+1,updated_at_ms=? WHERE uuid=?", now.UnixMilli(), id)
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	destination, prefix, err := scrape.Destination(root, collection.PathPrefix)
	if err != nil {
		return nil, err
	}
	rootIdentity := ""
	if root != nil {
		rootIdentity = root.Binding.DirectoryIdentity
	}
	var busy bool
	profile := collection.UUID
	if collection.CanonicalUUID != "" {
		profile = collection.CanonicalUUID
	}
	if err := dbWrapper.Get(ctx, &busy, `SELECT EXISTS(SELECT 1 FROM source_runs WHERE state='running' AND (collection_uuid IN (
SELECT ? UNION ALL SELECT alias_uuid FROM source_collection_aliases WHERE source_uuid=?) OR target_key=?))
OR EXISTS(SELECT 1 FROM source_run_cooldowns WHERE target_key=? AND available_at_ms>?)`, profile, profile, row.TargetKey, row.TargetKey, now.UnixMilli()); err != nil {
		return nil, err
	}
	if busy {
		return nil, nil
	}
	if r.Operation == "enrich" {
		if err := dbWrapper.Get(ctx, &busy, "SELECT EXISTS(SELECT 1 FROM source_runs WHERE collection_uuid=? AND operation='download' AND state='queued' AND available_at_ms<=?)", collection.UUID, now.UnixMilli()); err != nil {
			return nil, err
		}
		if busy {
			return nil, nil
		}
	}
	scope, err := sourcePacingScope(ctx, id, false)
	if err != nil {
		return nil, err
	}
	if destination != "" {
		// Each producer has its own queue: the host's incremental sweeps and
		// n8n's initial profiles may share a site's media root. Serialize
		// overlapping destinations within that producer/service, including
		// mount aliases. The global profile/target check above and workers'
		// shared output-stem locks still exclude duplicate work and writes.
		if err := dbWrapper.Get(ctx, &busy, `SELECT EXISTS(SELECT 1 FROM source_runs r
 JOIN source_run_pacing p ON p.run_uuid=r.uuid
 WHERE r.state='running' AND p.scope=? AND r.producer_uuid=? AND destination!='' AND
 (destination=? OR substr(destination,1,length(?))=? OR substr(?,1,length(rtrim(destination,'/')||'/'))=rtrim(destination,'/')||'/'
 OR (root_identity=? AND (destination_prefix=? OR destination_prefix='.' OR ?='.'
 OR substr(destination_prefix,1,length(?))=? OR substr(?,1,length(destination_prefix||'/'))=destination_prefix||'/'))))`,
			scope, producer, destination, strings.TrimRight(destination, "/")+"/", strings.TrimRight(destination, "/")+"/", destination,
			rootIdentity, prefix, prefix, prefix+"/", prefix+"/", prefix); err != nil {
			return nil, err
		}
		if busy {
			return nil, nil
		}
	}
	ready, err := sourcePacingReady(ctx, scope, collection.UUID, r.Operation == "enrich", now)
	if err != nil || (!ready && !r.AttachmentRetryFinalize) {
		return nil, err
	}
	// Keep linked-service dependencies across retries of this exact traversal.
	window := r.Pending[len(r.Pending)-1]
	// New scheduled requests may widen Pending while a crawl is between turns.
	// Finish its frozen traversal first: changing its end date would invalidate
	// the checkpoint and repeatedly restart large initial crawls from page one.
	if r.Fence > 0 && (r.Progress.ItemsSeen > 0 || r.Progress.Cursor != "" || r.Progress.Pagination != nil) {
		var previous struct {
			Window  string `db:"window"`
			Outcome string `db:"outcome"`
		}
		if err := dbWrapper.Get(ctx, &previous, "SELECT window,outcome FROM source_run_attempts WHERE run_uuid=? AND fence=?", id, r.Fence); err != nil {
			return nil, err
		}
		if previous.Outcome == "retry" || previous.Outcome == "expired" || previous.Outcome == "deferred" {
			var interrupted models.SourceWindow
			if err := json.Unmarshal([]byte(previous.Window), &interrupted); err != nil {
				return nil, err
			}
			if len(scrape.Subtract([]models.SourceWindow{interrupted}, r.Pending)) == 0 {
				window = interrupted
			}
		}
	}
	windowJSON, err := json.Marshal(window)
	if err != nil {
		return nil, err
	}
	ready, err = sourceRunPendingPacingReady(ctx, r, string(windowJSON), now)
	if err != nil || !ready {
		return nil, err
	}
	complete := sourcePacingAtomic(ctx)
	// Preserve every newer/older uncovered range around the frozen traversal.
	r.Pending = scrape.Subtract(r.Pending, []models.SourceWindow{window})
	pendingJSON, err := json.Marshal(r.Pending)
	if err != nil {
		return nil, err
	}
	progressJSON, err := json.Marshal(models.SourceRunProgress{})
	if err != nil {
		return nil, err
	}
	if r.Fence == 0 && r.Recovery != nil {
		activation, err := sourceRunRecoverySeed(ctx, id)
		if err != nil {
			return nil, err
		}
		if activation != nil && scrape.SameWindow(window, activation.Window) {
			progressJSON, err = json.Marshal(activation.Progress)
			if err != nil {
				return nil, err
			}
		}
	}
	if r.Fence > 0 {
		// A checkpoint is meaningful only for the same exact traversal window.
		// Requests added between turns must not change that traversal's window.
		var resumable bool
		if err := dbWrapper.Get(ctx, &resumable, "SELECT EXISTS(SELECT 1 FROM source_run_attempts WHERE run_uuid=? AND fence=? AND window=? AND outcome IN ('retry','expired','deferred'))", id, r.Fence, string(windowJSON)); err != nil {
			return nil, err
		}
		if resumable {
			progressJSON = []byte(row.Progress)
		}
	}
	_, err = dbWrapper.Exec(ctx, `UPDATE source_runs SET state='running',fence=fence+1,revision=revision+1,producer_uuid=?,owner_uuid=?,lease_until_ms=?,
pending=?,window=?,progress=?,destination=?,root_identity=?,destination_prefix=?,error_code='',updated_at_ms=? WHERE uuid=?`,
		producer, owner, now.Add(duration).UnixMilli(), string(pendingJSON), string(windowJSON), string(progressJSON), destination, rootIdentity, prefix, now.UnixMilli(), id)
	if err != nil {
		return nil, err
	}
	_, err = dbWrapper.Exec(ctx, `INSERT INTO source_run_attempts(run_uuid,fence,producer_uuid,owner_uuid,window,progress,started_at_ms)
SELECT uuid,fence,producer_uuid,owner_uuid,window,progress,? FROM source_runs WHERE uuid=?`, now.UnixMilli(), id)
	if err != nil {
		return nil, err
	}
	if err := sourceAttemptTurnStarted(ctx, id, r.Fence+1, r.Operation == "enrich", true, now); err != nil {
		return nil, err
	}
	result, err := s.Find(ctx, id)
	if err == nil {
		err = attachmentRetryFinalizationSource(ctx, result)
	}
	*complete = err == nil && result != nil
	return result, err
}

func (s *SourceRunStore) CheckLease(ctx context.Context, lease models.SourceRunLease, now time.Time) (*models.SourceRun, error) {
	if !validSourceRunUUID(lease.RunUUID) || !validSourceRunUUID(lease.ProducerUUID) || !validSourceRunUUID(lease.OwnerUUID) || lease.Fence < 1 || !validJobTime(now) {
		return nil, models.ErrSourceRunInvalid
	}
	r, err := s.Find(ctx, lease.RunUUID)
	if err != nil {
		return nil, err
	}
	if r == nil || r.State != "running" || r.LeaseUntil == nil || !now.Before(*r.LeaseUntil) || r.Lease() != lease {
		return nil, models.ErrSourceRunLease
	}
	return r, nil
}

func (s *SourceRunStore) Renew(ctx context.Context, lease models.SourceRunLease, now time.Time, duration time.Duration) (*models.SourceRun, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if !validJobLease(now, duration) {
		return nil, models.ErrSourceRunInvalid
	}
	r, err := s.CheckLease(ctx, lease, now)
	if err != nil {
		return nil, err
	}
	if _, _, err := sourceRunDefinition(ctx, r); err != nil {
		return nil, err
	}
	deadline := now.Add(duration)
	if deadline.Before(*r.LeaseUntil) {
		deadline = *r.LeaseUntil
	}
	if _, err := dbWrapper.Exec(ctx, "UPDATE source_runs SET lease_until_ms=?,revision=revision+1,updated_at_ms=? WHERE uuid=?", deadline.UnixMilli(), now.UnixMilli(), r.UUID); err != nil {
		return nil, err
	}
	return s.Find(ctx, r.UUID)
}

func (s *SourceRunStore) Progress(ctx context.Context, lease models.SourceRunLease, p models.SourceRunProgress, now time.Time) (*models.SourceRun, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if p.ItemsSeen < 0 || p.FilesCompleted < 0 || len(p.Cursor) > 1024 || strings.ContainsFunc(p.Cursor, unicode.IsControl) {
		return nil, models.ErrSourceRunInvalid
	}
	if p.Pagination != nil {
		page := p.Pagination
		u, err := url.Parse(page.URL)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" ||
			len(page.URL) > 4096 || len(page.Cursor) > 8192 || len(page.Item) > 1024 || len(page.Extractor) > 80 ||
			(!strings.HasPrefix(page.Extractor, "twitter:") && !strings.HasPrefix(page.Extractor, "reddit:") && !strings.HasPrefix(page.Extractor, "instagram:") && page.Extractor != "redgifs:user") ||
			strings.ContainsFunc(page.URL+page.Cursor+page.Item+page.Extractor, unicode.IsControl) ||
			(page.Item != "" && page.Item != p.Cursor) {
			return nil, models.ErrSourceRunInvalid
		}
	}
	r, err := s.CheckLease(ctx, lease, now)
	if err != nil {
		return nil, err
	}
	if _, _, err := sourceRunDefinition(ctx, r); err != nil {
		return nil, err
	}
	if p.ItemsSeen < r.Progress.ItemsSeen || p.FilesCompleted < r.Progress.FilesCompleted {
		return nil, models.ErrSourceRunConflict
	}
	if p.ItemsSeen == r.Progress.ItemsSeen && p.Cursor != r.Progress.Cursor {
		return nil, models.ErrSourceRunConflict
	}
	if reflect.DeepEqual(p, r.Progress) {
		return r, nil
	}
	body, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	if len(body) > 4096 {
		return nil, models.ErrSourceRunInvalid
	}
	if _, err := dbWrapper.Exec(ctx, "UPDATE source_runs SET progress=?,revision=revision+1,updated_at_ms=? WHERE uuid=?", string(body), now.UnixMilli(), r.UUID); err != nil {
		return nil, err
	}
	if _, err := dbWrapper.Exec(ctx, "UPDATE source_run_attempts SET progress=? WHERE run_uuid=? AND fence=?", string(body), r.UUID, r.Fence); err != nil {
		return nil, err
	}
	return s.Find(ctx, r.UUID)
}

func (s *SourceRunStore) Finish(ctx context.Context, lease models.SourceRunLease, outcome models.SourceRunOutcome, now time.Time) (*models.SourceRun, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if (outcome.State != "succeeded" && outcome.State != "retry" && outcome.State != "deferred") || !jobErrorCode(outcome.ErrorCode) || outcome.RetryAfterSeconds < 0 || outcome.RetryAfterSeconds > 604800 ||
		(outcome.State == "succeeded" && (outcome.ErrorCode != "" || outcome.ErrorScope != "" || outcome.RetryAfterSeconds != 0)) || (outcome.State != "succeeded" && outcome.ErrorCode == "") ||
		((outcome.ErrorCode == "source_turn_complete" || outcome.ErrorCode == "worker_interrupted" || outcome.ErrorCode == "worker_publication_busy" || outcome.ErrorCode == "account_check_pending") && (outcome.State != "retry" || outcome.ErrorScope != "" || outcome.RetryAfterSeconds != 0)) {
		return nil, models.ErrSourceRunInvalid
	}
	r, err := s.CheckLease(ctx, lease, now)
	if err != nil {
		return nil, err
	}
	if outcome.ErrorCode == "account_check_pending" {
		var permitted bool
		if err := dbWrapper.Get(ctx, &permitted, `SELECT EXISTS(SELECT 1 FROM source_request_permits WHERE run_uuid=? AND fence=? AND class='routine' AND scope='service:reddit' AND granted_at_ms IS NULL)`, r.UUID, r.Fence); err != nil {
			return nil, err
		}
		if !permitted || redditMonitoringProfile(r) == "" {
			return nil, models.ErrSourceRunInvalid
		}
	}
	if outcome.ErrorCode == "account_deleted" {
		collection, err := deletedRedgifsCollection(ctx, r, outcome)
		if err != nil {
			return nil, err
		}
		if _, err := s.finish(ctx, r, outcome, now); err != nil {
			return nil, err
		}
		if err := retireDeletedRedgifsCollection(ctx, r, collection, now); err != nil {
			return nil, err
		}
		return s.Find(ctx, r.UUID)
	}
	if outcome.State == "succeeded" {
		if _, _, err := sourceRunDefinition(ctx, r); err != nil {
			return nil, err
		}
	}
	return s.finish(ctx, r, outcome, now)
}

func (s *SourceRunStore) finish(ctx context.Context, r *models.SourceRun, outcome models.SourceRunOutcome, now time.Time) (*models.SourceRun, error) {
	failureScope, err := sourceRunFailureScope(ctx, r, outcome)
	if err != nil {
		return nil, err
	}
	complete := sourcePacingAtomic(ctx)
	state := "queued"
	delay := time.Duration(r.CooldownSeconds) * time.Second
	// An account can return or become accessible without changing its source
	// definition. Keep checking it without exhausting the technical retry budget.
	requestBackoff, err := sourceAttemptBackoff(ctx, r.UUID, r.Fence, false)
	if err != nil {
		return nil, err
	}
	requestBackoff = requestBackoff && outcome.State == "retry"
	attachmentRecheck := r.AttachmentRetry && outcome.State == "retry" && attachmentRetryFailure(outcome.ErrorCode)
	accessRecheck := !r.AttachmentRetry && outcome.State == "retry" && (missingSourceAccount(outcome.ErrorCode) || outcome.ErrorCode == "access_denied")
	runError := outcome.ErrorCode
	if outcome.State == "succeeded" {
		r.Completed = scrape.Union(r.Completed, []models.SourceWindow{*r.Window})
		if r.Operation == "download" {
			if _, err := dbWrapper.Exec(ctx, `INSERT INTO source_check_health(collection_uuid,last_success_ms) VALUES(?,?)
 ON CONFLICT(collection_uuid) DO UPDATE SET last_success_ms=max(last_success_ms,excluded.last_success_ms)`, r.CollectionUUID, min(now.UnixMilli(), r.Window.Until.UnixMilli())); err != nil {
				return nil, err
			}
		}
		r.Failures = 0
		if len(r.Pending) == 0 {
			state = "succeeded"
		}
	} else {
		r.Pending = scrape.Union(r.Pending, []models.SourceWindow{*r.Window})
		switch {
		case outcome.ErrorCode == "account_check_pending":
			paused, err := redditMonitoringPaused(ctx, r)
			if err != nil {
				return nil, err
			}
			delay = 0
			if paused {
				delay = 30 * 24 * time.Hour
			}
		case attachmentRecheck:
			r.Failures++
			deadline := r.CreatedAt.Add(attachmentRetryLifetime)
			if !now.Before(deadline) {
				if _, err := dbWrapper.Exec(ctx, "UPDATE source_run_attachment_retries SET finalize=1 WHERE run_uuid=?", r.UUID); err != nil {
					return nil, err
				}
				runError, delay = "attachment_retry_archive", 0
			} else {
				// The parent already tried this file. Allow a recovery check the
				// next day, then close the retained gap at the two-day boundary.
				delay = max(delay, min(24*time.Hour, deadline.Sub(now)), time.Duration(outcome.RetryAfterSeconds)*time.Second)
			}
		case requestBackoff:
			// The shared HTTP budget owns retry timing; retain progress without
			// adding a second account delay or consuming a failure allowance.
			delay = 0
		case outcome.State == "expired" || outcome.ErrorCode == "worker_interrupted" || outcome.ErrorCode == "worker_publication_busy" || outcome.ErrorCode == "outbox_capacity":
			// Restarts and local backup/dedupe contention preserve progress and
			// do not exhaust the source's retry budget. A full delivery queue
			// likewise needs time to drain, not an escalating website delay.
			delay = max(delay, 30*time.Second)
		case accessRecheck:
			delay = max(delay, 24*time.Hour, time.Duration(outcome.RetryAfterSeconds)*time.Second)
			if missingSourceAccount(outcome.ErrorCode) {
				delay = max(delay, 30*24*time.Hour)
			}
		case outcome.ErrorCode != "source_turn_complete":
			r.Failures++
			// Continuous subscriptions must not silently stop after a fixed
			// number of transient failures. Explicit review outcomes still hold.
			if outcome.State == "deferred" {
				state = "deferred"
			}
			backoff := min(24*time.Hour, 5*time.Minute*time.Duration(1<<min(r.Failures-1, 9)))
			delay = max(delay, backoff, time.Duration(outcome.RetryAfterSeconds)*time.Second)
		}
	}
	if pause := sourcePacingDelay(outcome.ErrorCode, now.Add(delay), now); !requestBackoff && pause > 0 {
		scope := failureScope
		if scope == "" {
			scope, err = sourcePacingScope(ctx, r.UUID, false)
			if err != nil {
				return nil, err
			}
		}
		delay = max(delay, pause)
		if err := sourcePacingPause(ctx, scope, outcome.ErrorCode, now.Add(delay)); err != nil {
			return nil, err
		}
	}
	pending, err := json.Marshal(r.Pending)
	if err != nil {
		return nil, err
	}
	completed, err := json.Marshal(r.Completed)
	if err != nil {
		return nil, err
	}
	if _, err := dbWrapper.Exec(ctx, "UPDATE source_run_attempts SET outcome=?,error_code=?,ended_at_ms=? WHERE run_uuid=? AND fence=?", outcome.State, outcome.ErrorCode, now.UnixMilli(), r.UUID, r.Fence); err != nil {
		return nil, err
	}
	if failureScope != "" {
		if _, err := dbWrapper.Exec(ctx, `INSERT INTO source_run_attempt_failures(run_uuid,fence,scope,error_code,created_at_ms) VALUES(?,?,?,?,?)`, r.UUID, r.Fence, failureScope, outcome.ErrorCode, now.UnixMilli()); err != nil {
			return nil, err
		}
	}
	_, err = dbWrapper.Exec(ctx, `UPDATE source_runs SET state=?,pending=?,completed=?,failures=?,available_at_ms=?,error_code=?,window=NULL,producer_uuid=NULL,owner_uuid=NULL,lease_until_ms=NULL,revision=revision+1,updated_at_ms=? WHERE uuid=?`,
		state, string(pending), string(completed), r.Failures, now.Add(delay).UnixMilli(), runError, now.UnixMilli(), r.UUID)
	if err != nil {
		return nil, err
	}
	targetDelay := delay
	if accessRecheck || r.AttachmentRetry || outcome.ErrorCode == "account_check_pending" {
		// A missing profile or file must not impose its retry delay on another
		// retrieval for this source, such as an initial Reddit author search.
		targetDelay = time.Duration(r.CooldownSeconds) * time.Second
	}
	if _, err := dbWrapper.Exec(ctx, `INSERT INTO source_run_cooldowns(target_key,available_at_ms) SELECT target_key,? FROM source_runs WHERE uuid=?
ON CONFLICT(target_key) DO UPDATE SET available_at_ms=max(available_at_ms,excluded.available_at_ms)`, now.Add(targetDelay).UnixMilli(), r.UUID); err != nil {
		return nil, err
	}
	if outcome.State == "succeeded" {
		if err := resumeRedditMonitoring(ctx, r.CollectionUUID, now); err != nil {
			return nil, err
		}
	}
	result, err := s.Find(ctx, r.UUID)
	*complete = err == nil && result != nil
	return result, err
}

func (s *SourceRunStore) Recover(ctx context.Context, now time.Time, limit int) (int, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return 0, err
	}
	if !validJobTime(now) || limit < 1 || limit > 100 {
		return 0, models.ErrSourceRunInvalid
	}
	var rows []sourceRunRow
	if err := dbWrapper.Select(ctx, &rows, "SELECT * FROM source_runs WHERE state='running' AND lease_until_ms<=? ORDER BY lease_until_ms,id LIMIT ?", now.UnixMilli(), limit); err != nil {
		return 0, err
	}
	for _, row := range rows {
		r, err := row.resolve(ctx)
		if err != nil {
			return 0, err
		}
		if _, err := s.finish(ctx, r, models.SourceRunOutcome{State: "expired", ErrorCode: "lease_expired"}, now); err != nil {
			return 0, err
		}
	}
	return len(rows), nil
}

func (s *SourceRunStore) Review(ctx context.Context, id string, revision int64, action string, now time.Time) (*models.SourceRun, error) {
	return s.review(ctx, id, revision, action, false, now)
}

// RecheckAccount retries a queued run now whose website reported its account
// missing or private, after the owner repaired the credentials that caused the
// report. Ordinary review never shortens that wait.
func (s *SourceRunStore) RecheckAccount(ctx context.Context, id string, revision int64, now time.Time) (*models.SourceRun, error) {
	return s.review(ctx, id, revision, "retry", true, now)
}

// RetireSource cancels the reviewed run, stops automatic monitoring on its
// canonical collection, cancels any remaining active/pending runs for that
// collection (including aliases), and marks the collection retired so no future
// retries are scheduled. Existing media and history remain intact.
func (s *SourceRunStore) RetireSource(ctx context.Context, id string, revision int64, reason string, now time.Time) (*models.SourceRun, error) {
	if len(reason) > 4096 || strings.ContainsFunc(reason, unicode.IsControl) {
		return nil, models.ErrSourceRunInvalid
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "Retired from scrape run review"
	}
	r, err := s.review(ctx, id, revision, "cancel", false, now)
	if err != nil {
		return nil, err
	}
	collections := &SourceCollectionStore{}
	c, err := collections.Find(ctx, r.CollectionUUID)
	if err != nil {
		return nil, err
	}
	if c != nil && c.CanonicalUUID != "" && c.CanonicalUUID != c.UUID {
		c, err = collections.Find(ctx, c.CanonicalUUID)
		if err != nil {
			return nil, err
		}
	}
	if c == nil {
		return r, nil
	}
	if subscribable(c) {
		subscriptions := &SourceSubscriptionStore{}
		sub, err := subscriptions.Find(ctx, c.UUID)
		if err != nil {
			return nil, err
		}
		if sub != nil && sub.Enabled {
			if _, err := subscriptions.Put(ctx, c.UUID, models.SourceSubscriptionInput{
				ExpectedRevision: sub.Revision,
				Enabled:          false,
			}); err != nil {
				return nil, err
			}
		}
	}
	var siblings []struct {
		UUID        string `db:"uuid"`
		Revision    int64  `db:"revision"`
		UpdatedAtMs int64  `db:"updated_at_ms"`
	}
	if err := dbWrapper.Select(ctx, &siblings, `SELECT r.uuid,r.revision,r.updated_at_ms FROM source_runs r
 WHERE r.collection_uuid IN (SELECT ? UNION ALL SELECT alias_uuid FROM source_collection_aliases WHERE source_uuid=?)
  AND r.state IN ('queued','deferred','running')
  AND NOT EXISTS(SELECT 1 FROM source_run_consolidations c WHERE c.source_uuid=r.uuid)
 ORDER BY r.id`, c.UUID, c.UUID); err != nil {
		return nil, err
	}
	for _, sibling := range siblings {
		cancelAt := now
		if siblingUpdated := time.UnixMilli(sibling.UpdatedAtMs).UTC(); siblingUpdated.After(cancelAt) {
			cancelAt = siblingUpdated
		}
		if _, err := s.review(ctx, sibling.UUID, sibling.Revision, "cancel", false, cancelAt); err != nil {
			return nil, err
		}
	}
	if c.State != "retired" {
		def := c.SourceCollectionDefinition
		def.State = "retired"
		if _, err := collections.Put(ctx, models.SourceCollectionInput{
			UUID:                       c.UUID,
			ExpectedRevision:           c.Revision,
			Origin:                     "review",
			Reason:                     reason,
			SourceCollectionDefinition: def,
		}); err != nil {
			return nil, err
		}
	}
	return r, nil
}

func (s *SourceRunStore) review(ctx context.Context, id string, revision int64, action string, credentialsRepaired bool, now time.Time) (*models.SourceRun, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if !validSourceRunUUID(id) || revision < 1 || !validJobTime(now) || (action != "retry" && action != "cancel") {
		return nil, models.ErrSourceRunInvalid
	}
	r, err := s.Find(ctx, id)
	if err != nil {
		return nil, err
	}
	if r == nil || r.Revision != revision || r.ConsolidatedInto != "" || r.State == "succeeded" || r.State == "cancelled" {
		return nil, models.ErrSourceRunConflict
	}
	if action == "retry" {
		// A drained outbox or explicitly reviewed history ceiling has no
		// recovery deadline. Website failures retain their normal retry wait.
		capacityRetry := r.State == "queued" && r.ErrorCode == "outbox_capacity"
		historyRetry := r.State == "deferred" && r.ErrorCode == "source_history_limit"
		// Target cooldown and shared site pacing still apply to a recheck.
		accessRetry := r.State == "queued" && !r.AttachmentRetry &&
			(missingSourceAccount(r.ErrorCode) || r.ErrorCode == "access_denied")
		if credentialsRepaired != accessRetry || (r.State != "deferred" && !capacityRetry && !accessRetry) {
			return nil, models.ErrSourceRunConflict
		}
		if _, _, err := sourceRunDefinition(ctx, r); err != nil {
			return nil, err
		}
		available := r.AvailableAt
		if capacityRetry || historyRetry || accessRetry {
			available = now
		}
		_, err = dbWrapper.Exec(ctx, "UPDATE source_runs SET state='queued',failures=0,error_code='',available_at_ms=?,revision=revision+1,updated_at_ms=? WHERE uuid=?", available.UnixMilli(), now.UnixMilli(), id)
		if err == nil && (capacityRetry || historyRetry) {
			// Release only this exact target delay, retaining any other run's
			// later restriction and every shared website request budget.
			_, err = dbWrapper.Exec(ctx, `UPDATE source_run_cooldowns SET available_at_ms=?
 WHERE target_key=(SELECT target_key FROM source_runs WHERE uuid=?) AND available_at_ms=?
 AND NOT EXISTS(SELECT 1 FROM source_runs r WHERE r.target_key=source_run_cooldowns.target_key
 AND r.uuid!=? AND r.state IN ('queued','deferred','running') AND r.available_at_ms>?)`, now.UnixMilli(), id, r.AvailableAt.UnixMilli(), id, now.UnixMilli())
		}
	} else {
		if r.Window != nil {
			r.Pending = scrape.Union(r.Pending, []models.SourceWindow{*r.Window})
			if _, err := dbWrapper.Exec(ctx, "UPDATE source_run_attempts SET outcome='cancelled',ended_at_ms=? WHERE run_uuid=? AND fence=?", now.UnixMilli(), id, r.Fence); err != nil {
				return nil, err
			}
		}
		pending, encodeErr := json.Marshal(r.Pending)
		if encodeErr != nil {
			return nil, encodeErr
		}
		_, err = dbWrapper.Exec(ctx, "UPDATE source_runs SET state='cancelled',pending=?,window=NULL,producer_uuid=NULL,owner_uuid=NULL,lease_until_ms=NULL,revision=revision+1,updated_at_ms=? WHERE uuid=?", string(pending), now.UnixMilli(), id)
	}
	if err != nil {
		return nil, err
	}
	if _, err := dbWrapper.Exec(ctx, "INSERT INTO source_run_reviews(run_uuid,revision,action,created_at_ms) VALUES(?,?,?,?)", id, revision+1, action, now.UnixMilli()); err != nil {
		return nil, err
	}
	return s.Find(ctx, id)
}
