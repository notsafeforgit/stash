package sqlite_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stashapp/stash/internal/ingest"
	"github.com/stashapp/stash/pkg/archive"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/sqlite"
	"github.com/stretchr/testify/require"
)

func TestPruneOperationalHistoryPreservesRecentActiveAndAuditInvariants(t *testing.T) {
	f, oldEvent, _ := downloadSQLFixture(t)

	// Record attachment.download on the first run and finish the run.
	oldBody, err := json.Marshal(oldEvent)
	require.NoError(t, err)
	_, err = f.service.AttachmentDownload(t.Context(), f.token, oldBody, ingest.Digest(oldBody))
	require.NoError(t, err)

	// Use a cutoff after oldRun finishes (at t0) and before recentRun runs (at t1).
	t0 := f.now
	t1 := t0.Add(2 * time.Hour)
	cutoff := t0.Add(time.Hour)
	oldTime := t0
	now := t1

	var oldVerifyUUID, recentVerifyUUID, oldAlbumUUID string
	require.NoError(t, f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		submitAndSucceed := func(kind string, workKey string, at time.Time) (string, error) {
			j, err := f.repo.ArchiveJob.Submit(ctx, models.ArchiveJobSubmission{
				RequestUUID: uuid.NewString(),
				Kind:        kind,
				WorkKey:     workKey,
				ResourceKey: workKey,
				Arguments:   json.RawMessage(`{"version":1}`),
				Priority:    10,
				MaxAttempts: 3,
				AvailableAt: at,
			}, at, 100)
			if err != nil {
				return "", err
			}
			owner := uuid.NewString()
			claimed, err := f.repo.ArchiveJob.ClaimByID(ctx, j.UUID, j.Revision, owner, at, time.Minute)
			if err != nil {
				return "", err
			}
			if _, err := f.repo.ArchiveJob.Finish(ctx, claimed.Lease(), at, models.ArchiveJobOutcome{
				State:  "succeeded",
				Result: json.RawMessage(`{"ok":true}`),
			}); err != nil {
				return "", err
			}
			return claimed.UUID, nil
		}

		var err error
		oldVerifyUUID, err = submitAndSucceed(models.ArchiveJobVerifyMedia, ingest.Digest([]byte("old-verify")), oldTime)
		if err != nil {
			return err
		}
		recentVerifyUUID, err = submitAndSucceed(models.ArchiveJobVerifyMedia, ingest.Digest([]byte("recent-verify")), now)
		if err != nil {
			return err
		}
		oldAlbumUUID, err = submitAndSucceed(models.ArchiveJobBackfillAlbum, ingest.Digest([]byte("old-album")), oldTime)
		if err != nil {
			return err
		}
		return nil
	}))

	// Finish the first source_run at t0 (before cutoff).
	require.NoError(t, f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		_, err := f.repo.SourceRun.Finish(ctx, models.SourceRunLease{
			RunUUID:      oldEvent.RunUUID,
			ProducerUUID: oldEvent.ProducerUUID,
			OwnerUUID:    oldEvent.OwnerUUID,
			Fence:        oldEvent.Fence,
		}, models.SourceRunOutcome{State: "succeeded"}, t0)
		return err
	}))

	// Create a second recent run at t1 (after cutoff) with its own capture + attachment.download that MUST be preserved.
	req2 := f.request()
	req2.CooldownSeconds = 0
	f.now = t1
	recentRun := f.claim(t, f.submit(t, req2))
	require.NotNil(t, recentRun)
	recentCapture := ingest.CaptureEvent{
		Protocol: 1, ProducerUUID: f.producer.UUID, EventUUID: uuid.NewString(), RunUUID: recentRun.UUID,
		CollectionUUID: f.collection.UUID, CollectionRevision: f.collection.Revision, RootUUID: &f.root.UUID,
		Kind: "source.capture", ObservedAt: now, ExtractorVersion: "fixture", RetentionPolicy: archive.SourceRetentionVersion,
		Post:   ingest.PostReference{Namespace: "native:reddit", Value: "recent-download-post"},
		Source: []byte(`{"category":"reddit","id":"recent-download-post","url":"https://i.redd.it/recent.jpg"}`),
	}
	recentCaptureBody, err := json.Marshal(recentCapture)
	require.NoError(t, err)
	recentReceipt, err := f.service.Capture(t.Context(), f.token, recentCaptureBody, ingest.Digest(recentCaptureBody))
	require.NoError(t, err)

	var recentAttachment *models.SourceAttachment
	require.NoError(t, f.repo.WithReadTxn(t.Context(), func(ctx context.Context) error {
		var err error
		recentAttachment, err = f.repo.SourceAttachment.Lookup(ctx, recentReceipt.PostUUID, models.SourcePostIdentifier{Namespace: "native:reddit", Value: "recent"})
		return err
	}))
	require.NotNil(t, recentAttachment)

	recentDownloadEvent := ingest.AttachmentDownloadEvent{
		Protocol: 1, ProducerUUID: f.producer.UUID, EventUUID: uuid.NewString(), RunUUID: recentRun.UUID,
		CollectionUUID: f.collection.UUID, CollectionRevision: f.collection.Revision, RootUUID: f.root.UUID,
		Kind: "attachment.download", ObservedAt: now, OwnerUUID: recentRun.OwnerUUID, Fence: recentRun.Fence,
		TransferSequence: 18, CaptureEventUUID: recentCapture.EventUUID,
		Attachment: ingest.PostReference{Namespace: recentAttachment.Reference.Namespace, Value: recentAttachment.Reference.Value},
		State:      "started",
	}
	recentDownloadBody, err := json.Marshal(recentDownloadEvent)
	require.NoError(t, err)
	_, err = f.service.AttachmentDownload(t.Context(), f.token, recentDownloadBody, ingest.Digest(recentDownloadBody))
	require.NoError(t, err)

	// Align receipt committed_at with t0 (before cutoff) and t1 (after cutoff).
	raw := openRawDB(t, f.db.DatabasePath())
	defer raw.Close()
	_, err = raw.Exec("DROP TRIGGER ingest_receipt_immutable")
	require.NoError(t, err)
	_, err = raw.Exec("UPDATE ingest_receipts SET committed_at=? WHERE run_uuid=?", t0.UTC().Format("2006-01-02 15:04:05"), oldEvent.RunUUID)
	require.NoError(t, err)
	_, err = raw.Exec("UPDATE ingest_receipts SET committed_at=? WHERE run_uuid=?", t1.UTC().Format("2006-01-02 15:04:05"), recentRun.UUID)
	require.NoError(t, err)
	_, err = raw.Exec("CREATE TRIGGER ingest_receipt_immutable BEFORE UPDATE ON ingest_receipts BEGIN SELECT RAISE(ABORT,'ingestion receipts are immutable'); END")
	require.NoError(t, err)

	// Run the 30-day operational history pruner.
	res, err := f.db.PruneOperationalHistory(t.Context(), cutoff, nil)
	require.NoError(t, err)
	require.EqualValues(t, 1, res.AttachmentDownloads, "old finished download pruned")
	require.EqualValues(t, 2, res.IngestReceipts, "old attachment.download + source.capture receipts pruned")
	require.EqualValues(t, 2, res.ArchiveJobs, "old media.verify + album.backfill jobs pruned")
	require.EqualValues(t, 2, res.ArchiveJobAttempts)
	require.EqualValues(t, 2, res.ArchiveJobSubmissions)

	// Verify recent run, recent download, recent receipts, and recent job remain intact.
	require.EqualValues(t, 1, queryUint(t, raw, "SELECT count(*) FROM source_attachment_downloads WHERE run_uuid='"+recentRun.UUID+"'"))
	require.EqualValues(t, 0, queryUint(t, raw, "SELECT count(*) FROM source_attachment_downloads WHERE run_uuid='"+oldEvent.RunUUID+"'"))
	require.EqualValues(t, 2, queryUint(t, raw, "SELECT count(*) FROM ingest_receipts WHERE run_uuid='"+recentRun.UUID+"'"))
	require.EqualValues(t, 0, queryUint(t, raw, "SELECT count(*) FROM ingest_receipts WHERE run_uuid='"+oldEvent.RunUUID+"'"))
	require.EqualValues(t, 0, queryUint(t, raw, "SELECT count(*) FROM archive_jobs WHERE uuid IN ('"+oldVerifyUUID+"','"+oldAlbumUUID+"')"))
	require.EqualValues(t, 1, queryUint(t, raw, "SELECT count(*) FROM archive_jobs WHERE uuid='"+recentVerifyUUID+"'"))

	// Source posts & captures MUST remain completely intact.
	require.EqualValues(t, 2, queryUint(t, raw, "SELECT count(*) FROM source_posts"))
	require.EqualValues(t, 2, queryUint(t, raw, "SELECT count(*) FROM source_captures"))

	// Full FK and native schema audit MUST pass cleanly.
	require.Zero(t, queryUint(t, raw, "SELECT count(*) FROM pragma_foreign_key_check"))
	require.NoError(t, f.db.AuditForTesting(f.db.DatabasePath()))

	// Vacuum must switch auto_vacuum to INCREMENTAL (mode 2) and IncrementalVacuum must succeed cleanly.
	require.NoError(t, f.db.Vacuum(t.Context()))
	require.EqualValues(t, 2, queryUint(t, raw, "PRAGMA auto_vacuum"))
	_, err = f.db.IncrementalVacuum(t.Context(), 100)
	require.NoError(t, err)

	// Second prune pass must be an idempotent no-op.
	res2, err := f.db.PruneOperationalHistory(t.Context(), cutoff, nil)
	require.NoError(t, err)
	require.Zero(t, res2.TotalDeleted())
}

func explainOpenReadTargets(t *testing.T, raw *sql.DB, query string, args ...any) (opened, opcodes []string) {
	t.Helper()
	rootNames := map[int]string{}
	schemaRows, err := raw.Query("SELECT rootpage, name FROM sqlite_schema WHERE rootpage IS NOT NULL")
	require.NoError(t, err)
	defer schemaRows.Close()
	for schemaRows.Next() {
		var root int
		var name string
		require.NoError(t, schemaRows.Scan(&root, &name))
		rootNames[root] = name
	}
	require.NoError(t, schemaRows.Err())

	rows, err := raw.Query("EXPLAIN "+query, args...)
	require.NoError(t, err)
	defer rows.Close()

	for rows.Next() {
		var addr, p1, p2, p3 int
		var opcode string
		var p4, p5, comment sql.NullString
		require.NoError(t, rows.Scan(&addr, &opcode, &p1, &p2, &p3, &p4, &p5, &comment))
		opcodes = append(opcodes, opcode)
		if opcode == "OpenRead" {
			if name, ok := rootNames[p2]; ok {
				opened = append(opened, name)
			}
		}
	}
	require.NoError(t, rows.Err())
	return opened, opcodes
}

func TestPruneOperationalHistoryForeignKeyDeletesUseIndexes(t *testing.T) {
	db, _ := archiveTestDatabase(t)
	path := db.DatabasePath()
	require.NoError(t, db.Close())

	raw := openRawDB(t, path)
	defer raw.Close()
	_, err := raw.Exec("PRAGMA foreign_keys = ON")
	require.NoError(t, err)

	// Deleting from ingest_receipts must check source_attachment_downloads(producer_uuid, file_event_uuid)
	// using the dedicated partial index instead of scanning attachment_download_sequence_phase by producer_uuid
	// or DeferredSeek-ing into source_attachment_downloads.
	receiptOpened, receiptOpcodes := explainOpenReadTargets(t, raw, "DELETE FROM ingest_receipts WHERE producer_uuid = ? AND event_uuid = ?", "p", "e")
	require.Contains(t, receiptOpened, "attachment_download_file_event")
	require.NotContains(t, receiptOpened, "attachment_download_sequence_phase")
	require.NotContains(t, receiptOpened, "source_attachment_downloads")
	require.NotContains(t, receiptOpcodes, "Rewind")

	// Deleting from source_attachment_downloads must check source_run_attachment_retries(producer_uuid, event_uuid)
	// using its index instead of rewinding the retries table.
	downloadOpened, downloadOpcodes := explainOpenReadTargets(t, raw, "DELETE FROM source_attachment_downloads WHERE id = ?", 1)
	require.Contains(t, downloadOpened, "source_run_attachment_retries_source")
	require.NotContains(t, downloadOpened, "source_run_attachment_retries")
	require.NotContains(t, downloadOpcodes, "Rewind")
}

func TestAttachmentDownloadFileEventIndexMigration(t *testing.T) {
	db, _ := archiveTestDatabase(t)
	path := db.DatabasePath()
	require.NoError(t, db.Close())

	raw := openRawDB(t, path)
	defer raw.Close()

	removeAttachmentDownloadFileEventIndexSchema(t, raw)
	_, err := raw.Exec("UPDATE schema_migrations SET version=1000148,dirty=0")
	require.NoError(t, err)

	var needed *sqlite.MigrationNeededError
	require.True(t, errors.As(db.Open(path), &needed))
	require.NoError(t, db.RunAllMigrations())
	require.NoError(t, db.ReInitialise())
	require.Equal(t, sqlite.GetRequiredSchemaVersion(), db.Version())
	require.NoError(t, db.AuditForTesting(path))
	require.NoError(t, db.Close())

	_, err = raw.Exec("DROP INDEX attachment_download_file_event")
	require.NoError(t, err)
	require.ErrorContains(t, db.Open(path), "missing attachment_download_file_event")
}
