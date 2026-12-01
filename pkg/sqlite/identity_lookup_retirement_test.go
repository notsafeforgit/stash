package sqlite_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stashapp/stash/internal/ingest"
	"github.com/stashapp/stash/pkg/archive"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/sqlite"
	"github.com/stretchr/testify/require"
)

const (
	lookupCatalog = "c_11111111111111111111111111111111"
	lookupPostKey = "legacy:post:filename-lookup"
	lookupURL     = "https://www.reddit.com/comments/abc123"
)

// lookupSourceValues is one original finder row as the frozen automation
// database held it: the legacy post key and its corroborating evidence.
func lookupSourceValues(t *testing.T, alter func(map[string]any)) string {
	t.Helper()
	evidence := map[string]any{"titles": []string{"Original distinctive title"}, "texts": []string{}, "dates": []string{"2025-01-01"},
		"paths": []string{"Historical album/photo.jpg"}, "urls": []string{}, "platform": "reddit", "account_key": "reddit:handle:juniper",
		"candidate_url": lookupURL, "strict_filename_id": false}
	if alter != nil {
		alter(evidence)
	}
	encoded, err := json.Marshal(evidence)
	require.NoError(t, err)
	values, err := json.Marshal(map[string]any{"catalog_id": lookupCatalog, "post_key": lookupPostKey, "job_key": nil, "evidence_json": string(encoded), "status": "lookup"})
	require.NoError(t, err)
	return string(values)
}

// newLegacyEnrichmentFixture enriches a legacy-only post: its only identifier
// is the import-era catalog key, so the fetched post cannot be matched to it.
func newLegacyEnrichmentFixture(t *testing.T) *enrichmentExecutionFixture {
	t.Helper()
	f := newEnrichmentExecutionFixtureForPost(t, models.SourcePostIdentifier{Namespace: "legacy:catalog:" + lookupCatalog, Value: lookupPostKey}, lookupURL,
		models.SourceCollectionDefinition{Label: "Fixture feed", Kind: "feed", Namespace: "native:reddit", State: "active", TargetURL: "https://www.reddit.com/user/juniper"})
	parent := 0
	var err error
	f.complete, err = json.Marshal(archive.EnrichmentTranscript{Schema: archive.EnrichmentTranscriptSchema, URL: f.target.URL,
		RetentionPolicy: archive.SourceRetentionVersion, ExtractorVersion: "1.32.15-dev", Pending: []archive.EnrichmentReference{}, Unresolved: []archive.EnrichmentReference{},
		Records: []archive.EnrichmentRecord{
			{Kind: "post", Patch: map[string]any{"category": "reddit", "id": "abc123", "author": "juniper", "author_fullname": "t2_juniper", "title": "Fetched original title", "source_extractor_url": f.target.URL}, Removed: []string{}, ObservedAt: "2026-10-03T01:00:00Z"},
			{Kind: "post", Parent: &parent, Patch: map[string]any{"category": "imgur", "id": "child", "source_extractor_url": "https://imgur.com/child"}, Removed: []string{}, ObservedAt: "2026-10-03T01:00:01Z"},
		}})
	require.NoError(t, err)
	return f
}

// requireLegacyReview publishes the fixture's transcript and checks that the
// job stops for owner review with its fetched evidence still staged.
func requireLegacyReview(t *testing.T, f *enrichmentExecutionFixture, raw *sql.DB) {
	t.Helper()
	before := albumJobRows(t, raw, "source_post_identifiers")
	job := f.admit(t)
	running := f.claim(t, job.UUID, 0)
	head, err := f.worker.Checkpoint(t.Context(), f.tokens[0], running.Lease(), 0, f.complete)
	require.NoError(t, err)
	_, err = f.worker.Publish(t.Context(), f.tokens[0], running.Lease(), head.Revision, head.Digest)
	require.ErrorIs(t, err, models.ErrEnrichmentIdentityReview)
	require.Equal(t, before, albumJobRows(t, raw, "source_post_identifiers"), "no identifier is added")
	require.Zero(t, queryUint(t, raw, "SELECT count(*) FROM enrichment_publications"))
	retained, err := f.worker.CheckpointHead(t.Context(), f.tokens[0], job.UUID)
	require.NoError(t, err)
	require.Equal(t, head.Digest, retained.Digest, "the fetched evidence stays staged for review")
	current, err := f.worker.Find(t.Context(), f.tokens[0], job.UUID)
	require.NoError(t, err)
	require.Equal(t, "failed", current.State, "automatic retries stop")
	require.Equal(t, "post_identity_conflict", current.ErrorCode)
}

// Without the retired lookups nothing corroborates a legacy-only post, so its
// enrichment goes to owner review instead of retrying.
func TestLegacyOnlyPublicationRequiresReview(t *testing.T) {
	f := newLegacyEnrichmentFixture(t)
	raw := openRawDB(t, f.db.DatabasePath())
	defer raw.Close()
	requireLegacyReview(t, f, raw)
}

// A post that already has a native identifier is not legacy-only. A fetched
// post that is a different one stays an ordinary conflict.
func TestNativePostPublicationMismatchIsAConflict(t *testing.T) {
	f := newLegacyEnrichmentFixture(t)
	raw := openRawDB(t, f.db.DatabasePath())
	defer raw.Close()
	require.NoError(t, f.repo.WithTxn(t.Context(), func(ctx context.Context) error {
		post, err := f.repo.SourceEvidence.FindPost(ctx, f.target.PostUUID)
		if err != nil {
			return err
		}
		return f.repo.SourceEvidence.AddPostIdentifier(ctx, post.UUID, models.SourcePostIdentifier{Namespace: "native:reddit", Value: "different"}, post.Revision)
	}))
	job := f.admit(t)
	running := f.claim(t, job.UUID, 0)
	head, err := f.worker.Checkpoint(t.Context(), f.tokens[0], running.Lease(), 0, f.complete)
	require.NoError(t, err)
	_, err = f.worker.Publish(t.Context(), f.tokens[0], running.Lease(), head.Revision, head.Digest)
	require.ErrorIs(t, err, models.ErrEnrichmentConflict)
	require.NotErrorIs(t, err, models.ErrEnrichmentIdentityReview)
}

// Schema 1000142 copied only the mapped lookups of finished imports and ended
// unreleased imported work; schema 1000147 then drops those lookups.
func TestImportRetirementMigrationExcludesHeldTargetsAndLookupsRetire(t *testing.T) {
	f := newLegacyEnrichmentFixture(t)
	other := sourceTestPost(t, f.repo, models.SourcePostIdentifier{Namespace: "legacy:catalog:" + lookupCatalog, Value: "legacy:post:held"}, "")
	otherURL, err := observePostURL(f.repo, models.SourcePostURLInput{SourcePostEvidence: postLinkEvidence(other.UUID), URL: "https://www.reddit.com/comments/held"})
	require.NoError(t, err)
	path := f.db.DatabasePath()
	require.NoError(t, f.db.Close())
	raw := openRawDB(t, path)
	defer raw.Close()
	removeImportRetirementSchema(t, raw)
	_, err = raw.Exec("UPDATE schema_migrations SET version=1000141,dirty=0")
	require.NoError(t, err)
	for _, name := range []string{"enrichment_identity_lookups", "enrichment_identity_resolutions"} {
		require.Zero(t, queryUint(t, raw, "SELECT count(*) FROM sqlite_schema WHERE name='"+name+"'"))
	}

	// Frozen automation input at 1000141: one mapped lookup, one review row and
	// one lookup from an unfinished import that must not be retained.
	abs, err := filepath.Abs(path)
	require.NoError(t, err)
	unchecked, err := sql.Open("sqlite3ex", (&url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: "_fk=false"}).String())
	require.NoError(t, err)
	defer unchecked.Close()
	unchecked.SetMaxOpenConns(1)
	_, err = unchecked.Exec("DROP TRIGGER automation_discovery_record_scope")
	require.NoError(t, err)
	values := lookupSourceValues(t, nil)
	for _, snapshot := range []struct {
		uuid, state string
	}{{uuid.NewString(), "review"}, {uuid.NewString(), "running"}} {
		processed, review := 2, 1
		if snapshot.state == "running" {
			processed, review = 1, 0
		}
		_, err = unchecked.Exec(`INSERT INTO automation_discovery_imports(snapshot_uuid,manifest_sha256,policy,state,last_ordinal,source_records,processed_records,mapped_records,review_records,created_at,updated_at)
 VALUES(?,?,'automation-discovery-v1',?,2,2,?,1,?,'2026-10-08T00:00:00Z','2026-10-08T00:00:00Z')`, snapshot.uuid, strings.Repeat("a", 64), snapshot.state, processed, review)
		require.NoError(t, err)
		for ordinal, disposition := range map[int]string{1: "lookup", 2: "review"} {
			data := `{"values":` + values + `}`
			sum := sha256.Sum256([]byte(data))
			_, err = unchecked.Exec(`INSERT INTO automation_snapshot_records(snapshot_uuid,ordinal,chunk_index,source_table,source_key,data,byte_count,data_sha256)
 VALUES(?,?,0,'discovery_targets',?,?,?,?)`, snapshot.uuid, ordinal, `["`+lookupCatalog+`","key`+string(rune('0'+ordinal))+`"]`, data, len(data), hex.EncodeToString(sum[:]))
			require.NoError(t, err)
			outcome, reason := "mapped", ""
			if disposition == "review" {
				outcome, reason = "review", "candidate_conflict"
			}
			_, err = unchecked.Exec(`INSERT INTO automation_discovery_records(snapshot_uuid,ordinal,enrichment_ordinal,post_uuid,post_reference,collection_uuid,collection_revision,candidate_url,disposition,outcome,reason)
 VALUES(?,?,1,?,?,?,1,?,?,?,?)`, snapshot.uuid, ordinal, f.target.PostUUID, strings.Repeat("r", 69), f.collection.UUID, lookupURL, disposition, outcome, reason)
			require.NoError(t, err)
		}
	}
	held, err := archive.EnrichmentTargetIdentity(models.EnrichmentTargetInput{PostUUID: other.UUID, URLUUID: otherURL.URLUUID,
		CollectionUUID: f.collection.UUID, CollectionRevision: f.collection.Revision, Policy: models.EnrichmentGalleryMetadataV1, Origin: "migration"})
	require.NoError(t, err)
	_, err = raw.Exec(`INSERT INTO enrichment_targets(uuid,post_uuid,url_uuid,collection_uuid,collection_revision,policy,origin,state,priority,not_before,reason,created_at,updated_at)
 VALUES(?,?,?,?,?,'gallery-dl-metadata-v1','migration','held',10,?,'',?,?)`, held, other.UUID, otherURL.URLUUID, f.collection.UUID, f.collection.Revision, f.now, f.now, f.now)
	require.NoError(t, err)
	reviewTarget := albumJobRows(t, raw, "enrichment_targets")

	var needed *sqlite.MigrationNeededError
	require.ErrorAs(t, f.db.Open(path), &needed)
	require.NoError(t, f.db.RunAllMigrations())
	require.NoError(t, f.db.Open(path))
	require.NoError(t, f.db.AuditForTesting(path))
	f.repo = f.db.Repository()
	f.service = ingest.New(f.repo)
	f.worker.Service = f.service

	target := readEnrichmentTarget(t, f.repo, held)
	require.Equal(t, "excluded", target.State)
	require.Equal(t, "import_retired", target.Reason)
	require.Equal(t, 2, target.Revision)
	require.EqualValues(t, 2, queryUint(t, raw, "SELECT count(*) FROM enrichment_target_history WHERE target_uuid='"+held+"'"))
	require.Len(t, albumJobRows(t, raw, "enrichment_targets"), len(reviewTarget))
	require.Equal(t, "pending", readEnrichmentTarget(t, f.repo, f.target.UUID).State, "native work is unchanged")
	for _, name := range []string{"automation_snapshots", "automation_discovery_records", "catalog_snapshots", "discovery_listings", "checkpoint_handoffs",
		"enrichment_discovery_resolutions", "source_post_import_labels", "catalog_document_pending_imports", "discovery_listing_success",
		"enrichment_identity_lookups", "enrichment_identity_resolutions", "enrichment_identity_lookup_target"} {
		require.Zero(t, queryUint(t, raw, "SELECT count(*) FROM sqlite_schema WHERE name='"+name+"'"), name)
	}
	var details string
	require.NoError(t, raw.QueryRow("SELECT details FROM native_migration_history WHERE version=1000142").Scan(&details))
	require.JSONEq(t, `{"identity_lookups":1,"retired_discovery_resolutions":0,"excluded_held_targets":1,"removed_discovery_jobs":0,
 "removed_discovery_policy_upgrades":0,"catalog_snapshots":0,"automation_snapshots":0}`, details)
	require.NoError(t, raw.QueryRow("SELECT details FROM native_migration_history WHERE version=1000147").Scan(&details))
	require.JSONEq(t, `{"identity_lookups":1,"identity_resolutions":0}`, details, "only mapped lookups from finished imports were retained")
	require.Zero(t, queryUint(t, raw, "SELECT count(*) FROM pragma_foreign_key_check"))

	// The pending legacy-only target now goes to owner review.
	requireLegacyReview(t, f, raw)
}
