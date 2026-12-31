package models

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// SourceWindow normally describes a half-open publication-time interval. With
// Basis="traversal", Since must be nil and Until is the frozen request time:
// completing the reviewed traversal satisfies that scan, not a published range.
// A later scan request needs another traversal; neither basis covers the other.
type SourceWindow struct {
	Since *time.Time `json:"since"`
	Until time.Time  `json:"until"`
	Basis string     `json:"basis,omitempty"`
}

// PolicySHA256 identifies the effective, secret-free worker configuration and
// adapter version. It never contains executable commands or website logins.
type SourceRunRequest struct {
	AttachmentRetryEventUUID string       `json:"attachment_retry_event_uuid,omitempty"`
	ReuseCompatiblePolicy    bool         `json:"reuse_compatible_policy,omitempty"`
	SubscriptionRevision     int          `json:"subscription_revision,omitempty"`
	RetrievalURL             string       `json:"retrieval_url,omitempty"`
	RequestUUID              string       `json:"request_uuid"`
	CollectionUUID           string       `json:"collection_uuid"`
	CollectionRevision       int          `json:"collection_revision"`
	Operation                string       `json:"operation"` // download or enrich
	PolicySHA256             string       `json:"policy_sha256"`
	Window                   SourceWindow `json:"window"`
	CooldownSeconds          int          `json:"cooldown_seconds"`
}

type SourceRun struct {
	SubscriptionRevision    int                `json:"subscription_revision,omitempty"`
	AttachmentRetry         bool               `json:"attachment_retry,omitempty"`
	AttachmentRetryFinalize bool               `json:"attachment_retry_finalize,omitempty"`
	AttachmentRetrySource   json.RawMessage    `json:"attachment_retry_source,omitempty"`
	ConsolidatedInto        string             `json:"consolidated_into,omitempty"`
	RetrievalURL            string             `json:"retrieval_url,omitempty"`
	Sequence                int64              `json:"sequence"`
	UUID                    string             `json:"uuid"`
	CollectionUUID          string             `json:"collection_uuid"`
	CollectionRevision      int                `json:"collection_revision"`
	TargetURL               string             `json:"target_url"`
	PathPrefix              string             `json:"path_prefix"`
	RootUUID                *string            `json:"root_uuid"`
	RootRevision            int                `json:"root_revision"`
	Operation               string             `json:"operation"`
	PolicySHA256            string             `json:"policy_sha256"`
	ExecutionPolicySHA256   string             `json:"execution_policy_sha256"`
	CooldownSeconds         int                `json:"cooldown_seconds"`
	State                   string             `json:"state"`
	Revision                int64              `json:"revision"`
	Fence                   int64              `json:"fence"`
	Failures                int                `json:"failures"`
	Pending                 []SourceWindow     `json:"pending"`
	Completed               []SourceWindow     `json:"completed"`
	Window                  *SourceWindow      `json:"window"`
	ProducerUUID            string             `json:"producer_uuid,omitempty"`
	OwnerUUID               string             `json:"owner_uuid,omitempty"`
	LeaseUntil              *time.Time         `json:"lease_until,omitempty"`
	TurnUntil               *time.Time         `json:"turn_until,omitempty"`
	AvailableAt             time.Time          `json:"available_at"`
	Progress                SourceRunProgress  `json:"progress"`
	Recovery                *SourceRunRecovery `json:"recovery,omitempty"`
	ErrorCode               string             `json:"error_code"`
	CreatedAt               time.Time          `json:"created_at"`
	UpdatedAt               time.Time          `json:"updated_at"`
}

// Recovery comes from a reviewed journal activation, never from a worker's
// progress report. Replaying an expanded window must not stop at archived files.
type SourceRunRecovery struct {
	ActivationUUID string `json:"activation_uuid"`
	ReplayArchive  bool   `json:"replay_archive"`
}

// SourceRunCandidate is a discovery hint, not a lease. The worker must still
// claim the run before reading a source or changing download state.
type SourceRunCandidate struct {
	Sequence int64  `json:"sequence" db:"id"`
	UUID     string `json:"uuid" db:"uuid"`
}

type SourceRunProgress struct {
	ItemsSeen      int64             `json:"items_seen"`
	FilesCompleted int64             `json:"files_completed"`
	Cursor         string            `json:"cursor"` // last completed source item
	Pagination     *SourcePagination `json:"pagination,omitempty"`
}

// Pagination identifies the beginning of the current remote page. Item is the
// last completed attachment within that page; an empty Item means the page has
// not been processed yet. Persisting the pair prevents advancing past a partial
// page when the worker restarts.
type SourcePagination struct {
	Extractor string `json:"extractor"`
	URL       string `json:"url"`
	Cursor    string `json:"cursor"`
	Item      string `json:"item"`
}

type SourceRunLease struct {
	RunUUID      string `json:"run_uuid"`
	ProducerUUID string `json:"producer_uuid"`
	OwnerUUID    string `json:"owner_uuid"`
	Fence        int64  `json:"fence"`
}

func (r SourceRun) Lease() SourceRunLease {
	return SourceRunLease{RunUUID: r.UUID, ProducerUUID: r.ProducerUUID, OwnerUUID: r.OwnerUUID, Fence: r.Fence}
}

type SourceRunAttempt struct {
	SourceRunLease
	PolicySHA256 string            `json:"policy_sha256"`
	Window       SourceWindow      `json:"window"`
	Progress     SourceRunProgress `json:"progress"`
	StartedAt    time.Time         `json:"started_at"`
	EndedAt      *time.Time        `json:"ended_at"`
	Outcome      string            `json:"outcome"`
	ErrorCode    string            `json:"error_code"`
	ErrorScope   string            `json:"error_scope,omitempty"`
}

// An owner can explicitly approve a compatible worker repair for remaining
// work. The original admission, windows and completed attempts remain intact.
type SourceRunPolicyUpgradeInput struct {
	RequestUUID          string `json:"request_uuid"`
	RunUUID              string `json:"run_uuid"`
	ExpectedRevision     int64  `json:"expected_revision"`
	ExpectedPolicySHA256 string `json:"expected_policy_sha256"`
	PolicySHA256         string `json:"policy_sha256"`
	Reason               string `json:"reason"`
}

type SourceRunPolicyUpgrade struct {
	SourceRunPolicyUpgradeInput
	EffectiveAfterFence int64     `json:"effective_after_fence"`
	CreatedAt           time.Time `json:"created_at"`
}

type SourceRunOutcome struct {
	State             string `json:"state"` // succeeded, retry, deferred
	ErrorCode         string `json:"error_code"`
	RetryAfterSeconds int    `json:"retry_after_seconds"`
	ErrorScope        string `json:"error_scope,omitempty"`
}

// Consolidation preserves both original runs and request receipts. Only their
// remaining execution is combined, after an application-authenticated review.
type SourceRunConsolidationInput struct {
	RequestUUID    string `json:"request_uuid"`
	SourceUUID     string `json:"source_uuid"`
	TargetUUID     string `json:"target_uuid"`
	SourceRevision int64  `json:"source_revision"`
	TargetRevision int64  `json:"target_revision"`
	Reason         string `json:"reason"`
}

type SourceRunConsolidation struct {
	SourceRunConsolidationInput
	PolicySHA256 string    `json:"policy_sha256"`
	CreatedAt    time.Time `json:"created_at"`
}

type SourcePacingState struct {
	Scope         string     `json:"scope"`
	AvailableAt   *time.Time `json:"available_at,omitempty"`
	LastStartedAt *time.Time `json:"last_started_at,omitempty"`
	Reason        string     `json:"reason,omitempty"`
	Paused        bool       `json:"paused"`
}

type SourcePacingResumeResult struct {
	Scope               string     `json:"scope"`
	PacingCleared       bool       `json:"pacing_cleared"`
	PreviousReason      string     `json:"previous_reason,omitempty"`
	PreviousAvailableAt *time.Time `json:"previous_available_at,omitempty"`
	RequeuedRuns        int        `json:"requeued_runs"`
	SkippedRuns         int        `json:"skipped_runs"`
}

var (
	ErrSourceRunDependency = errors.New("source run is awaiting its attachment failure receipt")
	ErrSourceRunInvalid    = errors.New("invalid source run request")
	ErrSourceRunConflict   = errors.New("source run or request changed")
	ErrSourceRunLease      = errors.New("source run lease expired or is no longer owned")
	ErrSourceRunCapacity   = errors.New("source run queue or window capacity reached")
)

// The caller owns a managed transaction and the server clock. Claim validates
// the current collection/root, serializes targets globally and overlapping
// paths within a producer/service. Shared output-file locks protect final writes.
type SourceRunReaderWriter interface {
	Submit(context.Context, string, SourceRunRequest, time.Time, int) (*SourceRun, error)
	Find(context.Context, string) (*SourceRun, error)
	List(context.Context, string, []*string, int64, int) ([]SourceRun, error)
	Ready(context.Context, []string, bool, string, string, int64, int, time.Time) ([]SourceRunCandidate, error)
	Attempts(context.Context, string, int64, int) ([]SourceRunAttempt, error)
	Claim(context.Context, string, string, string, string, time.Time, time.Duration) (*SourceRun, error)
	CheckLease(context.Context, SourceRunLease, time.Time) (*SourceRun, error)
	ReserveSource(context.Context, SourceRunLease, string, time.Time) (*SourceRunServiceReservation, error)
	RequestSource(context.Context, SourceRunLease, SourceRequestInput, time.Time) (*SourceRequestPermit, error)
	ReportSourceRequest(context.Context, SourceRunLease, SourceRequestResult, time.Time) error
	RecordPostMetric(context.Context, string, string, bool, time.Time) error
	RequestMetrics(context.Context, time.Time, int) (*SourceRequestSummary, error)
	Renew(context.Context, SourceRunLease, time.Time, time.Duration) (*SourceRun, error)
	Progress(context.Context, SourceRunLease, SourceRunProgress, time.Time) (*SourceRun, error)
	Finish(context.Context, SourceRunLease, SourceRunOutcome, time.Time) (*SourceRun, error)
	Review(context.Context, string, int64, string, time.Time) (*SourceRun, error) // retry or cancel
	// Retry a queued missing/private-account run now, after credentials are repaired.
	RecheckAccount(context.Context, string, int64, time.Time) (*SourceRun, error)
	// Cancel a run, stop automatic monitoring, retire its canonical collection,
	// and cancel any other pending/active runs for that collection atomically.
	RetireSource(context.Context, string, int64, string, time.Time) (*SourceRun, error)
	UpgradePolicy(context.Context, SourceRunPolicyUpgradeInput, time.Time) (*SourceRunPolicyUpgrade, error)
	PolicyUpgrade(context.Context, string) (*SourceRunPolicyUpgrade, error)
	Consolidate(context.Context, SourceRunConsolidationInput, time.Time) (*SourceRunConsolidation, error)
	SourcePacing(context.Context, time.Time) ([]SourcePacingState, error)
	ResumeSourcePacing(context.Context, string, bool, time.Time) (*SourcePacingResumeResult, error)
	Recover(context.Context, time.Time, int) (int, error)
}
