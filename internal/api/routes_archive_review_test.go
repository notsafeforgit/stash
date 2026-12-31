package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stashapp/stash/internal/manager/config"
	"github.com/stashapp/stash/pkg/archive"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/sqlite"
	"github.com/stretchr/testify/require"
)

func TestArchiveReviewQueueHTTPPopulatedContracts(t *testing.T) {
	_, repo, scene := nativeMetadataFixture(t)
	require.NoError(t, repo.WithTxn(t.Context(), func(ctx context.Context) error {
		account, err := repo.SourceAccount.Create(ctx, "native:reddit", "Review account")
		if err != nil {
			return err
		}
		if _, err := repo.SourceCollection.Put(ctx, models.SourceCollectionInput{Origin: "review", SourceCollectionDefinition: models.SourceCollectionDefinition{
			Label: "Subscribed account", Kind: "account", Namespace: account.Namespace, State: "active", AccountUUID: &account.UUID}}); err != nil {
			return err
		}
		if _, err := repo.SourceCollection.Put(ctx, models.SourceCollectionInput{UUID: "6f9d3a52-8a51-4c43-9c39-1c0cbb1f1d2e", Origin: "ingest",
			Reason: "Linked Redgifs uploader observed in Reddit profile capture 0a61ac7f-b315-4a99-99d2-caf57e02b72c",
			SourceCollectionDefinition: models.SourceCollectionDefinition{Label: "Redgifs / reposted (held: repost limit)", Kind: "account",
				Namespace: "native:redgifs", State: "active", TargetURL: "https://www.redgifs.com/users/reposted"}}); err != nil {
			return err
		}
		post, err := repo.SourceEvidence.EnsurePost(ctx, models.SourcePostIdentifier{Namespace: "native:reddit", Value: "review-queue"}, "")
		if err != nil {
			return err
		}
		payload, err := archive.PrepareRetainedCapture("gallery-dl", "reddit", []byte(`{"category":"reddit","id":"review-queue","title":"Retained post"}`))
		if err != nil {
			return err
		}
		title := "Retained post"
		_, err = repo.SourceEvidence.RecordCapture(ctx, models.SourceCaptureInput{UUID: uuid.NewString(), PostUUID: post.UUID, Origin: "gallery-dl", Platform: "reddit", CapturedAt: time.Now().UTC(), RetentionPolicy: archive.SourceRetentionVersion, Metadata: models.SourcePostMetadata{Title: &title}, Payload: *payload})
		if err != nil {
			return err
		}
		_, err = repo.SourceAttachment.RecordMediaEvidence(ctx, models.SourceMediaEvidence{UUID: uuid.NewString(), PostUUID: post.UUID, MediaUUID: scene, Basis: "legacy", Details: []byte(`{}`)})
		if err != nil {
			return err
		}
		producer, err := repo.Ingest.CreateProducer(ctx, "Review fixture")
		if err != nil {
			return err
		}
		deferredCollection, err := repo.SourceCollection.Put(ctx, models.SourceCollectionInput{UUID: "7b8f9c2a-3d4e-4f5a-8b6c-1d2e3f4a5b6c", Origin: "review", SourceCollectionDefinition: models.SourceCollectionDefinition{
			Label: "Reddit / deferred_example", Kind: "account", Namespace: "native:reddit", State: "active", TargetURL: "https://www.reddit.com/user/deferred_example/submitted/"}})
		if err != nil {
			return err
		}
		now := time.Now().UTC().Truncate(time.Millisecond)
		submitted, err := repo.SourceRun.Submit(ctx, producer.UUID, models.SourceRunRequest{RequestUUID: uuid.NewString(), CollectionUUID: deferredCollection.UUID,
			CollectionRevision: deferredCollection.Revision, Operation: "enrich", PolicySHA256: strings.Repeat("a", 64), Window: models.SourceWindow{Until: now}}, now, 100)
		if err != nil {
			return err
		}
		owner := uuid.NewString()
		claimed, err := repo.SourceRun.Claim(ctx, submitted.UUID, producer.UUID, owner, submitted.PolicySHA256, now, time.Minute)
		if err != nil {
			return err
		}
		_, err = repo.SourceRun.Finish(ctx, claimed.Lease(),
			models.SourceRunOutcome{State: "deferred", ErrorCode: "source_rejected"}, now.Add(time.Second))
		return err
	}))
	handler := (&nativeArchiveRoutes{repo: repo}).router()
	fixtures := map[string]json.RawMessage{}
	for _, kind := range []string{"accounts", "media", "sources", "runs"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/review-queue/"+kind, nil))
		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		var page models.ArchiveReviewPage
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &page))
		require.Equal(t, kind, page.Kind)
		require.Len(t, page.Items, 1)
		require.Equal(t, 1, page.Checked)
		require.Empty(t, page.Next)
		for _, private := range []string{`"payload"`, `"settings"`, `"request_json"`} {
			require.NotContains(t, w.Body.String(), private)
		}
		fixtures[kind] = append(json.RawMessage(nil), w.Body.Bytes()...)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/review-summary", nil))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, `{"sources":1,"runs":1,"pauses":0}`, w.Body.String())
	fixtures["summary"] = append(json.RawMessage(nil), w.Body.Bytes()...)
	// Opt-in fixture export lets the browser client validate actual HTTP bytes.
	// Normal test runs never rewrite checked-in fixtures.
	if path := os.Getenv("STASH_REVIEW_QUEUE_FIXTURE"); path != "" {
		encoded, err := json.MarshalIndent(fixtures, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, append(encoded, '\n'), 0600))
	}
}

func TestArchiveReviewQueueHTTPReadOnlyAndStrictFilters(t *testing.T) {
	config.InitializeEmpty()
	db := sqlite.NewDatabase()
	require.NoError(t, db.Open(filepath.Join(t.TempDir(), "queue.sqlite")))
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	handler := (&nativeArchiveRoutes{repo: db.Repository()}).router()
	for _, kind := range []string{"accounts", "media", "sources", "runs"} {
		for _, tc := range []struct {
			method, suffix string
			status         int
		}{
			{http.MethodGet, "", 200}, {http.MethodGet, "?limit=1", 200},
			{http.MethodGet, "?after=" + uuid.NewString(), 200},
			{http.MethodGet, "?after=bad", 400}, {http.MethodGet, "?after=", 400},
			{http.MethodGet, "?limit=0", 400}, {http.MethodGet, "?limit=51", 400},
			{http.MethodGet, "?limit=one", 400}, {http.MethodGet, "?limit=1&limit=2", 400},
			{http.MethodGet, "?apply=true", 400}, {http.MethodPost, "", 405},
		} {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(tc.method, "/review-queue/"+kind+tc.suffix, nil))
			require.Equal(t, tc.status, w.Code, "%s %s: %s", tc.method, tc.suffix, w.Body.String())
			switch tc.status {
			case 200:
				require.JSONEq(t, `{"kind":"`+kind+`","items":[],"checked":0}`, w.Body.String())
			case 400:
				require.Contains(t, w.Body.String(), "invalid_review_queue_request")
			}
		}
	}
	// Historical metadata edits were retired in schema 1000144.
	for _, kind := range []string{"unknown", "metadata"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/review-queue/"+kind, nil))
		require.Equal(t, http.StatusBadRequest, w.Code, kind)
	}
	for _, tc := range []struct {
		method, suffix string
		status         int
	}{{http.MethodGet, "", 200}, {http.MethodGet, "?limit=1", 400}, {http.MethodPost, "", 405}} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, "/review-summary"+tc.suffix, nil))
		require.Equal(t, tc.status, w.Code, "%s %s: %s", tc.method, tc.suffix, w.Body.String())
		if tc.status == 200 {
			require.JSONEq(t, `{"sources":0,"runs":0,"pauses":0}`, w.Body.String())
		}
	}
}
