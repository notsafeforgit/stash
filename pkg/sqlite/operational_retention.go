package sqlite

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jmoiron/sqlx"
	"github.com/stashapp/stash/pkg/txn"
)

const (
	// DefaultOperationalHistoryRetention is the age after which completed
	// operational history (finished download transfer logs, settled ingest
	// receipts, and terminal ephemeral archive jobs) may be pruned.
	DefaultOperationalHistoryRetention = 30 * 24 * time.Hour

	retentionBatchSize = 2000
	receiptWindowSize  = 5000
)

// OperationalHistoryPruneResult summarizes rows removed by PruneOperationalHistory.
type OperationalHistoryPruneResult struct {
	AttachmentDownloads    int64 `json:"attachment_downloads"`
	IngestReceipts         int64 `json:"ingest_receipts"`
	ArchiveJobs            int64 `json:"archive_jobs"`
	ArchiveJobAttempts     int64 `json:"archive_job_attempts"`
	ArchiveJobSubmissions  int64 `json:"archive_job_submissions"`
	TranslationJobTargets  int64 `json:"translation_job_targets"`
	FreelistPagesReclaimed int64 `json:"freelist_pages_reclaimed,omitempty"`
}

// TotalDeleted returns the total number of rows removed across all pruned tables.
func (r *OperationalHistoryPruneResult) TotalDeleted() int64 {
	if r == nil {
		return 0
	}
	return r.AttachmentDownloads + r.IngestReceipts + r.ArchiveJobs +
		r.ArchiveJobAttempts + r.ArchiveJobSubmissions + r.TranslationJobTargets
}

// PruneOperationalHistory removes operational history older than cutoff in
// bounded, cancellable transactions while preserving all library data,
// provenance/enrichment records, account profile receipts, active runs, and
// every cross-table foreign-key and audit invariant.
func (db *Database) PruneOperationalHistory(ctx context.Context, cutoff time.Time, progress func(phase string, count int64)) (*OperationalHistoryPruneResult, error) {
	result := &OperationalHistoryPruneResult{}
	cutoffUTC := cutoff.UTC()
	cutoffMs := cutoffUTC.UnixMilli()
	cutoffText := cutoffUTC.Format("2006-01-02 15:04:05")

	if err := db.pruneAttachmentDownloads(ctx, cutoffMs, result, progress); err != nil {
		return result, err
	}
	if err := db.pruneIngestReceipts(ctx, cutoffMs, cutoffText, result, progress); err != nil {
		return result, err
	}
	if err := db.pruneArchiveJobs(ctx, cutoffMs, result, progress); err != nil {
		return result, err
	}

	return result, nil
}

// pruneAttachmentDownloads deletes source_attachment_downloads rows belonging
// to finished source_runs older than cutoffMs (excluding runs with active
// retries) together with their matching attachment.download ingest_receipts in
// the same atomic transaction so validateAttachmentDownloadSchema holds at
// every batch boundary.
func (db *Database) pruneAttachmentDownloads(ctx context.Context, cutoffMs int64, result *OperationalHistoryPruneResult, progress func(string, int64)) error {
	var lastID int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var nextLastID int64
		var batchDownloads, batchReceipts int64
		err := txn.WithTxn(ctx, db, func(ctx context.Context) error {
			var windowEnd int64
			if err := dbWrapper.Get(ctx, &windowEnd, `SELECT COALESCE(MAX(id), 0) FROM (
				SELECT id FROM source_attachment_downloads WHERE id > ? ORDER BY id LIMIT ?
			)`, lastID, retentionBatchSize); err != nil {
				return err
			}
			if windowEnd == 0 {
				return nil
			}
			nextLastID = windowEnd

			type dlRow struct {
				ID           int64  `db:"id"`
				ProducerUUID string `db:"producer_uuid"`
				EventUUID    string `db:"event_uuid"`
			}
			var rows []dlRow
			if err := dbWrapper.Select(ctx, &rows, `SELECT d.id, d.producer_uuid, d.event_uuid
				FROM source_attachment_downloads d
				JOIN source_runs r ON r.uuid = d.run_uuid
				WHERE d.id > ? AND d.id <= ?
				  AND r.state IN ('succeeded', 'cancelled')
				  AND r.updated_at_ms < ?
				  AND NOT EXISTS (
				    SELECT 1 FROM source_run_attachment_retries rt
				    WHERE rt.run_uuid = d.run_uuid
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM source_run_attachment_retries rt
				    WHERE rt.producer_uuid = d.producer_uuid
				      AND rt.event_uuid = d.event_uuid
				  )`, lastID, windowEnd, cutoffMs); err != nil {
				return err
			}
			if len(rows) == 0 {
				return nil
			}

			ids := make([]int64, len(rows))
			for i, r := range rows {
				ids[i] = r.ID
			}
			delQuery, delArgs, err := sqlx.In(`DELETE FROM source_attachment_downloads WHERE id IN (?)`, ids)
			if err != nil {
				return err
			}
			res, err := dbWrapper.Exec(ctx, delQuery, delArgs...)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err == nil {
				batchDownloads = n
			}

			// Delete the exact matching attachment.download ingest_receipts atomically.
			var tuples strings.Builder
			args := make([]any, 0, len(rows)*2)
			for i, r := range rows {
				if i > 0 {
					tuples.WriteByte(',')
				}
				tuples.WriteString("(?,?)")
				args = append(args, r.ProducerUUID, r.EventUUID)
			}
			res, err = dbWrapper.Exec(ctx, `DELETE FROM ingest_receipts WHERE kind = 'attachment.download' AND (producer_uuid, event_uuid) IN (`+tuples.String()+`)`, args...)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err == nil {
				batchReceipts = n
			}
			return nil
		})
		if err != nil {
			return fmt.Errorf("pruning attachment downloads: %w", err)
		}
		if nextLastID == 0 {
			return nil
		}
		lastID = nextLastID
		result.AttachmentDownloads += batchDownloads
		result.IngestReceipts += batchReceipts
		if progress != nil && batchDownloads > 0 {
			progress("attachment downloads", result.AttachmentDownloads)
		}
	}
}

// pruneIngestReceipts deletes settled source.capture and file.completed
// receipts older than cutoff whose run is finished and no longer referenced by
// any remaining source_attachment_downloads rows. account.profile receipts are
// never pruned.
func (db *Database) pruneIngestReceipts(ctx context.Context, cutoffMs int64, cutoffText string, result *OperationalHistoryPruneResult, progress func(string, int64)) error {
	var lastRowID int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var nextRowID int64
		var batchDeleted int64
		err := txn.WithTxn(ctx, db, func(ctx context.Context) error {
			var windowEnd int64
			if err := dbWrapper.Get(ctx, &windowEnd, `SELECT COALESCE(MAX(rid), 0) FROM (
				SELECT rowid AS rid FROM ingest_receipts WHERE rowid > ? ORDER BY rowid LIMIT ?
			)`, lastRowID, receiptWindowSize); err != nil {
				return err
			}
			if windowEnd == 0 {
				return nil
			}
			nextRowID = windowEnd

			res, err := dbWrapper.Exec(ctx, `DELETE FROM ingest_receipts
				WHERE rowid > ? AND rowid <= ?
				  AND kind IN ('source.capture', 'file.completed')
				  AND committed_at < ?
				  AND NOT EXISTS (
				    SELECT 1 FROM source_runs r
				    WHERE r.uuid = ingest_receipts.run_uuid
				      AND (r.state NOT IN ('succeeded', 'cancelled') OR r.updated_at_ms >= ?)
				  )
				  AND NOT EXISTS (
				    SELECT 1 FROM source_attachment_downloads d
				    WHERE d.producer_uuid = ingest_receipts.producer_uuid
				      AND d.run_uuid = ingest_receipts.run_uuid
				  )`, lastRowID, windowEnd, cutoffText, cutoffMs)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err == nil {
				batchDeleted = n
			}
			return nil
		})
		if err != nil {
			return fmt.Errorf("pruning ingest receipts: %w", err)
		}
		if nextRowID == 0 {
			return nil
		}
		lastRowID = nextRowID
		result.IngestReceipts += batchDeleted
		if progress != nil && batchDeleted > 0 {
			progress("ingest receipts", result.IngestReceipts)
		}
	}
}

// pruneArchiveJobs deletes finished ephemeral archive jobs (media.verify,
// text.translate, album.backfill) older than cutoffMs together with their
// child translation_job_targets, archive_job_submissions, and
// archive_job_attempts rows. post.enrich and post.merge_notify jobs are never
// pruned so enrichment provenance and merge notifications remain intact.
func (db *Database) pruneArchiveJobs(ctx context.Context, cutoffMs int64, result *OperationalHistoryPruneResult, progress func(string, int64)) error {
	kinds := []string{"media.verify", "text.translate", "album.backfill"}
	states := []string{"succeeded", "failed", "cancelled"}

	for _, kind := range kinds {
		for _, state := range states {
			var lastID int64
			for {
				if err := ctx.Err(); err != nil {
					return err
				}
				var nextLastID int64
				var batchTargets, batchSubs, batchAttempts, batchJobs int64
				err := txn.WithTxn(ctx, db, func(ctx context.Context) error {
					var windowEnd int64
					if err := dbWrapper.Get(ctx, &windowEnd, `SELECT COALESCE(MAX(id), 0) FROM (
						SELECT id FROM archive_jobs WHERE kind = ? AND state = ? AND id > ? ORDER BY id LIMIT ?
					)`, kind, state, lastID, retentionBatchSize); err != nil {
						return err
					}
					if windowEnd == 0 {
						return nil
					}
					nextLastID = windowEnd

					var jobUUIDs []string
					if err := dbWrapper.Select(ctx, &jobUUIDs, `SELECT j.uuid
						FROM archive_jobs j
						WHERE j.kind = ? AND j.state = ? AND j.id > ? AND j.id <= ?
						  AND j.updated_at_ms < ?
						  AND NOT EXISTS (SELECT 1 FROM ingest_receipts r WHERE r.job_uuid = j.uuid)
						  AND NOT EXISTS (SELECT 1 FROM enrichment_publications p WHERE p.job_uuid = j.uuid)
						  AND NOT EXISTS (SELECT 1 FROM post_consolidation_reviews p WHERE p.notification_job_uuid = j.uuid)
						  AND NOT EXISTS (SELECT 1 FROM metadata_worker_attempt_policies p WHERE p.job_uuid = j.uuid)
						  AND NOT EXISTS (SELECT 1 FROM metadata_request_permits p WHERE p.job_uuid = j.uuid)`,
						kind, state, lastID, windowEnd, cutoffMs); err != nil {
						return err
					}
					if len(jobUUIDs) == 0 {
						return nil
					}

					if kind == "text.translate" {
						q, args, err := sqlx.In(`DELETE FROM translation_job_targets WHERE job_uuid IN (?)`, jobUUIDs)
						if err != nil {
							return err
						}
						res, err := dbWrapper.Exec(ctx, q, args...)
						if err != nil {
							return err
						}
						if n, err := res.RowsAffected(); err == nil {
							batchTargets = n
						}
					}

					q, args, err := sqlx.In(`DELETE FROM archive_job_submissions WHERE job_uuid IN (?)`, jobUUIDs)
					if err != nil {
						return err
					}
					res, err := dbWrapper.Exec(ctx, q, args...)
					if err != nil {
						return err
					}
					if n, err := res.RowsAffected(); err == nil {
						batchSubs = n
					}

					q, args, err = sqlx.In(`DELETE FROM archive_job_attempts WHERE job_uuid IN (?)`, jobUUIDs)
					if err != nil {
						return err
					}
					res, err = dbWrapper.Exec(ctx, q, args...)
					if err != nil {
						return err
					}
					if n, err := res.RowsAffected(); err == nil {
						batchAttempts = n
					}

					q, args, err = sqlx.In(`DELETE FROM archive_jobs WHERE uuid IN (?)`, jobUUIDs)
					if err != nil {
						return err
					}
					res, err = dbWrapper.Exec(ctx, q, args...)
					if err != nil {
						return err
					}
					if n, err := res.RowsAffected(); err == nil {
						batchJobs = n
					}
					return nil
				})
				if err != nil {
					return fmt.Errorf("pruning %s (%s) archive jobs: %w", kind, state, err)
				}
				if nextLastID == 0 {
					break
				}
				lastID = nextLastID
				result.TranslationJobTargets += batchTargets
				result.ArchiveJobSubmissions += batchSubs
				result.ArchiveJobAttempts += batchAttempts
				result.ArchiveJobs += batchJobs
				if progress != nil && batchJobs > 0 {
					progress("archive jobs", result.ArchiveJobs)
				}
			}
		}
	}
	return nil
}

// IncrementalVacuum reclaims up to maxPages freelist pages if auto_vacuum is
// configured in INCREMENTAL mode (mode 2). When auto_vacuum is NONE (mode 0),
// it is a fast no-op until the next full VACUUM switches the database to
// INCREMENTAL mode.
func (db *Database) IncrementalVacuum(ctx context.Context, maxPages int) (int64, error) {
	var mode int
	if err := db.writeDB.GetContext(ctx, &mode, "PRAGMA auto_vacuum"); err != nil {
		return 0, err
	}
	if mode != 2 {
		return 0, nil
	}
	var before int64
	if err := db.writeDB.GetContext(ctx, &before, "PRAGMA freelist_count"); err != nil {
		return 0, err
	}
	if before == 0 {
		return 0, nil
	}
	if maxPages > 0 {
		if _, err := db.writeDB.ExecContext(ctx, fmt.Sprintf("PRAGMA incremental_vacuum(%d)", maxPages)); err != nil {
			return 0, err
		}
	} else {
		if _, err := db.writeDB.ExecContext(ctx, "PRAGMA incremental_vacuum"); err != nil {
			return 0, err
		}
	}
	var after int64
	if err := db.writeDB.GetContext(ctx, &after, "PRAGMA freelist_count"); err != nil {
		return 0, err
	}
	if before > after {
		return before - after, nil
	}
	return 0, nil
}
