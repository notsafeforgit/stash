package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/stashapp/stash/pkg/archive"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/scrape"
	"github.com/stashapp/stash/pkg/txn"
)

func sourcePacingAtomic(ctx context.Context) *bool {
	complete := false
	txn.AddPreCommitHook(ctx, func(context.Context) error {
		if !complete {
			return models.ErrSourcePacingAtomic
		}
		return nil
	})
	return &complete
}

func sourcePacingScope(ctx context.Context, id string, enrichment bool) (string, error) {
	query := "SELECT scope FROM source_run_pacing WHERE run_uuid=?"
	if enrichment {
		query = "SELECT scope FROM enrichment_job_pacing WHERE job_uuid=?"
	}
	var scope string
	if err := dbWrapper.Get(ctx, &scope, query, id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", models.ErrSourcePayloadCorrupt
		}
		return "", err
	}
	return scope, nil
}

// Both claim paths call this inside their managed write transaction. Existing
// download/destination exclusions still apply; independent downloads may run
// together. A metadata turn starts only after existing downloads finish.
func sourcePacingReady(ctx context.Context, scope, collection string, enrichment bool, now time.Time) (bool, error) {
	return sourcePacingReadyFor(ctx, scope, collection, enrichment, "", "", now)
}

func sourcePacingReadyFor(ctx context.Context, scope, collection string, enrichment bool, ignoreJob, ignoreRun string, now time.Time) (bool, error) {
	if enrichment && ignoreJob != "" {
		background, err := backgroundMetadataAttempt(ctx, ignoreJob)
		if err != nil || background {
			if err != nil {
				return false, err
			}
			return sourceBackgroundReady(ctx, scope, collection, ignoreJob, now)
		}
	}
	// A background metadata attempt excludes only its own collection's metadata;
	// downloads and turns on its service ignore it.
	var busy bool
	if err := dbWrapper.Get(ctx, &busy, `SELECT
 EXISTS(SELECT 1 FROM source_pacing WHERE scope=? AND (available_at_ms>? OR last_started_at_ms>?))
 OR EXISTS(SELECT 1 FROM archive_jobs j INDEXED BY archive_jobs_active_work
  JOIN enrichment_attempt_pacing p ON p.job_uuid=j.uuid AND p.fence=j.fence
  JOIN archive_job_attempts a ON a.job_uuid=j.uuid AND a.fence=j.fence `+backgroundAttemptJoin+`
  WHERE j.kind IN ('post.enrich','account.list_page','post.verify_candidate') AND j.state IN ('queued','running') AND j.state='running'
   AND j.uuid!=? AND (? OR j.kind!='post.enrich' OR (a.started_at_ms>? AND b.job_uuid IS NULL))
   AND ((p.scope=? AND b.job_uuid IS NULL) OR json_extract(j.arguments,'$.collection_uuid')=?))
 OR EXISTS(SELECT 1 FROM source_runs r INDEXED BY source_runs_expired
  JOIN source_run_attempt_pacing p ON p.run_uuid=r.uuid AND p.fence=r.fence AND p.reserved=1
  WHERE r.state='running' AND r.uuid!=? AND (p.scope=? OR r.collection_uuid=?) AND (? OR r.operation='enrich'))`,
		scope, now.UnixMilli(), now.UnixMilli(), ignoreJob, enrichment, now.Add(-sourceMetadataTurn).UnixMilli(), scope, collection, ignoreRun, scope, collection, enrichment); err != nil {
		return false, err
	}
	if busy {
		return !busy, nil
	}
	if enrichment && ignoreJob != "" {
		active, err := sourceMetadataTurnActive(ctx, ignoreJob, now)
		if err != nil || active {
			return active, err
		}
	}
	turn, err := sourceEnrichmentTurn(ctx, scope, collection, ignoreJob, now)
	if err != nil {
		return false, err
	}
	if turn != "" {
		return enrichment && turn == ignoreJob, nil
	}
	if !enrichment {
		return true, nil
	}
	// Outside a granted metadata turn, enabled downloads take precedence. Stale definitions,
	// deferred runs and retries still in backoff cannot indefinitely reserve it.
	if err := dbWrapper.Get(ctx, &busy, `SELECT EXISTS(
 SELECT 1 FROM source_runs r INDEXED BY source_runs_active
 JOIN source_run_pacing p ON p.run_uuid=r.uuid
 JOIN source_collections c ON c.uuid=r.collection_uuid AND c.revision=r.collection_revision
 JOIN source_collection_revisions d ON d.collection_uuid=c.uuid AND d.revision=c.revision
 JOIN media_roots m ON m.uuid=r.root_uuid AND m.revision=r.root_revision
 JOIN media_root_revisions v ON v.root_uuid=m.uuid AND v.revision=m.revision
 WHERE r.state IN ('queued','running','deferred') AND r.state='queued' AND r.operation='download'
  AND r.available_at_ms<=? AND (p.scope=? OR r.collection_uuid=? OR EXISTS(
   SELECT 1 FROM source_run_attempt_pacing s JOIN source_run_attempts a ON a.run_uuid=s.run_uuid AND a.fence=s.fence
   WHERE s.run_uuid=r.uuid AND s.fence=r.fence AND s.scope=? AND a.outcome IN ('retry','expired','deferred')
    AND a.window=json_extract(r.pending,'$[#-1]'))) AND d.state='active' AND v.state='active'
  AND NOT EXISTS(SELECT 1 FROM source_pacing s WHERE s.scope=p.scope AND (s.available_at_ms>? OR s.last_started_at_ms>?))
  AND NOT EXISTS(SELECT 1 FROM source_run_attempt_pacing a
   JOIN source_run_attempts b ON b.run_uuid=a.run_uuid AND b.fence=a.fence JOIN source_pacing s ON s.scope=a.scope
   WHERE a.run_uuid=r.uuid AND a.fence=r.fence AND b.outcome IN ('retry','expired','deferred')
    AND b.window=json_extract(r.pending,'$[#-1]') AND (s.available_at_ms>? OR s.last_started_at_ms>?))
  AND NOT EXISTS(SELECT 1 FROM source_run_cooldowns d WHERE d.target_key=r.target_key AND d.available_at_ms>?)
 ) OR EXISTS(SELECT 1 FROM source_runs r JOIN source_run_cooldowns d ON d.target_key=r.target_key
 WHERE r.collection_uuid=? AND d.available_at_ms>?)`,
		now.UnixMilli(), scope, collection, scope, now.UnixMilli(), now.UnixMilli(), now.UnixMilli(), now.UnixMilli(), now.UnixMilli(), collection, now.UnixMilli()); err != nil {
		return false, err
	}
	return !busy, nil
}

// ReserveSource runs before initializing a newly discovered child extractor.
// Reservations share the current attempt's lifetime; expired/finished attempts
// remain historical evidence but cannot hold a service. No website URL or
// credential is persisted by this operation.
func (s *EnrichmentJobStore) ReserveSource(ctx context.Context, lease models.EnrichmentJobLease, rawURL string, now time.Time) (bool, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return false, err
	}
	job, err := s.CheckLease(ctx, lease, now)
	if err != nil {
		return false, err
	}
	work, err := archive.DecodeEnrichmentJob(job)
	if err != nil {
		return false, err
	}
	return reserveMetadataSource(ctx, job, work.CollectionUUID, rawURL, now)
}

func reserveMetadataSource(ctx context.Context, job *models.ArchiveJob, collection, rawURL string, now time.Time) (bool, error) {
	scope, err := scrape.SourceScopeV1(rawURL)
	if err != nil {
		return false, models.ErrEnrichmentInvalid
	}
	rootScope, err := sourcePacingScope(ctx, job.UUID, true)
	if err != nil {
		return false, err
	}
	// Match the reviewed metadata worker's bounded child extractor set. Source
	// pacing is not permission to reserve unrelated websites or arbitrary hosts.
	twitterAsset := rootScope == "service:twitter" && (scope == "host:abs.twimg.com" || scope == "host:abs-0.twimg.com")
	if scope != rootScope && scope != "service:redgifs" && scope != "service:imgur" && !twitterAsset {
		return false, models.ErrEnrichmentInvalid
	}
	var held, cooling bool
	if err := dbWrapper.Get(ctx, &held, "SELECT EXISTS(SELECT 1 FROM enrichment_attempt_pacing WHERE job_uuid=? AND fence=? AND scope=?)", job.UUID, job.Fence, scope); err != nil {
		return false, err
	}
	if err := dbWrapper.Get(ctx, &cooling, "SELECT EXISTS(SELECT 1 FROM source_pacing WHERE scope=? AND (available_at_ms>? OR last_started_at_ms>?))", scope, now.UnixMilli(), now.UnixMilli()); err != nil {
		return false, err
	}
	if held || cooling {
		if held && !cooling && job.Kind == models.ArchiveJobEnrichPost {
			return sourcePacingReadyFor(ctx, scope, collection, true, job.UUID, "", now)
		}
		return held && !cooling, nil
	}
	if _, err := (&SourceRunStore{}).Recover(ctx, now, 100); err != nil {
		return false, err
	}
	if _, err := (&EnrichmentJobStore{}).Maintain(ctx, now); err != nil {
		return false, err
	}
	ready, err := sourcePacingReadyFor(ctx, scope, collection, true, job.UUID, "", now)
	if err != nil || !ready {
		return false, err
	}
	complete := sourcePacingAtomic(ctx)
	if _, err := dbWrapper.Exec(ctx, "INSERT OR IGNORE INTO source_pacing(scope) VALUES(?)", scope); err != nil {
		return false, err
	}
	if _, err := dbWrapper.Exec(ctx, "INSERT INTO enrichment_attempt_pacing(job_uuid,fence,scope) VALUES(?,?,?)", job.UUID, job.Fence, scope); err != nil {
		return false, err
	}
	if err := sourcePacingStarted(ctx, scope, now); err != nil {
		return false, err
	}
	background, err := backgroundMetadataAttempt(ctx, job.UUID)
	if err != nil {
		return false, err
	}
	if !background {
		if err := sourceTurnStarted(ctx, scope, true, now); err != nil {
			return false, err
		}
	}
	*complete = true
	return true, nil
}

func sourcePacingStarted(ctx context.Context, scope string, now time.Time) error {
	_, err := dbWrapper.Exec(ctx, "UPDATE source_pacing SET last_started_at_ms=max(last_started_at_ms,?) WHERE scope=?", now.UnixMilli(), scope)
	return err
}

func enrichmentPendingPacingReady(ctx context.Context, job, collection, rootScope string, now time.Time) (bool, error) {
	var scopes []string
	if err := dbWrapper.Select(ctx, &scopes, `SELECT DISTINCT source_scope_v1(json_extract(p.value,'$.url'))
 FROM enrichment_checkpoints h,json_each(h.body,'$.pending') p WHERE h.job_uuid=?`, job); err != nil {
		return false, err
	}
	for _, scope := range scopes {
		if scope == rootScope {
			continue
		}
		ready, err := sourcePacingReadyFor(ctx, scope, collection, true, job, "", now)
		if err != nil || !ready {
			return false, err
		}
	}
	return true, nil
}

func sourcePacingDelay(code string, retry time.Time, now time.Time) time.Duration {
	var delay time.Duration
	switch code {
	case "rate_limited", "timeout":
		delay = time.Hour
	case "authentication", "challenge":
		delay = 24 * time.Hour
	default:
		// Generic extraction failures retain their own job/run retry delay;
		// they do not establish an outage affecting every account on a site.
		return 0
	}
	return max(delay, retry.Sub(now))
}

func sourcePacingPause(ctx context.Context, scope, code string, until time.Time) error {
	_, err := dbWrapper.Exec(ctx, `INSERT INTO source_pacing(scope,available_at_ms,reason) VALUES(?,?,?)
 ON CONFLICT(scope) DO UPDATE SET
 reason=CASE WHEN excluded.available_at_ms>available_at_ms THEN excluded.reason ELSE reason END,
 available_at_ms=max(available_at_ms,excluded.available_at_ms)`, scope, until.UnixMilli(), code)
	return err
}

// A retained child failure belongs to that child's service, not to the parent
// post's website. The target job still waits until its required child can retry.
func sourcePacingEnrichmentFailure(ctx context.Context, job *models.ArchiveJob, code string, retry time.Time, now time.Time) (time.Time, error) {
	delay := sourcePacingDelay(code, retry, now)
	if delay == 0 {
		return retry, nil
	}
	scopes := map[string]bool{}
	var pendingJSON string
	err := dbWrapper.Get(ctx, &pendingJSON, "SELECT json_extract(body,'$.pending') FROM enrichment_checkpoints WHERE job_uuid=?", job.UUID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, err
	}
	if err == nil {
		var pending []models.EnrichmentReference
		if err := json.Unmarshal([]byte(pendingJSON), &pending); err != nil {
			return time.Time{}, err
		}
		for _, ref := range pending {
			if ref.Reason == code {
				scope, err := scrape.SourceScopeV1(ref.URL)
				if err != nil {
					return time.Time{}, err
				}
				scopes[scope] = true
			}
		}
	}
	if len(scopes) == 0 {
		if job.Kind == models.ArchiveJobEnrichPost {
			work, err := archive.DecodeEnrichmentJob(job)
			if err != nil {
				return time.Time{}, err
			}
			// A seeded job never refetches the parent service.
			if work.Handoff != nil {
				return maxTime(retry, now.Add(delay)), nil
			}
		}
		scope, err := sourcePacingScope(ctx, job.UUID, true)
		if err != nil {
			return time.Time{}, err
		}
		scopes[scope] = true
	}
	until := now.Add(delay)
	for scope := range scopes {
		if err := sourcePacingPause(ctx, scope, code, until); err != nil {
			return time.Time{}, err
		}
	}
	return maxTime(retry, until), nil
}

func sourcePacingMetadataFailure(ctx context.Context, job *models.ArchiveJob, code string, retry time.Time, now time.Time) (time.Time, error) {
	if job.Kind == models.ArchiveJobEnrichPost {
		return sourcePacingEnrichmentFailure(ctx, job, code, retry, now)
	}
	delay := sourcePacingDelay(code, retry, now)
	if delay == 0 {
		return retry, nil
	}
	scope, err := sourcePacingScope(ctx, job.UUID, true)
	if err != nil {
		return time.Time{}, err
	}
	until := now.Add(delay)
	if err := sourcePacingPause(ctx, scope, code, until); err != nil {
		return time.Time{}, err
	}
	return maxTime(retry, until), nil
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

type sourcePacingRow struct {
	Scope           string `db:"scope"`
	AvailableAtMS   int64  `db:"available_at_ms"`
	LastStartedAtMS int64  `db:"last_started_at_ms"`
	Reason          string `db:"reason"`
}

func (s *SourceRunStore) SourcePacing(ctx context.Context, now time.Time) ([]models.SourcePacingState, error) {
	if !validJobTime(now) {
		return nil, models.ErrSourceRunInvalid
	}
	var rows []sourcePacingRow
	if err := dbWrapper.Select(ctx, &rows, "SELECT scope,available_at_ms,last_started_at_ms,reason FROM source_pacing ORDER BY scope"); err != nil {
		return nil, err
	}
	nowMS := now.UnixMilli()
	ret := make([]models.SourcePacingState, 0, len(rows))
	for _, row := range rows {
		item := models.SourcePacingState{
			Scope:  row.Scope,
			Reason: row.Reason,
			Paused: row.AvailableAtMS > nowMS,
		}
		if row.AvailableAtMS > 0 {
			at := time.UnixMilli(row.AvailableAtMS).UTC()
			item.AvailableAt = &at
		}
		if row.LastStartedAtMS > 0 {
			started := time.UnixMilli(row.LastStartedAtMS).UTC()
			item.LastStartedAt = &started
		}
		ret = append(ret, item)
	}
	return ret, nil
}

// ResumeSourcePacing clears an active authentication/challenge pause on scope
// after the owner refreshes external credentials, and optionally re-queues
// deferred download runs held for authentication/challenge on that scope.
// Rate-limit pauses and unrelated run deferrals remain untouched.
func (s *SourceRunStore) ResumeSourcePacing(ctx context.Context, scope string, requeueDeferred bool, now time.Time) (*models.SourcePacingResumeResult, error) {
	if err := managedArchiveJobWrite(ctx); err != nil {
		return nil, err
	}
	if !scrape.ValidSourceScope(scope) || !validJobTime(now) {
		return nil, models.ErrSourceRunInvalid
	}
	var current sourcePacingRow
	err := dbWrapper.Get(ctx, &current, "SELECT scope,available_at_ms,last_started_at_ms,reason FROM source_pacing WHERE scope=?", scope)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	nowMS := now.UnixMilli()
	paused := current.AvailableAtMS > nowMS
	credentialPause := current.Reason == "authentication" || current.Reason == "challenge"
	if paused && !credentialPause {
		return nil, models.ErrSourceRunConflict
	}
	result := &models.SourcePacingResumeResult{Scope: scope}
	if paused {
		if _, err := dbWrapper.Exec(ctx, "UPDATE source_pacing SET available_at_ms=0,reason='' WHERE scope=?", scope); err != nil {
			return nil, err
		}
		prev := time.UnixMilli(current.AvailableAtMS).UTC()
		result.PacingCleared = true
		result.PreviousReason = current.Reason
		result.PreviousAvailableAt = &prev
	} else if credentialPause {
		if _, err := dbWrapper.Exec(ctx, "UPDATE source_pacing SET reason='' WHERE scope=?", scope); err != nil {
			return nil, err
		}
	}
	if !requeueDeferred {
		return result, nil
	}
	var rows []sourceRunRow
	err = dbWrapper.Select(ctx, &rows, `SELECT r.* FROM source_runs r
 JOIN source_run_pacing p ON p.run_uuid=r.uuid
 WHERE r.state='deferred' AND r.error_code IN ('authentication','challenge')
  AND NOT EXISTS(SELECT 1 FROM source_run_consolidations c WHERE c.source_uuid=r.uuid)
  AND (EXISTS(SELECT 1 FROM source_run_attempt_failures f WHERE f.run_uuid=r.uuid AND f.fence=r.fence
    AND f.scope=? AND f.error_code IN ('authentication','challenge'))
   OR (p.scope=? AND NOT EXISTS(SELECT 1 FROM source_run_attempt_failures f WHERE f.run_uuid=r.uuid AND f.fence=r.fence)))
 ORDER BY r.id`, scope, scope)
	if err != nil {
		return nil, err
	}
	type releasedCooldown struct {
		uuid            string
		prevAvailableMS int64
	}
	released := make([]releasedCooldown, 0, len(rows))
	for _, row := range rows {
		r, err := row.resolve(ctx)
		if err != nil {
			return nil, err
		}
		if _, _, err := sourceRunDefinition(ctx, r); err != nil {
			if errors.Is(err, models.ErrSourceDefinitionConflict) {
				result.SkippedRuns++
				continue
			}
			return nil, err
		}
		active, err := sourceRunSubscriptionActive(ctx, r.UUID)
		if err != nil {
			return nil, err
		}
		if !active {
			result.SkippedRuns++
			continue
		}
		if _, err := dbWrapper.Exec(ctx, "UPDATE source_runs SET state='queued',failures=0,error_code='',available_at_ms=?,revision=revision+1,updated_at_ms=? WHERE uuid=?", nowMS, nowMS, r.UUID); err != nil {
			return nil, err
		}
		if _, err := dbWrapper.Exec(ctx, "INSERT INTO source_run_reviews(run_uuid,revision,action,created_at_ms) VALUES(?,?,'retry',?)", r.UUID, r.Revision+1, nowMS); err != nil {
			return nil, err
		}
		released = append(released, releasedCooldown{uuid: r.UUID, prevAvailableMS: r.AvailableAt.UnixMilli()})
		result.RequeuedRuns++
	}
	for _, item := range released {
		if _, err := dbWrapper.Exec(ctx, `UPDATE source_run_cooldowns SET available_at_ms=?
 WHERE target_key=(SELECT target_key FROM source_runs WHERE uuid=?) AND available_at_ms=?
 AND NOT EXISTS(SELECT 1 FROM source_runs r WHERE r.target_key=source_run_cooldowns.target_key
 AND r.uuid!=? AND r.state IN ('queued','deferred','running') AND r.available_at_ms>?)`, nowMS, item.uuid, item.prevAvailableMS, item.uuid, nowMS); err != nil {
			return nil, err
		}
	}
	return result, nil
}
