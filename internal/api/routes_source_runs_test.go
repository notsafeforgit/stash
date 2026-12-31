package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stashapp/stash/internal/ingest"
	"github.com/stashapp/stash/internal/manager/config"
	"github.com/stashapp/stash/pkg/archive"
	"github.com/stashapp/stash/pkg/models"
	"github.com/stashapp/stash/pkg/sqlite"
	"github.com/stretchr/testify/require"
)

func TestSourceRunHTTPScopedOwnershipAndLateEvidence(t *testing.T) {
	config.InitializeEmpty()
	db := sqlite.NewDatabase()
	require.NoError(t, db.Open(filepath.Join(t.TempDir(), "runs.sqlite")))
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	service := ingest.New(db.Repository())
	routes := &ingestRoutes{service: service}
	var collection *models.SourceCollection
	var producer, other *models.IngestProducer
	require.NoError(t, service.Repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		collection, err = service.Repo.SourceCollection.Put(ctx, models.SourceCollectionInput{Origin: "review", SourceCollectionDefinition: models.SourceCollectionDefinition{Label: "Source", Kind: "feed", Namespace: "native:reddit", State: "active", TargetURL: "https://www.reddit.com/user/example/submitted/"}})
		if err != nil {
			return err
		}
		producer, err = service.Repo.Ingest.CreateProducer(ctx, "Host")
		if err != nil {
			return err
		}
		other, err = service.Repo.Ingest.CreateProducer(ctx, "n8n")
		return err
	}))
	scopes := []models.IngestScope{{CollectionUUID: collection.UUID}}
	credential, token, err := service.IssueCredential(t.Context(), producer.UUID, scopes, nil)
	require.NoError(t, err)
	_, otherToken, err := service.IssueCredential(t.Context(), other.UUID, scopes, nil)
	require.NoError(t, err)
	handler := withIngestRoutes(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTeapot) }), service, false)
	request := func(h http.Handler, method, target, auth string, body any) *httptest.ResponseRecorder {
		var encoded []byte
		if body != nil {
			var err error
			encoded, err = json.Marshal(body)
			require.NoError(t, err)
		}
		r := httptest.NewRequest(method, target, bytes.NewReader(encoded))
		r.Header.Set("Content-Type", "application/json")
		if auth != "" {
			r.Header.Set("Authorization", "Bearer "+auth)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	input := models.SourceRunRequest{RequestUUID: uuid.NewString(), CollectionUUID: collection.UUID, CollectionRevision: collection.Revision, Operation: "enrich", PolicySHA256: strings.Repeat("a", 64), Window: models.SourceWindow{Until: time.Now().UTC().Truncate(time.Millisecond)}}
	ready := map[string]any{"root_uuid": uuid.NewString(), "policy_sha256": input.PolicySHA256}
	require.Equal(t, http.StatusUnauthorized, request(handler, http.MethodPost, ingestPath+"/runs/ready", "", ready).Code)
	require.Equal(t, http.StatusForbidden, request(handler, http.MethodPost, ingestPath+"/runs/ready", token, ready).Code, "an unbound scope does not grant a media root")
	require.Equal(t, http.StatusBadRequest, request(handler, http.MethodPost, ingestPath+"/runs/ready", token, map[string]any{"command": "arbitrary"}).Code)
	require.Equal(t, http.StatusUnauthorized, request(handler, http.MethodPost, ingestPath+"/runs", "", input).Code)
	require.Equal(t, http.StatusBadRequest, request(handler, http.MethodPost, ingestPath+"/runs", token, map[string]any{"command": "gallery-dl arbitrary-command"}).Code)
	w := request(handler, http.MethodPost, ingestPath+"/runs", token, input)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var run models.SourceRun
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	require.Equal(t, "queued", run.State)
	path := ingestPath + "/runs/" + run.UUID
	owner := uuid.NewString()
	claim := map[string]any{"owner_uuid": owner, "policy_sha256": input.PolicySHA256, "lease_seconds": 60}
	w = request(handler, http.MethodPost, path+"/claim", token, claim)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	require.Equal(t, "running", run.State)
	require.Equal(t, http.StatusNoContent, request(handler, http.MethodPost, path+"/claim", otherToken, claim).Code)
	reservation := map[string]any{"owner_uuid": owner, "fence": run.Fence, "url": "https://redgifs.com/watch/example"}
	require.Equal(t, http.StatusUnauthorized, request(handler, http.MethodPost, path+"/source", "", reservation).Code)
	require.Equal(t, http.StatusConflict, request(handler, http.MethodPost, path+"/source", otherToken, reservation).Code)
	w = request(handler, http.MethodPost, path+"/source", token, reservation)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var permit models.SourceRunServiceReservation
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &permit))
	require.Equal(t, models.SourceRunServiceReservation{RunUUID: run.UUID, Fence: run.Fence, Scope: "service:redgifs", Ready: true}, permit)
	lease := map[string]any{"owner_uuid": owner, "fence": run.Fence, "progress": models.SourceRunProgress{ItemsSeen: 2, Cursor: "post_2"}}
	require.Equal(t, http.StatusConflict, request(handler, http.MethodPost, path+"/lease", otherToken, lease).Code, "different producer cannot reuse another producer's fence")
	w = request(handler, http.MethodPost, path+"/lease", token, lease)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, service.Repo.WithTxn(t.Context(), func(ctx context.Context) error { return service.Repo.Ingest.RevokeCredential(ctx, credential.UUID) }))
	require.Equal(t, http.StatusUnauthorized, request(handler, http.MethodPost, path+"/lease", token, lease).Code)
	require.Equal(t, http.StatusUnauthorized, request(handler, http.MethodPost, path+"/source", token, reservation).Code)
	_, token, err = service.IssueCredential(t.Context(), producer.UUID, scopes, nil)
	require.NoError(t, err)
	finish := map[string]any{"owner_uuid": owner, "fence": run.Fence, "outcome": models.SourceRunOutcome{State: "succeeded"}}
	w = request(handler, http.MethodPost, path+"/lease", token, finish)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	require.Equal(t, "succeeded", run.State)
	require.Equal(t, http.StatusConflict, request(handler, http.MethodPost, path+"/source", token, reservation).Code)
	w = request(handler, http.MethodPost, path+"/attempts", token, map[string]int{"after": 0})
	require.Equal(t, http.StatusOK, w.Code)
	require.Contains(t, w.Body.String(), `"outcome":"succeeded"`)
	w = request(handler, http.MethodPost, ingestPath+"/runs/list", token, map[string]any{"collection_uuid": collection.UUID})
	require.Equal(t, http.StatusOK, w.Code)
	require.Contains(t, w.Body.String(), run.UUID)
	// The run outcome fences execution, not durable evidence that was already
	// captured and is being delivered from a producer outbox after completion.
	event := ingest.CaptureEvent{Protocol: 1, ProducerUUID: producer.UUID, EventUUID: uuid.NewString(), RunUUID: run.UUID, CollectionUUID: collection.UUID, CollectionRevision: collection.Revision, Kind: "source.capture", ObservedAt: time.Now().UTC(), ExtractorVersion: "fixture", RetentionPolicy: archive.SourceRetentionVersion, Post: ingest.PostReference{Namespace: "native:reddit", Value: "post1"}, Source: json.RawMessage(`{"category":"reddit","id":"post1","title":"Source post","author":"example"}`)}
	raw, err := json.Marshal(event)
	require.NoError(t, err)
	_, err = service.Capture(t.Context(), token, raw, ingest.Digest(raw))
	require.NoError(t, err)
	w = request(handler, http.MethodGet, path, token, nil)
	require.Equal(t, http.StatusOK, w.Code)
	require.Contains(t, w.Body.String(), `"state":"succeeded"`)
	// Application-only review routes never become part of the producer router.
	require.Equal(t, http.StatusNotFound, request(handler, http.MethodPost, path+"/review", token, map[string]any{"action": "retry", "expected_revision": run.Revision}).Code)
	input.RequestUUID = uuid.NewString()
	w = request(handler, http.MethodPost, ingestPath+"/runs", token, input)
	require.Equal(t, http.StatusOK, w.Code)
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	admin := chi.NewRouter()
	admin.Mount("/api/v3/ingest-admin", routes.adminRouter())
	upgrade := models.SourceRunPolicyUpgradeInput{RequestUUID: uuid.NewString(), RunUUID: run.UUID,
		ExpectedRevision: run.Revision, ExpectedPolicySHA256: run.PolicySHA256, PolicySHA256: strings.Repeat("b", 64), Reason: "Compatible adapter repair"}
	require.Equal(t, http.StatusNotFound, request(handler, http.MethodPost, ingestPath+"/run-policy-upgrades", token, upgrade).Code)
	w = request(admin, http.MethodPost, "/api/v3/ingest-admin/run-policy-upgrades", "", upgrade)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	ack := w.Body.String()
	w = request(admin, http.MethodPost, "/api/v3/ingest-admin/run-policy-upgrades", "", upgrade)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, ack, w.Body.String())
	w = request(admin, http.MethodGet, "/api/v3/ingest-admin/run-policy-upgrades/"+upgrade.RequestUUID, "", nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, ack, w.Body.String())
	w = request(handler, http.MethodGet, ingestPath+"/runs/"+run.UUID, token, nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	require.Equal(t, upgrade.PolicySHA256, run.ExecutionPolicySHA256)
	require.Equal(t, input.PolicySHA256, run.PolicySHA256)
	compatible := input
	compatible.RequestUUID, compatible.PolicySHA256 = uuid.NewString(), upgrade.PolicySHA256
	w = request(handler, http.MethodPost, ingestPath+"/runs", token, compatible)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var duplicate models.SourceRun
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &duplicate))
	require.NotEqual(t, run.UUID, duplicate.UUID)
	consolidation := models.SourceRunConsolidationInput{RequestUUID: uuid.NewString(), SourceUUID: duplicate.UUID, TargetUUID: run.UUID,
		SourceRevision: duplicate.Revision, TargetRevision: run.Revision, Reason: "Combine reviewed compatible attempts"}
	require.Equal(t, http.StatusNotFound, request(handler, http.MethodPost, ingestPath+"/run-consolidations", token, consolidation).Code)
	w = request(admin, http.MethodPost, "/api/v3/ingest-admin/run-consolidations", "", consolidation)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	consolidationReceipt := w.Body.String()
	w = request(admin, http.MethodPost, "/api/v3/ingest-admin/run-consolidations", "", consolidation)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, consolidationReceipt, w.Body.String())
	w = request(handler, http.MethodGet, ingestPath+"/runs/"+duplicate.UUID, token, nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"consolidated_into":"`+run.UUID+`"`)
	w = request(handler, http.MethodGet, ingestPath+"/runs/"+run.UUID, token, nil)
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	metadataUpgrade := models.WorkerPolicyUpgradeInput{RequestUUID: uuid.NewString(), Kind: models.ArchiveJobEnrichPost,
		OriginalPolicySHA256: strings.Repeat("a", 64), ExpectedPolicySHA256: strings.Repeat("a", 64),
		PolicySHA256: strings.Repeat("b", 64), Reason: "Compatible metadata adapter repair"}
	require.Equal(t, http.StatusNotFound, request(handler, http.MethodPost, ingestPath+"/metadata-policy-upgrades", token, metadataUpgrade).Code)
	metadataPath := "/api/v3/ingest-admin/metadata-policy-upgrades"
	w = request(admin, http.MethodPost, metadataPath, "", metadataUpgrade)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	ack = w.Body.String()
	w = request(admin, http.MethodPost, metadataPath, "", metadataUpgrade)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, ack, w.Body.String())
	w = request(admin, http.MethodGet, metadataPath+"/"+metadataUpgrade.RequestUUID, "", nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.JSONEq(t, ack, w.Body.String())
	metadataUpgrade.PolicySHA256 = strings.Repeat("c", 64)
	require.Equal(t, http.StatusConflict, request(admin, http.MethodPost, metadataPath, "", metadataUpgrade).Code)
	metadataUpgrade.Kind = "media.verify"
	require.Equal(t, http.StatusBadRequest, request(admin, http.MethodPost, metadataPath, "", metadataUpgrade).Code)
	reviewPath := "/api/v3/ingest-admin/runs/" + run.UUID + "/review"
	require.Equal(t, http.StatusBadRequest, request(admin, http.MethodPost, reviewPath, "", map[string]any{"action": "cancel", "expected_revision": run.Revision, "credentials_repaired": true}).Code)
	require.Equal(t, http.StatusConflict, request(admin, http.MethodPost, reviewPath, "", map[string]any{"action": "retry", "expected_revision": run.Revision, "credentials_repaired": true}).Code,
		"only a run waiting on a missing or private account can be rechecked early")
	w = request(admin, http.MethodPost, reviewPath, "", map[string]any{"action": "cancel", "expected_revision": run.Revision})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"state":"cancelled"`)
}

func TestSourcePacingAdminRoutes(t *testing.T) {
	config.InitializeEmpty()
	db := sqlite.NewDatabase()
	require.NoError(t, db.Open(filepath.Join(t.TempDir(), "pacing.sqlite")))
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	service := ingest.New(db.Repository())
	routes := &ingestRoutes{service: service, fileIngestion: true}
	var producer *models.IngestProducer
	var collection *models.SourceCollection
	var root *models.MediaRoot
	binding, err := archive.ProbeMediaRoot(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, service.Repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		producer, err = service.Repo.Ingest.CreateProducer(ctx, "Twitter worker")
		require.NoError(t, err)
		root, err = service.Repo.MediaRoot.Put(ctx, models.MediaRootInput{Origin: "review", MediaRootDefinition: models.MediaRootDefinition{Label: "Downloads", State: "active", Binding: binding}})
		require.NoError(t, err)
		collection, err = service.Repo.SourceCollection.Put(ctx, models.SourceCollectionInput{SourceCollectionDefinition: models.SourceCollectionDefinition{
			Label: "Twitter account", Kind: "account", Namespace: "native:twitter", State: "active", TargetURL: "https://x.com/i/user/42", RootUUID: &root.UUID, PathPrefix: "Twitter",
		}, Origin: "review"})
		return err
	}))
	_, token, err := service.IssueCredential(t.Context(), producer.UUID, []models.IngestScope{{CollectionUUID: collection.UUID, RootUUID: &root.UUID}}, nil)
	require.NoError(t, err)
	producerRouter := withIngestRoutes(http.NotFoundHandler(), service, true)
	admin := chi.NewRouter()
	admin.Mount("/api/v3/ingest-admin", routes.adminRouter())

	send := func(router http.Handler, method, target, bearer string, body any) *httptest.ResponseRecorder {
		var payload []byte
		if body != nil {
			var marshalErr error
			payload, marshalErr = json.Marshal(body)
			require.NoError(t, marshalErr)
		}
		r := httptest.NewRequest(method, target, bytes.NewReader(payload))
		if body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}

	// Producer router must never expose admin pacing routes.
	require.Equal(t, http.StatusNotFound, send(producerRouter, http.MethodGet, ingestPath+"/source-pacing", token, nil).Code)
	require.Equal(t, http.StatusNotFound, send(producerRouter, http.MethodPost, ingestPath+"/source-pacing/service:twitter/resume", token, nil).Code)

	// Submit, claim, and defer a Twitter run with challenge to trigger 24h cooldown.
	now := time.Now().UTC().Truncate(time.Millisecond)
	runInput := models.SourceRunRequest{
		RequestUUID: uuid.NewString(), CollectionUUID: collection.UUID, CollectionRevision: collection.Revision,
		Operation: "download", PolicySHA256: strings.Repeat("a", 64), Window: models.SourceWindow{Until: now}, CooldownSeconds: 5,
	}
	w := send(producerRouter, http.MethodPost, ingestPath+"/runs", token, runInput)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var run models.SourceRun
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	owner := uuid.NewString()
	w = send(producerRouter, http.MethodPost, ingestPath+"/runs/"+run.UUID+"/claim", token, map[string]any{"owner_uuid": owner, "policy_sha256": run.PolicySHA256, "lease_seconds": 60})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))
	w = send(producerRouter, http.MethodPost, ingestPath+"/runs/"+run.UUID+"/lease", token, map[string]any{
		"owner_uuid": owner, "fence": run.Fence, "outcome": models.SourceRunOutcome{State: "deferred", ErrorCode: "challenge"},
	})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())

	// GET /api/v3/ingest-admin/source-pacing reports service:twitter paused.
	w = send(admin, http.MethodGet, "/api/v3/ingest-admin/source-pacing", "", nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var pacing []models.SourcePacingState
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &pacing))
	require.Len(t, pacing, 1)
	require.Equal(t, "service:twitter", pacing[0].Scope)
	require.Equal(t, "challenge", pacing[0].Reason)
	require.True(t, pacing[0].Paused)

	// Validation errors.
	require.Equal(t, http.StatusBadRequest, send(admin, http.MethodPost, "/api/v3/ingest-admin/source-pacing/invalid/resume", "", nil).Code)
	require.Equal(t, http.StatusNotFound, send(admin, http.MethodPost, "/api/v3/ingest-admin/source-pacing/service:instagram/resume", "", nil).Code)
	require.Equal(t, http.StatusBadRequest, send(admin, http.MethodPost, "/api/v3/ingest-admin/source-pacing/service:twitter/resume", "", map[string]any{"unknown": true}).Code)

	// Empty POST body works cleanly (e.g. from iOS Shortcuts) and requeues deferred runs by default.
	w = send(admin, http.MethodPost, "/api/v3/ingest-admin/source-pacing/service:twitter/resume", "", nil)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var resumed models.SourcePacingResumeResult
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resumed))
	require.Equal(t, "service:twitter", resumed.Scope)
	require.True(t, resumed.PacingCleared)
	require.Equal(t, "challenge", resumed.PreviousReason)
	require.Equal(t, 1, resumed.RequeuedRuns)
	require.Zero(t, resumed.SkippedRuns)

	// Subsequent JSON call is idempotent.
	w = send(admin, http.MethodPost, "/api/v3/ingest-admin/source-pacing/service:twitter/resume", "", map[string]any{"requeue_deferred": true})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resumed))
	require.False(t, resumed.PacingCleared)
	require.Zero(t, resumed.RequeuedRuns)
}

func TestSourceRunReviewRetireSourceRoute(t *testing.T) {
	config.InitializeEmpty()
	db := sqlite.NewDatabase()
	require.NoError(t, db.Open(filepath.Join(t.TempDir(), "retire.sqlite")))
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	service := ingest.New(db.Repository())
	routes := &ingestRoutes{service: service, fileIngestion: true}
	var producer *models.IngestProducer
	var collection *models.SourceCollection
	var root *models.MediaRoot
	var sub *models.SourceSubscription
	binding, err := archive.ProbeMediaRoot(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, service.Repo.WithTxn(t.Context(), func(ctx context.Context) error {
		var err error
		producer, err = service.Repo.Ingest.CreateProducer(ctx, "Twitter worker")
		require.NoError(t, err)
		root, err = service.Repo.MediaRoot.Put(ctx, models.MediaRootInput{Origin: "review", MediaRootDefinition: models.MediaRootDefinition{Label: "Downloads", State: "active", Binding: binding}})
		require.NoError(t, err)
		collection, err = service.Repo.SourceCollection.Put(ctx, models.SourceCollectionInput{SourceCollectionDefinition: models.SourceCollectionDefinition{
			Label: "Twitter account", Kind: "account", Namespace: "native:twitter", State: "active", TargetURL: "https://x.com/i/user/999", RootUUID: &root.UUID, PathPrefix: "Twitter",
		}, Origin: "review"})
		require.NoError(t, err)
		sub, err = service.Repo.SourceSubscription.Put(ctx, collection.UUID, models.SourceSubscriptionInput{ExpectedRevision: 0, Enabled: true})
		return err
	}))
	_, token, err := service.IssueCredential(t.Context(), producer.UUID, []models.IngestScope{{CollectionUUID: collection.UUID, RootUUID: &root.UUID}}, nil)
	require.NoError(t, err)
	producerRouter := withIngestRoutes(http.NotFoundHandler(), service, true)
	admin := chi.NewRouter()
	admin.Mount("/api/v3/ingest-admin", routes.adminRouter())

	send := func(router http.Handler, method, target, bearer string, body any) *httptest.ResponseRecorder {
		payload, marshalErr := json.Marshal(body)
		require.NoError(t, marshalErr)
		r := httptest.NewRequest(method, target, bytes.NewReader(payload))
		r.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}

	now := time.Now().UTC().Truncate(time.Millisecond)
	w := send(producerRouter, http.MethodPost, ingestPath+"/runs", token, models.SourceRunRequest{
		RequestUUID: uuid.NewString(), CollectionUUID: collection.UUID, CollectionRevision: collection.Revision,
		Operation: "download", PolicySHA256: strings.Repeat("a", 64), Window: models.SourceWindow{Until: now}, CooldownSeconds: 5,
	})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var run models.SourceRun
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &run))

	w = send(producerRouter, http.MethodPost, ingestPath+"/runs", token, models.SourceRunRequest{
		RequestUUID: uuid.NewString(), CollectionUUID: collection.UUID, CollectionRevision: collection.Revision, SubscriptionRevision: sub.Revision,
		Operation: "enrich", PolicySHA256: strings.Repeat("a", 64), Window: models.SourceWindow{Until: now}, CooldownSeconds: 5,
	})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var sibling models.SourceRun
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &sibling))

	reviewPath := "/api/v3/ingest-admin/runs/" + run.UUID + "/review"
	require.Equal(t, http.StatusBadRequest, send(admin, http.MethodPost, reviewPath, "", map[string]any{
		"action": "retry", "expected_revision": run.Revision, "retire_source": true,
	}).Code)
	require.Equal(t, http.StatusBadRequest, send(admin, http.MethodPost, reviewPath, "", map[string]any{
		"action": "cancel", "expected_revision": run.Revision, "reason": "needs retire_source",
	}).Code)
	require.Equal(t, http.StatusConflict, send(admin, http.MethodPost, reviewPath, "", map[string]any{
		"action": "cancel", "expected_revision": run.Revision + 1, "retire_source": true,
	}).Code)

	w = send(admin, http.MethodPost, reviewPath, "", map[string]any{
		"action": "cancel", "expected_revision": run.Revision, "retire_source": true,
	})
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"state":"cancelled"`)

	require.NoError(t, service.Repo.WithReadTxn(t.Context(), func(ctx context.Context) error {
		c, err := service.Repo.SourceCollection.Find(ctx, collection.UUID)
		require.NoError(t, err)
		require.Equal(t, "retired", c.State)
		curSub, err := service.Repo.SourceSubscription.Find(ctx, collection.UUID)
		require.NoError(t, err)
		require.False(t, curSub.Enabled)
		sib, err := service.Repo.SourceRun.Find(ctx, sibling.UUID)
		require.NoError(t, err)
		require.Equal(t, "cancelled", sib.State)
		return nil
	}))
}
