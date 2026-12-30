package ffmpeg

import (
	"context"
	"net/http"
	"sync"
	"time"

	lru "github.com/hashicorp/golang-lru/v2"

	"github.com/stashapp/stash/pkg/fsutil"
	"github.com/stashapp/stash/pkg/logger"
	"github.com/stashapp/stash/pkg/models"
)

const (
	MimeWebmVideo string = "video/webm"
	MimeWebmAudio string = "audio/webm"
	MimeMkvVideo  string = "video/x-matroska"
	MimeMkvAudio  string = "audio/x-matroska"
	MimeMp4Video  string = "video/mp4"
	MimeMp4Audio  string = "audio/mp4"
)

type StreamManager struct {
	cacheDir string
	encoder  *FFMpeg
	ffprobe  *FFProbe

	config      StreamManagerConfig
	lockManager *fsutil.ReadLockManager

	context      context.Context
	cancelFunc   context.CancelFunc
	shutdownOnce sync.Once
	shutdownDone chan struct{}

	runningStreams    map[string]*runningStream
	v3RunningStreams  map[string]*v3RunningStream
	v3ClosedSessions  map[v3StreamSessionKey]time.Time
	v3ProbeCache      *lru.Cache[v3FileIdentity, *VideoFile]
	v3SourceInfoCache *lru.Cache[v3SourceInfoCacheKey, v3SourceInfo]
	v3FullHWCache     *lru.Cache[v3FullHWCacheKey, bool]
	v3StartHints      *lru.Cache[v3StreamSessionKey, int]
	v3MonitorWake     chan struct{}
	streamsMutex      sync.Mutex
	downloadProgress  downloadProgressStore
	keyframes         *keyframeService
}

func (sm *StreamManager) wakeV3Monitor() {
	if sm.v3MonitorWake == nil {
		return
	}
	select {
	case sm.v3MonitorWake <- struct{}{}:
	default:
	}
}

type StreamManagerConfig interface {
	GetMaxStreamingTranscodeSize() models.StreamingResolutionEnum
	GetLiveTranscodeInputArgs() []string
	GetLiveTranscodeOutputArgs() []string
	GetTranscodeHardwareAcceleration() bool
}

func NewStreamManager(cacheDir string, encoder *FFMpeg, ffprobe *FFProbe, config StreamManagerConfig, lockManager *fsutil.ReadLockManager) *StreamManager {
	if cacheDir == "" {
		logger.Warn("cache directory is not set. Live HLS/DASH transcoding will be disabled")
	}

	ctx, cancel := context.WithCancel(context.Background())

	probeCache, _ := lru.New[v3FileIdentity, *VideoFile](512)
	sourceInfoCache, _ := lru.New[v3SourceInfoCacheKey, v3SourceInfo](512)
	fullHWCache, _ := lru.New[v3FullHWCacheKey, bool](512)
	startHints, _ := lru.New[v3StreamSessionKey, int](512)

	ret := &StreamManager{
		cacheDir:          cacheDir,
		encoder:           encoder,
		ffprobe:           ffprobe,
		config:            config,
		lockManager:       lockManager,
		context:           ctx,
		cancelFunc:        cancel,
		runningStreams:    make(map[string]*runningStream),
		v3RunningStreams:  make(map[string]*v3RunningStream),
		v3ProbeCache:      probeCache,
		v3SourceInfoCache: sourceInfoCache,
		v3FullHWCache:     fullHWCache,
		v3StartHints:      startHints,
		v3MonitorWake:     make(chan struct{}, 1),
		keyframes:         newKeyframeService(ctx, encoder, ffprobe),
	}

	go func() {
		ticker := time.NewTicker(monitorInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				ret.monitorStreams()
			case <-ctx.Done():
				return
			}
		}
	}()

	go func() {
		timer := time.NewTimer(monitorInterval)
		defer timer.Stop()
		run := func() {
			if ret.monitorV3Streams() {
				timer.Reset(v3ActiveMonitorInterval)
			} else {
				timer.Reset(monitorInterval)
			}
		}
		for {
			select {
			case <-timer.C:
				run()
			case <-ret.v3MonitorWake:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				run()
			case <-ctx.Done():
				return
			}
		}
	}()

	return ret
}

// SetKeyframeStore persists keyframe indexes and stills. The stream manager
// closes it on shutdown. Without a store they are cached in memory only.
func (sm *StreamManager) SetKeyframeStore(store KeyframeStore) {
	if sm.keyframes != nil {
		sm.keyframes.setStore(store)
	}
}

// Stop cancels media processes without removing state still used by HTTP handlers.
func (sm *StreamManager) Stop() {
	if sm.cancelFunc != nil {
		sm.cancelFunc()
	}
}

// Shutdown stops media processes and waits for cached stream cleanup.
func (sm *StreamManager) Shutdown() {
	_ = sm.ShutdownContext(context.Background())
}

// ShutdownContext runs cleanup once and bounds the wait, including when a
// stream lock or cache filesystem is stalled. HTTP handlers must drain first.
func (sm *StreamManager) ShutdownContext(ctx context.Context) error {
	sm.Stop()
	sm.shutdownOnce.Do(func() {
		sm.shutdownDone = make(chan struct{})
		go func() {
			defer close(sm.shutdownDone)
			sm.stopAndRemoveAll()
			sm.stopAndRemoveAllV3()
			if sm.keyframes != nil {
				sm.keyframes.closeStore()
			}
		}()
	})
	select {
	case <-sm.shutdownDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type StreamRequestContext struct {
	context.Context
	ResponseWriter http.ResponseWriter
}

func NewStreamRequestContext(w http.ResponseWriter, r *http.Request) *StreamRequestContext {
	return &StreamRequestContext{
		Context:        r.Context(),
		ResponseWriter: w,
	}
}

func (c *StreamRequestContext) Cancel() {
	hj, ok := (c.ResponseWriter).(http.Hijacker)
	if !ok {
		return
	}

	// hijack and close the connection
	conn, bw, _ := hj.Hijack()
	if conn != nil {
		if bw != nil {
			// notify end of stream
			_, err := bw.WriteString("0\r\n")
			if err != nil {
				logger.Warnf("unable to write end of stream: %v", err)
			}
			_, err = bw.WriteString("\r\n")
			if err != nil {
				logger.Warnf("unable to write end of stream: %v", err)
			}

			// flush the buffer, but don't wait indefinitely
			timeout := make(chan struct{}, 1)
			go func() {
				_ = bw.Flush()
				close(timeout)
			}()

			const waitTime = time.Second

			select {
			case <-timeout:
			case <-time.After(waitTime):
				logger.Warnf("unable to flush buffer - closing connection")
			}
		}

		conn.Close()
	}
}
