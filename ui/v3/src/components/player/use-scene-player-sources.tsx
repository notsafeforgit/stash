/**
 * Source / seek / source-change state machine for `scene-player.tsx`.
 *
 * Lives apart from the component file so the component stays focused
 * on layout + render and this file owns the source-URL plumbing,
 * pending-resume bookkeeping, and the per-scenario seek dispatch
 * described in `scene-player.tsx`'s header. The hook returns the
 * computed `finalSrc`, the seek-display target, the freeze-frame
 * canvas element to render as a sibling, and the handlers
 * (`handleSourceChange` / `handleSeek` / `handleRestart` /
 * `handleCanPlay` / `handleLoadedMetadata`) the component wires up.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { useCommittedRef } from "@/hooks/use-committed-ref";
import type { PlayerQuality } from "@/core/player-quality";
import type { VideoPlayerStore } from "@videojs/react";
import { useConfigurationContextOptional } from "src/hooks/config-context";
import { isIOS, type PlayerSource } from "./player-utils";
import {
  hlsStreamTypeName,
  injectStreamSession,
  scenePlayerSourceURL,
} from "./scene-player-source-url";
import type { PlayerTranscodeSession } from "./player-transcode-session";
import { usePlayerTransitionFeedback } from "./use-player-transition-feedback";
import { usePlayerTranscodeSession } from "./use-player-transcode-session";
import { usePlayerRecovery } from "./use-player-recovery";
import { usePlayerLoadTimeout } from "./use-player-load-timeout";
import { planSceneSeek, planSourceResume } from "./scene-player-transitions";
import { getHlsEngine, flushAndRestartAt, suspendHlsBuffering } from "./hls";
import { isTimeBuffered, readTimeRanges } from "./buffered-ranges";
import { createBufferedSeekPreview } from "./buffered-seek-preview";
import { scrubKeyframeURLs, scrubStreamURL } from "./scrub-stream";
import type {
  ScrubPendingStore,
  ScrubTimeChannel,
} from "./scene-scrub-preview";
import {
  computeInitialResume,
  filterSources,
  getCompatibilitySource,
  selectScenePlayerSource,
  isDirectStreamSrc,
  startOffsetStrategyFor,
  type RawStream,
} from "./scene-player-sources";
import { savePlayerQualityPreference } from "@/core/player-quality-preference";

interface SourceScene {
  id: string;
  sceneStreams: RawStream[];
  resume_time?: number | null;
}

interface UseScenePlayerSourcesArgs {
  transcodeSession?: PlayerTranscodeSession;
  qualityPreference?: PlayerQuality;
  nativeFullscreenAllowed?: boolean;
  scene: SourceScene;
  autoplay: boolean;
  playbackKey: string;
  suspended: boolean;
  playbackRateRef: RefObject<number>;
  initialTimestamp: number | undefined;
  /** Combined video + audio fMP4 decode capability (gates the full
   *  codec-copy remux variant). */
  canDecode: boolean;
  /** Video-only fMP4 decode capability (gates the video-copy +
   *  AAC-transcode remux variant — audio is always AAC). */
  canDecodeVideo: boolean;
  /** Native decode of the file's video codec (`canDecodeDirectVideo`).
   *  False drops the direct stream, which would play as audio alone. */
  canDecodeDirect: boolean;
  /** Source video frame rate. Parameterises the HLS strategy's
   *  segment-boundary floor — at non-integer NTSC rates (59.94 fps)
   *  the actual segment duration drifts from the nominal 2 s, and
   *  `effective_trim` has to use the real value to stay aligned
   *  with the trim point the server applied. See
   *  `hlsSegmentDuration` in `hls.ts`. */
  frameRate: number | undefined;
  fileDuration: number | undefined;
  /** Native video dimensions — used by the freeze-frame canvas to
   *  pre-allocate a backing buffer with the correct aspect ratio. */
  fileWidth: number | undefined;
  fileHeight: number | undefined;
  /** Changes when the underlying file bytes are replaced. The hook reloads
   *  the active URL in place while preserving playhead and paused state. */
  sourceRevision: string | undefined;
  /** Outer wrapper used as the `querySelector("video")` root for the
   *  in-place seek feedback. */
  rootRef: RefObject<HTMLDivElement | null>;
  /** Player.Player's store, captured by `<StoreBridge>` in the
   *  parent component. Read synchronously inside the handlers. */
  storeRef: RefObject<VideoPlayerStore | null>;
  /** Player.Player's active Media instance, captured by
   *  `<MediaBridge>`. For HLS sources this is the `HlsJsAdapter` wrapper
   *  whose `.engine` returns the live hls.js `Hls` instance — the
   *  in-place out-of-buffer seek path reaches into it for
   *  `stopLoad` / `BUFFER_FLUSHING` / `startLoad` so the MediaSource
   *  stays attached during the seek (the `<video>` element holds its
   *  last decoded frame natively while hls.js catches up to the new
   *  position). Critical for iOS Safari native fullscreen where our
   *  canvas overlay is invisible and any MSE detach flashes black. */
  mediaRef: RefObject<unknown>;
  /**
   * Whether the page-level autoplay gate (autostart-video setting +
   * lightbox auto-advance override) currently permits playback to begin
   * automatically. Stamps `wasPaused` on the initial pending-resume so
   * that the deep-link `?t=` URL doesn't unconditionally autoplay when
   * the user has the global autostart toggle off. Source-change
   * pending-resumes (set by `handleSourceChange` / seek-past-buffer)
   * ignore this and faithfully preserve the live `paused` state across
   * the in-place src swap.
   */
  allowAutoplay: boolean;
  /**
   * When set, the HLS source URL is augmented with `?start=clipStart&end=clipEnd`
   * — the backend then serves a *trimmed* playlist covering only the
   * clip's segments. hls.js rebases MSE-time to 0 at the clip start,
   * so `<video>.currentTime` reads as clip-relative time and the
   * native iOS fullscreen slider labels its range "0:00 → clipDuration."
   * Used by the marker lightbox so each marker reads as a standalone
   * clip in every player surface.
   *
   * For scene playback (no marker), leave this undefined — the URL
   * gets `?start=` only (transcoder-startup hint for hls.js's
   * startPosition; full playlist server-side).
   */
  clipRange: { start: number; end: number } | undefined;
}

interface UseScenePlayerSourcesResult {
  scrubSource: string | null;
  /** Keyframe still endpoints, under the same access rule as `scrubSource`. */
  scrubKeyframes: { index: string; still: string; batch: string } | null;
  scrubActive: boolean;
  scrubChannel: ScrubTimeChannel;
  scrubPendingStore: ScrubPendingStore;
  handleScrubReady: (time: number | null) => void;
  handleScrubFailure: () => void;
  sources: PlayerSource[];
  activeSource: PlayerSource | null;
  finalSrc: string | undefined;
  /** Initial position in the media timeline, independent of playlist bounds. */
  startPosition: number;
  offsetStart: number;
  initialResume: { offset: number; seekTo: number | null };
  reloading: boolean;
  loadFailed: boolean;
  ready: boolean;
  seekDisplayTarget: number | null;
  /** Persistent canvas that masks the gap between the old MediaSource
   *  detaching and the new one decoding its first frame on src-swap /
   *  out-of-buffer HLS seek paths. Render as a sibling of
   *  `<Player.Player>` (z-[5]). */
  freezeFrameCanvas: ReactNode;
  handleSourceChange: (source: PlayerSource) => void;
  handleMediaError: (event: SyntheticEvent<HTMLVideoElement>) => void;
  handleSeek: (targetTrueTime: number) => void;
  handleSeekPreview: (targetTrueTime: number | null) => void;
  handleSeekBy: (seconds: number) => void;
  /** Preserve explicit user intent through an internal source-reload pause. */
  setPendingPaused: (paused: boolean) => void;
  /** Restart playback from `targetTrueTime` (scene-time). Used when the
   *  user presses play after the natural `ended` event (scene mode) or
   *  the clip auto-stop (marker mode). Issues a fresh playlist URL with
   *  smaller `?start=` when the target sits before the current trim
   *  point — necessary after a quality swap, since the new playlist's
   *  MSE 0 is the swap-time scene-time and HTML5's ended-then-play
   *  default would replay from there instead of from the requested
   *  target. The src swap is in-place (no player-root remount). */
  handleRestart: (targetTrueTime: number) => void;
  /** Automatic repeat: use the loaded media without user-seek feedback. */
  handleLoop: (targetTrueTime: number) => void;
  retrySource: (targetTrueTime: number) => void;
  handleCanPlay: () => Promise<void>;
  /** Wire as `onLoadedMetadata` on the `<video>` element. Pins the
   *  playhead to the pending-resume target before the browser's
   *  internal autoplay path can begin emitting frames — see body
   *  comment for the Safari rationale. */
  handleLoadedMetadata: (e: SyntheticEvent<HTMLVideoElement>) => void;
}

export function useScenePlayerSources({
  transcodeSession,
  qualityPreference,
  nativeFullscreenAllowed = true,
  scene,
  autoplay,
  playbackKey,
  suspended,
  playbackRateRef,
  initialTimestamp,
  canDecode,
  canDecodeVideo,
  canDecodeDirect,
  frameRate,
  fileDuration,
  fileWidth,
  fileHeight,
  sourceRevision,
  rootRef,
  storeRef,
  mediaRef,
  allowAutoplay,
  clipRange,
}: UseScenePlayerSourcesArgs): UseScenePlayerSourcesResult {
  const [scrubActive, setScrubActive] = useState(false);
  const [
    {
      scrubChannel,
      scrubPendingStore,
      setHasScrubSource,
      publishScrubTime,
      handleScrubReady,
      seekPreview,
    },
  ] = useState(() => {
    const state = {
      time: null as number | null,
      readyTime: null as number | null,
      pending: false,
      hasScrubSource: false,
      listeners: new Set<(time: number | null) => void>(),
      pendingListeners: new Set<() => void>(),
    };
    const notifyPending = () => {
      for (const listener of state.pendingListeners) listener();
    };
    const updatePending = (next: boolean) => {
      const prevEffective = state.hasScrubSource && state.pending;
      state.pending = next;
      const nextEffective = state.hasScrubSource && state.pending;
      if (prevEffective !== nextEffective) notifyPending();
    };
    const setHasSource = (hasSource: boolean) => {
      if (state.hasScrubSource === hasSource) return;
      const prevEffective = state.hasScrubSource && state.pending;
      state.hasScrubSource = hasSource;
      const nextEffective = state.hasScrubSource && state.pending;
      if (prevEffective !== nextEffective) notifyPending();
    };
    const channel: ScrubTimeChannel = {
      read: () => state.time,
      subscribe: (listener) => {
        state.listeners.add(listener);
        return () => {
          state.listeners.delete(listener);
        };
      },
    };
    const pendingStore: ScrubPendingStore = {
      get: () => state.hasScrubSource && state.pending,
      subscribe: (listener) => {
        state.pendingListeners.add(listener);
        return () => {
          state.pendingListeners.delete(listener);
        };
      },
    };
    const publish = (next: number | null) => {
      if (state.time === next) return;
      const wasActive = state.time !== null;
      state.time = next;
      if (next === null) state.readyTime = null;
      const isActive = next !== null;
      if (wasActive !== isActive) setScrubActive(isActive);
      updatePending(isActive && state.readyTime !== next);
      for (const listener of state.listeners) listener(next);
    };
    const handleReady = (ready: number | null) => {
      state.readyTime = ready;
      updatePending(state.time !== null && state.readyTime !== state.time);
    };
    const preview = createBufferedSeekPreview(() => {
      // The committed seek captures the scrub frame still on screen while it
      // takes the session. Hiding the remote surface must wait until after
      // that synchronous capture, as the former React-state path did. A
      // scrub published in the meantime is newer and must stay visible.
      const ended = state.time;
      queueMicrotask(() => {
        if (state.time === ended) publish(null);
      });
    });
    return {
      scrubChannel: channel,
      scrubPendingStore: pendingStore,
      setHasScrubSource: setHasSource,
      publishScrubTime: publish,
      handleScrubReady: handleReady,
      seekPreview: preview,
    };
  });
  const [failedScrubKey, setFailedScrubKey] = useState<string | null>(null);
  const handleScrubFailure = useCallback(
    () => setFailedScrubKey(playbackKey),
    [playbackKey],
  );
  const scrubSource =
    suspended || failedScrubKey === playbackKey
      ? null
      : scrubStreamURL(scene.sceneStreams);
  const hasScrubSource = !!scrubSource;
  useLayoutEffect(() => {
    setHasScrubSource(hasScrubSource);
  }, [hasScrubSource, setHasScrubSource]);
  const scrubKeyframes = useMemo(
    () => (scrubSource ? scrubKeyframeURLs(scene.sceneStreams) : null),
    [scrubSource, scene.sceneStreams],
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const loadRetryAttemptedRef = useRef(false);
  // Presence of `clipRange` selects the trimmed-playlist code path
  // (URL gets `?end=`, hlsStrategy keeps offsetStart bookkeeping).
  // Without it we ride the full-playlist path (no `?end=`, offsetStart
  // always 0, every seek is direct).
  const isClipped = clipRange !== undefined;
  const [manualSource, setManualSource] = useState<PlayerSource | null>(null);

  const sources = useMemo(() => {
    const all = filterSources(
      scene.sceneStreams,
      canDecode,
      canDecodeVideo,
      undefined,
      canDecodeDirect,
    );
    if (!isClipped) return all;
    // Marker / clip mode + iOS Safari: drop the direct-stream source
    // from the candidate pool. iOS Safari's `webkitEnterFullscreen`
    // native UI reads the slider bounds from `video.duration` (the
    // full file's duration), and Media Fragments URI `#t=start,end`
    // doesn't override that on this browser — so a direct-stream
    // marker would show a full-scene slider with currentTime jumping
    // into the middle. The HLS-copy variant delivers a trimmed
    // playlist where `video.duration` = clip duration, fixing the
    // slider. Same bitstream — HLS-copy is just codec-copy fMP4
    // fragmenting, not a re-encode.
    //
    // Every other browser uses our React-rendered fullscreen
    // (`Element.requestFullscreen` on the player container) which
    // keeps clipRange-aware custom controls visible, so the direct
    // stream + `#t=start,end` path is fine there.
    if (!nativeFullscreenAllowed || !isIOS()) return all;
    return all.filter((s) => !isDirectStreamSrc(s.src));
  }, [
    scene.sceneStreams,
    canDecode,
    canDecodeVideo,
    canDecodeDirect,
    isClipped,
    nativeFullscreenAllowed,
  ]);
  const preferredSource = selectScenePlayerSource(sources, qualityPreference, {
    width: fileWidth,
    height: fileHeight,
  });

  // Honour the `alwaysStartFromBeginning` UI preference for full-scene
  // playback only. When set, the player ignores the scene's persisted
  // resume_time on open. Explicitly NOT honoured when:
  //   - `isClipped` (marker / clip-range mode) — opening a marker is an
  //     intentional seek to that marker's time, so "start from the
  //     beginning" doesn't apply.
  //   - An explicit `initialTimestamp` is supplied (e.g. deep-link
  //     `?t=N`, marker click, in-page seek) — that target is more
  //     specific than the preference. This second case is enforced
  //     downstream by `computeInitialResume`'s
  //     `initialTimestamp ?? resumeTime ?? 0` ordering, so we don't
  //     need to gate it here, but the comment is here so the next
  //     reader doesn't think the gate's behaviour is incomplete.
  const ui = useConfigurationContextOptional()?.configuration.ui;
  const effectiveResumeTime =
    !isClipped && ui?.alwaysStartFromBeginning ? null : scene.resume_time;

  // `initialResume` is a deliberate once-per-scene capture: resume_time,
  // sources, etc. keep changing during playback, and recomputing would
  // re-fire the offset/fragment reset effect below mid-session. Captured
  // as state keyed on scene.id (the documented "storing information from
  // previous renders" pattern) rather than a useMemo with a partial dep
  // list.
  const captureResume = () => ({
    sceneId: scene.id,
    playbackKey,
    suspended,
    resume: computeInitialResume(
      preferredSource?.src,
      initialTimestamp,
      effectiveResumeTime,
      frameRate,
      isClipped,
      clipRange,
    ),
  });
  const [capturedResume, setCapturedResume] = useState(captureResume);
  const initialResume = capturedResume.resume;

  const [offsetStart, setOffsetStart] = useState(initialResume.offset);
  // This target changes only when loading a source, not during ordinary
  // playback or buffered seeks. Direct files carry it in #t=. HLS passes its
  // media-relative value to the engine separately from the URL's fixed clip
  // bounds, so recovery/quality changes fetch at the playhead without losing
  // the earlier portion of the marker's seekable range.
  const [fragmentTime, setFragmentTime] = useState<number | null>(
    initialResume.seekTo,
  );
  // Cachebuster bumped by every path that explicitly rebuilds the media
  // engine. A logical target can otherwise produce the same URL that's
  // already loaded — most notably an iOS out-of-buffer seek to scene-time
  // 0, where `planResume(0)` removes `?start=`. Without the nonce React
  // wouldn't reassign `<video>.src`, no new `canplay` would arrive, and the
  // loading overlay would remain pinned forever.
  const [reloadNonce, setReloadNonce] = useState(0);
  // `wasPaused: !allowAutoplay` on the initial / scene-change resume so
  // a deep-link `?t=` doesn't autoplay when the user has the global
  // autostart toggle off. Source-change pending-resumes — written by
  // `handleSourceChange` and the seek-past-buffer src-swap path —
  // overwrite this with the live `paused` state, which is the desired
  // behaviour for cross-swap continuity.
  const allowAutoplayRef = useCommittedRef(
    allowAutoplay &&
      (autoplay || initialResume.offset > 0 || (initialResume.seekTo ?? 0) > 0),
  );
  const pendingResumeRef = useRef<{
    wasPaused: boolean;
    seekTo: number | null;
    playbackRate?: number;
  } | null>(
    initialResume.seekTo != null
      ? { wasPaused: !allowAutoplay, seekTo: initialResume.seekTo }
      : null,
  );

  // Reset before committing a different scene/marker. An effect-only reset
  // would briefly publish the previous scene's manual source and offsets.
  if (
    capturedResume.playbackKey !== playbackKey ||
    capturedResume.sceneId !== scene.id ||
    capturedResume.suspended !== suspended
  ) {
    const next = captureResume();
    setCapturedResume(next);
    setOffsetStart(next.resume.offset);
    setFragmentTime(next.resume.seekTo);
    setManualSource(null);
    setReloadNonce(0);
    setLoadFailed(false);
  }

  const activeSource = manualSource ?? preferredSource;
  const activeSrc = activeSource?.src;
  const finalSrc = useMemo(
    () =>
      suspended
        ? undefined
        : injectStreamSession(
            scenePlayerSourceURL(
              activeSrc,
              fragmentTime,
              clipRange,
              reloadNonce,
            ),
            transcodeSession?.id,
          ),
    [
      activeSrc,
      fragmentTime,
      clipRange,
      reloadNonce,
      suspended,
      transcodeSession,
    ],
  );
  const [load, setLoad] = useState({ playbackKey, src: finalSrc });
  if (load.playbackKey !== playbackKey || load.src !== finalSrc) {
    setLoad({ playbackKey, src: finalSrc });
  }
  const currentLoadRef = useCommittedRef(load);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each media load owns its preview lifecycle; never resume a replaced video from a drag.
  useLayoutEffect(() => () => seekPreview.dispose(), [seekPreview, load]);
  const [readyLoad, setReadyLoad] = useState<typeof load | null>(null);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    loadRetryAttemptedRef.current = false;
    pendingResumeRef.current = suspended
      ? null
      : {
          wasPaused: !allowAutoplayRef.current,
          seekTo: initialResume.seekTo ?? 0,
          playbackRate: playbackRateRef.current,
        };
  }, [initialResume, suspended, playbackRateRef]);

  const {
    reloading,
    setReloading,
    freezeFrameCanvas,
    captureFrame,
    clearCapturedFrame,
    beginSourceRemount: beginSourceRemountFeedback,
    seekDisplayTarget,
    seekTargetRef,
    armSeekDisplay,
    beginSeekFeedback,
  } = usePlayerTransitionFeedback({
    rootRef,
    fileWidth,
    fileHeight,
    playbackKey,
    sourceKey: finalSrc,
    skipIdleCanvasWarm: isDirectStreamSrc(activeSrc),
  });

  // Every source reload begins here. `currentLoadRef` publishes a new load
  // only after React commits it, so a readiness seek that resolves between the
  // request and that commit could otherwise be mistaken for the current load.
  // This generation is bumped synchronously with the reload request.
  const sourceGenerationRef = useRef(0);
  const beginSourceRemount = useCallback(
    (applyChanges: () => void) => {
      sourceGenerationRef.current += 1;
      beginSourceRemountFeedback(applyChanges);
    },
    [beginSourceRemountFeedback],
  );

  // A metadata edit keeps every stream endpoint URL stable, but the bytes
  // behind it have changed. Bump the existing cachebuster and use the same
  // pending-resume choreography as a quality swap so the player immediately
  // reflects the new orientation without losing its playhead or play state.
  const sourceRevisionRef = useRef({ sceneId: scene.id, sourceRevision });
  useEffect(() => {
    const previous = sourceRevisionRef.current;
    sourceRevisionRef.current = { sceneId: scene.id, sourceRevision };
    if (previous.sceneId !== scene.id) return;
    if (previous.sourceRevision === sourceRevision) return;

    const s = storeRef.current;
    if (!s || !activeSrc) {
      sourceGenerationRef.current += 1;
      setReloadNonce((nonce) => nonce + 1);
      return;
    }

    const preview = seekPreview.take();
    const trueTime = offsetStart + s.state.currentTime;
    const wasPaused = preview?.wasPaused ?? s.state.paused;
    const playbackRate = s.state.playbackRate;
    armSeekDisplay(trueTime);
    beginSourceRemount(() => {
      const strategy = startOffsetStrategyFor(
        activeSrc,
        frameRate,
        isClipped,
        clipRange,
      );
      const resume = planSourceResume(strategy, trueTime);
      pendingResumeRef.current = {
        wasPaused,
        playbackRate,
        seekTo: resume.seekTo,
      };
      setOffsetStart(resume.offset);
      setFragmentTime(resume.fragmentTime);
      setReloadNonce((nonce) => nonce + 1);
    });
    preview?.resumeBuffering();
  }, [
    activeSrc,
    armSeekDisplay,
    beginSourceRemount,
    clipRange,
    frameRate,
    isClipped,
    offsetStart,
    scene.id,
    sourceRevision,
    storeRef,
    seekPreview,
  ]);

  const handleSourceChange = useCallback(
    (source: PlayerSource, automatic = false) => {
      const s = storeRef.current;
      if (!s) {
        return;
      }

      // This exact source is a per-item override. Remember its resolution as
      // a ceiling for later items; TV supplies its own separate preference.
      if (!automatic && !qualityPreference) savePlayerQualityPreference(source);

      // No-op when the picked source is already active. Without this
      // guard the rest of the function still flips `reloading` true
      // and stashes a `pendingResumeRef`, but the URL doesn't change —
      // `finalSrc` stays the same — so the `<video>` doesn't reload,
      // `canPlay` never re-fires, and `handleCanPlay` never clears the
      // reloading state. Result: spinner pinned forever. The saved-quality
      // preference is still updated above even when nothing else changes.
      if (source.src === activeSrc) {
        // Keep this explicit choice stable if another render reads the new
        // ceiling and would prefer a different source on this same item.
        setManualSource(source);
        return;
      }

      loadRetryAttemptedRef.current = false;
      setLoadFailed(false);

      // Clip-ended source changes restart from scene-time 0 rather than
      // carrying the end-of-clip playhead through the URL's `?start=`.
      // The server falls back to a usable playlist when `?start=` lands
      // at/past EOF (so the video itself replays fine), but `offsetStart`
      // gets pinned at the segment-aligned end-of-scene and the time
      // display — `offsetStart + currentTime` — then reads sceneDuration
      // + N and ticks upward past the actual duration.
      const endedAtSwitch = s.state.ended;
      const preview = seekPreview.take();
      const trueTime = automatic
        ? (pendingResumeRef.current?.seekTo ??
          offsetStart + s.state.currentTime)
        : endedAtSwitch && !qualityPreference
          ? 0
          : offsetStart + s.state.currentTime;
      const wasPaused = automatic
        ? (pendingResumeRef.current?.wasPaused ?? s.state.paused)
        : endedAtSwitch && !qualityPreference
          ? false
          : (preview?.wasPaused ?? s.state.paused);
      const playbackRate = s.state.playbackRate;

      // Pin the seekbar / time display at the current scene-time
      // through the reload window. Without this, the engine recreate
      // resets `video.currentTime` to 0 the moment the old
      // MediaSource detaches, and the player UI bounces to "0:00 /
      // 0%" until `handleLoadedMetadata` pre-positions the new
      // source. Same lifecycle as `handleSeek`'s `armSeekDisplay`
      // call — cleared by the `reloading` watcher once playback
      // resumes.
      armSeekDisplay(trueTime);

      beginSourceRemount(() => {
        // State updates flow through to `<SceneVideo>`'s `src`
        // prop and our bridge assigns it directly to HlsJsAdapter,
        // performing an in-place source swap on the existing `<video>`.
        // No player-root remount; HlsJsAdapter decides whether the changed
        // structured source requires a fresh hls.js engine, so no
        // `startTransition` wrapper.
        const newStrategy = startOffsetStrategyFor(
          source.src,
          frameRate,
          isClipped,
          clipRange,
        );
        const resume = planSourceResume(newStrategy, trueTime);
        pendingResumeRef.current = {
          wasPaused,
          playbackRate,
          seekTo: resume.seekTo,
        };
        setOffsetStart(resume.offset);
        setFragmentTime(resume.fragmentTime);
        setManualSource(source);
      });
      preview?.resumeBuffering();
    },
    [
      qualityPreference,
      activeSrc,
      offsetStart,
      beginSourceRemount,
      storeRef,
      frameRate,
      isClipped,
      clipRange,
      armSeekDisplay,
      seekPreview,
    ],
  );

  // Effects apply the selected transition in a fixed order. The root and video
  // remain mounted; only a source reload asks the bridge for a fresh engine.
  const performSeek = useCallback(
    (
      targetTime: number,
      intent: "seek" | "restart" | "loop",
      restorePaused?: boolean,
    ) => {
      if (!Number.isFinite(targetTime)) return;
      const store = storeRef.current;
      if (!store || !activeSrc) return;
      loadRetryAttemptedRef.current = false;
      setLoadFailed(false);
      const engine = getHlsEngine(mediaRef.current);
      const video = rootRef.current?.querySelector("video");
      const preview = seekPreview.take();
      // Consult the current native ranges: the store's most recent progress
      // event may predate buffer eviction (especially on ManagedMediaSource).
      const mediaState = video
        ? {
            buffered: readTimeRanges(video.buffered),
            seekable: readTimeRanges(video.seekable),
          }
        : store.state;
      const transition = planSceneSeek({
        intent,
        targetTime,
        duration: fileDuration,
        offsetStart,
        src: activeSrc,
        frameRate,
        clipRange,
        mediaState,
        ios: isIOS(),
        hasHlsEngine: engine !== null,
      });
      if (intent === "seek") armSeekDisplay(transition.sceneTime);
      const wasPaused =
        intent !== "seek"
          ? false
          : (restorePaused ??
            preview?.wasPaused ??
            pendingResumeRef.current?.wasPaused ??
            video?.paused ??
            store.state.paused);
      // Read the live rate. A pending intent can predate a rate the user set
      // while the source was still loading, and this may replace that intent.
      const playbackRate =
        intent === "seek" ? store.state.playbackRate : undefined;
      if (transition.kind === "reload-source") {
        store.pause();
        beginSourceRemount(() => {
          const { resume } = transition;
          pendingResumeRef.current = {
            wasPaused,
            playbackRate,
            seekTo: resume.seekTo,
          };
          setOffsetStart(resume.offset);
          setFragmentTime(resume.fragmentTime);
          // A reload must change the URL even if the requested time is unchanged.
          setReloadNonce((nonce) => nonce + 1);
        });
        preview?.resumeBuffering();
        return;
      }

      // Metadata/canplay must use the newest target even when another seek
      // supersedes a source reload before that source is ready.
      if (pendingResumeRef.current) {
        pendingResumeRef.current = {
          wasPaused,
          playbackRate,
          seekTo: transition.sceneTime,
        };
      }

      if (intent === "loop" && transition.kind === "seek" && video) {
        // Stay on the loaded media and resume immediately after native EOF.
        // Looping needs no seek overlay, preview capture, or canplay gate.
        // In-range loops keep playing without a pause/play cycle.
        void store.seek(transition.mediaTime).catch(() => {});
        if (video.paused || store.state.paused)
          void store.play().catch(() => {});
        preview?.resumeBuffering();
        return;
      }

      const showLoading =
        transition.kind === "restart-engine" ||
        !isTimeBuffered(transition.mediaTime, mediaState.buffered);
      // A separate preview can be ahead of the main video even when the
      // main engine can seek without restarting. Hold that displayed frame
      // until the committed seek has decoded its full-resolution replacement.
      if (transition.kind === "restart-engine" || (preview && showLoading))
        captureFrame();
      const finish = video ? beginSeekFeedback(video, showLoading) : undefined;
      if (transition.kind === "restart-engine" && engine) {
        flushAndRestartAt(engine, transition.mediaTime);
      }
      if (
        transition.kind === "seek" &&
        video &&
        video.readyState > 0 &&
        Math.abs(video.currentTime - transition.mediaTime) < 0.001
      ) {
        // Release can commit a preview whose last frame is still decoding.
        // Reuse that native seek instead of restarting it at the same target.
        // A settled no-op need not emit seeked, so finish its feedback now.
        if (!video.seeking) finish?.();
      } else {
        // A normal seek keeps the browser's paused/playing state. Pausing here
        // would make another seek capture that temporary pause as user intent,
        // and resuming on seeked would lose Safari's user-gesture permission.
        void store.seek(transition.mediaTime).catch(() => finish?.());
      }
      // Replay is an explicit play request. Keep it in the gesture call stack;
      // readiness feedback never issues a delayed play that could undo a pause.
      preview?.resumeBuffering();
      if (
        intent !== "seek" ||
        ((preview || restorePaused !== undefined) && !wasPaused)
      )
        void store.play().catch(() => {});
    },
    [
      activeSrc,
      offsetStart,
      fileDuration,
      armSeekDisplay,
      beginSourceRemount,
      captureFrame,
      mediaRef,
      storeRef,
      frameRate,
      clipRange,
      rootRef,
      beginSeekFeedback,
      seekPreview,
    ],
  );
  const handleSeek = useCallback(
    (time: number) => performSeek(time, "seek"),
    [performSeek],
  );
  const handleRestart = useCallback(
    (time: number) => performSeek(time, "restart"),
    [performSeek],
  );
  const handleLoop = useCallback(
    (time: number) => performSeek(time, "loop"),
    [performSeek],
  );
  const handleSeekPreview = useCallback(
    (time: number | null) => {
      if (time === null) {
        // Cancellation ends the drag session here, before performSeek. Its own
        // take() then finds nothing, so no freeze frame is captured: the
        // restore target is the original position, not the drag frame on
        // screen. Release goes through handleSeek, which takes its session.
        const preview = seekPreview.take();
        if (!preview) return;
        performSeek(preview.mediaTime + offsetStart, "seek", preview.wasPaused);
        preview.resumeBuffering();
        return;
      }
      if (!Number.isFinite(time) || readyLoad !== load) return;
      const start = clipRange?.start ?? 0;
      const end = clipRange?.end ?? fileDuration ?? Infinity;
      const frameDuration = 1 / (frameRate && frameRate > 0 ? frameRate : 30);
      // Preview the last frame inside the range, without crossing the marker
      // completion boundary or advancing to another scene during the drag.
      const target = Math.max(start, Math.min(time, end - frameDuration));
      const video = rootRef.current?.querySelector("video");
      if (video) {
        // Already-buffered full-resolution frames need neither a second
        // decoder nor a network request. Once a drag goes remote, stay on the
        // small preview stream so crossing buffer edges cannot flicker.
        const external =
          !!scrubSource &&
          (scrubChannel.read() !== null ||
            !isTimeBuffered(
              target - offsetStart,
              readTimeRanges(video.buffered),
            ));
        seekPreview.preview(
          video,
          target - offsetStart,
          () => suspendHlsBuffering(mediaRef.current),
          external,
        );
        if (external && seekPreview.isActive()) publishScrubTime(target);
      }
    },
    [
      seekPreview,
      scrubChannel,
      scrubSource,
      publishScrubTime,
      performSeek,
      offsetStart,
      clipRange,
      fileDuration,
      frameRate,
      readyLoad,
      load,
      rootRef,
      mediaRef,
    ],
  );
  const handleSeekBy = useCallback(
    (seconds: number) => {
      const store = storeRef.current;
      if (!store || !Number.isFinite(seconds)) return;
      const video = rootRef.current?.querySelector("video");
      const position =
        seekTargetRef.current ??
        pendingResumeRef.current?.seekTo ??
        offsetStart + (video?.currentTime ?? store.state.currentTime);
      const end =
        clipRange?.end ??
        (fileDuration && fileDuration > 0 ? fileDuration : Infinity);
      handleSeek(
        Math.max(clipRange?.start ?? 0, Math.min(position + seconds, end)),
      );
    },
    [
      storeRef,
      rootRef,
      seekTargetRef,
      offsetStart,
      clipRange,
      fileDuration,
      handleSeek,
    ],
  );
  const setPendingPaused = useCallback(
    (paused: boolean) => {
      if (pendingResumeRef.current) pendingResumeRef.current.wasPaused = paused;
      seekPreview.setPaused(paused);
    },
    [seekPreview],
  );

  // Force a URL-change remount at `targetTrueTime` (scene-time)
  // regardless of whether the current playlist could cover the seek
  // in-place. Used by the stall watchdog to recover from a stuck
  // resume — the engine's existing connection has died (transcode
  // reaped after the server's idle window, or the mobile browser
  // closed the idle HTTP socket) and the only reliable fix is to drop
  // it and start over. Models on `handleRestart`'s URL-change branch,
  // but skips the `canSeekDirectly` shortcut and bumps `reloadNonce`
  // so the URL differs from the current `finalSrc` even when the
  // target lands on the same segment-aligned `?start=` (HLS) or `#t=`
  // (direct).
  const forceRemountAt = useCallback(
    (targetTrueTime: number) => {
      const s = storeRef.current;
      if (!s || !activeSrc) return;
      const pending = pendingResumeRef.current;
      const max =
        fileDuration != null && fileDuration > 0 ? fileDuration : Infinity;
      const clamped = Math.max(0, Math.min(targetTrueTime, max));

      const strategy = startOffsetStrategyFor(
        activeSrc,
        frameRate,
        isClipped,
        clipRange,
      );
      const playbackRate = pending?.playbackRate ?? s.state.playbackRate;
      const wasPaused = pending?.wasPaused ?? false;
      s.pause();
      setLoadFailed(false);
      armSeekDisplay(clamped);
      beginSourceRemount(() => {
        const resume = planSourceResume(strategy, clamped);
        pendingResumeRef.current = {
          wasPaused,
          playbackRate,
          seekTo: resume.seekTo,
        };
        setOffsetStart(resume.offset);
        setFragmentTime(resume.fragmentTime);
        setReloadNonce((n) => n + 1);
      });
    },
    [
      activeSrc,
      fileDuration,
      beginSourceRemount,
      storeRef,
      frameRate,
      isClipped,
      clipRange,
      armSeekDisplay,
    ],
  );

  const retrySource = useCallback(
    (targetTrueTime: number) => {
      loadRetryAttemptedRef.current = false;
      forceRemountAt(pendingResumeRef.current?.seekTo ?? targetTrueTime);
    },
    [forceRemountAt],
  );

  usePlayerLoadTimeout({
    load,
    pending: !suspended && !!finalSrc && readyLoad !== load && !loadFailed,
    onTimeout: () => {
      if (!loadRetryAttemptedRef.current) {
        loadRetryAttemptedRef.current = true;
        // A reload resets currentTime to zero while waiting for metadata.
        // Recover at the accepted seek target, not that temporary zero.
        const target =
          pendingResumeRef.current?.seekTo ?? fragmentTime ?? offsetStart;
        forceRemountAt(target);
        return;
      }
      getHlsEngine(mediaRef.current)?.stopLoad();
      storeRef.current?.pause();
      setLoadFailed(true);
      setReloading(false);
      clearCapturedFrame();
    },
  });

  /** Switch to the H.264 transcode after the current direct or HDR source
   *  turned out not to decode. */
  const fallBackToCompatibility = useCallback(() => {
    if (
      !finalSrc ||
      !activeSrc ||
      (!isDirectStreamSrc(activeSrc) &&
        hlsStreamTypeName(activeSrc) !== "hls-hevc") ||
      currentLoadRef.current !== load
    )
      return;
    const fallback = getCompatibilitySource(sources, qualityPreference, {
      width: fileWidth,
      height: fileHeight,
    });
    if (fallback) handleSourceChange(fallback, true);
  }, [
    finalSrc,
    activeSrc,
    load,
    sources,
    qualityPreference,
    fileWidth,
    fileHeight,
    handleSourceChange,
  ]);

  const handleMediaError = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      const code = event.currentTarget.error?.code;
      // Native codec/container support can be over-reported. Recover only
      // decoding/format failures, not network errors or expired share access.
      if (code !== 3 && code !== 4) return;
      fallBackToCompatibility();
    },
    [fallBackToCompatibility],
  );

  // Pre-position the `<video>` synchronously inside `loadedmetadata`,
  // before the user agent's internal autoplay path can begin emitting
  // frames. The URL already carries `#t=N` (direct stream) or `?start=N`
  // (HLS / transcode), but Safari races the autoplay path against its
  // own fragment-seek processing and briefly flashes frame 0 before
  // snapping to the target — the symptom is most visible on the marker
  // lightbox, where the user sees a slice of the scene start before the
  // marker. Setting `currentTime` here pins the playhead before play()
  // can fire (per HTML spec, `loadedmetadata` precedes the autoplay
  // task), and `handleCanPlay`'s subsequent `s.seek(target)` becomes a
  // no-op when the playhead is already there.
  //
  // `pending.seekTo` is in scene-time. For HLS, the MSE timeline is
  // rebased by hls.js to start at 0 (= scene-time `offsetStart`), so
  // `<video>.currentTime` is in MSE-time. Subtract `offsetStart` to
  // land on the right frame. For non-HLS sources `offsetStart === 0`
  // and the subtraction is a no-op.
  const handleLoadedMetadata = useCallback(
    (e: SyntheticEvent<HTMLVideoElement>) => {
      // A browser that over-reports a video codec plays the direct stream's
      // audio alone, with no media error: metadata arrives without a picture.
      // A file with video never plays that way; use the transcode instead.
      if (
        activeSrc &&
        isDirectStreamSrc(activeSrc) &&
        (fileWidth ?? 0) > 0 &&
        e.currentTarget.videoWidth === 0
      ) {
        fallBackToCompatibility();
        return;
      }
      // WebKitGTK (GStreamer) can report a direct file as a fraction of a
      // second when the player attaches while it loads; it then never plays.
      // Reload it once at the same scene time.
      const reported = e.currentTarget.duration;
      if (
        activeSrc &&
        isDirectStreamSrc(activeSrc) &&
        fileDuration != null &&
        fileDuration > 2 &&
        Number.isFinite(reported) &&
        reported < 1 &&
        !loadRetryAttemptedRef.current
      ) {
        loadRetryAttemptedRef.current = true;
        forceRemountAt(pendingResumeRef.current?.seekTo ?? offsetStart);
        return;
      }
      e.currentTarget.playbackRate = playbackRateRef.current;
      const pending = pendingResumeRef.current;
      if (!pending || pending.seekTo == null || pending.seekTo <= 0) return;
      const max =
        fileDuration != null && fileDuration > 0 ? fileDuration : Infinity;
      const sceneTarget = Math.min(Math.max(0, pending.seekTo), max);
      const mediaTarget = Math.max(0, sceneTarget - offsetStart);
      if (Math.abs(e.currentTarget.currentTime - mediaTarget) < 0.05) return;
      try {
        e.currentTarget.currentTime = mediaTarget;
      } catch {
        /* ignore — not seekable yet, canPlay path will retry */
      }
    },
    [
      activeSrc,
      fileWidth,
      fallBackToCompatibility,
      fileDuration,
      forceRemountAt,
      offsetStart,
      playbackRateRef,
    ],
  );

  const handleCanPlay = useCallback(async () => {
    const pending = pendingResumeRef.current;
    const s = storeRef.current;
    if (!s || !finalSrc || currentLoadRef.current !== load) return;
    const generation = sourceGenerationRef.current;

    let seekPromise: Promise<unknown> | undefined;

    if (pending) {
      if (pending.seekTo != null) {
        // Clamp to known file bounds, NOT to `s.state.seekable`. For HLS
        // playlists (both transcoded and fMP4 remux) seekable is populated
        // incrementally as the player parses segments, and at the first
        // `canPlay` it can report a range narrower than the marker target —
        // clamping to that would erroneously snap a 30s marker down to a
        // few seconds. `fileDuration` comes from the file metadata, is
        // stable, and accurately bounds the valid seek range.
        const max =
          fileDuration != null && fileDuration > 0 ? fileDuration : Infinity;
        const sceneTarget = Math.min(Math.max(0, pending.seekTo), max);
        // `pending.seekTo` is scene-time. `s.seek` writes through to
        // `<video>.currentTime`, which for HLS is MSE-time (hls.js
        // rebases the timeline to start at 0 via `timestampOffset =
        // -initPTS`). Subtract `offsetStart` to land on the right frame;
        // for non-HLS `offsetStart === 0` so this is a no-op.
        const mediaTarget = Math.max(0, sceneTarget - offsetStart);
        // `s.seek()` resolves on the `seeked` event (see @videojs/core
        // dom/store/features/time). Awaiting it holds the overlay open
        // until the new <video> is showing the resume frame rather than
        // the URL's start frame, so source switches don't flash PTS 0
        // before settling at the seek target.
        //
        // Skip the seek when the playhead is already there — HTML5
        // suppresses the `seeked` event when `currentTime` is set to
        // its current value, so awaiting `s.seek()` would hang forever.
        // This hits on every HLS source change that goes through
        // `handleLoadedMetadata`'s pre-positioning (Safari race fix):
        // by canplay, `<video>.currentTime` is already at `mediaTarget`
        // and `s.seek(mediaTarget)` queues a no-op write whose seeked
        // event never fires. Without this guard the spinner stays
        // pinned, `setReloading(false)` never runs, and the video sits
        // paused after a large seek / marker tap.
        const video = rootRef.current?.querySelector("video");
        const liveCurrent =
          video instanceof HTMLVideoElement ? video.currentTime : null;
        const alreadyAtTarget =
          liveCurrent != null && Math.abs(liveCurrent - mediaTarget) < 0.05;
        if (!alreadyAtTarget) {
          seekPromise = s.seek(mediaTarget);
        }
      }
      if (pending.playbackRate != null && pending.playbackRate !== 1) {
        s.setPlaybackRate(pending.playbackRate);
      }
    }

    if (seekPromise) {
      try {
        await seekPromise;
      } catch {
        return;
      }
      // A reload requested during this seek has its own canplay, which owns
      // readiness. Video.js resolves a superseded seek, so this promise can
      // settle for a reload as well as for an ordinary newer seek.
      if (sourceGenerationRef.current !== generation) return;
      // Another readiness pass already completed this load.
      if (pendingResumeRef.current === null) return;
    }
    if (!mountedRef.current || currentLoadRef.current !== load) return;

    // A same-load seek (user seek, drag release, cancel restore) can supersede
    // the readiness seek above. performSeek has already replaced the pending
    // intent with that seek's newest target, pause state and rate, and it owns
    // the loading feedback. Publish readiness with the newest intent instead of
    // waiting for a canplay that will not come, and do not re-seek.
    const intent = pendingResumeRef.current ?? pending;
    const seekOwnsFeedback = intent !== pending;
    pendingResumeRef.current = null;
    loadRetryAttemptedRef.current = false;
    setLoadFailed(false);
    setReadyLoad(load);
    if (!seekOwnsFeedback) {
      clearCapturedFrame();
      setReloading(false);
    }
    if (seekOwnsFeedback && intent?.playbackRate != null) {
      s.setPlaybackRate(intent.playbackRate);
    }

    // Resume / pause based on the captured pre-swap state. The
    // `<video autoplay>` attribute only fires on the initial resource
    // selection; subsequent src reassignments (which is every in-place
    // swap here) don't trigger it. So we explicitly drive the play /
    // pause decision from the newest pending intent.
    if (intent) {
      if (intent.wasPaused) {
        s.pause();
      } else {
        // A pause or newer source can cancel this request. If Safari denies
        // autoplay, leave sound intact and let the existing Play control
        // supply a user gesture. Media errors remain visible in the store.
        void s.play().catch(() => {});
      }
    }
  }, [
    rootRef,
    storeRef,
    fileDuration,
    offsetStart,
    setReloading,
    clearCapturedFrame,
    finalSrc,
    load,
  ]);

  usePlayerTranscodeSession(scene.id, finalSrc, transcodeSession);
  usePlayerRecovery({
    finalSrc,
    rootRef,
    reloading,
    offsetStart,
    isSeekPreviewActive: seekPreview.isActive,
    handleSeek,
    forceRemountAt,
  });

  return {
    scrubSource,
    scrubKeyframes,
    scrubActive,
    scrubChannel,
    scrubPendingStore,
    handleScrubReady,
    handleScrubFailure,
    sources,
    activeSource,
    finalSrc,
    startPosition: Math.max(0, (fragmentTime ?? offsetStart) - offsetStart),
    offsetStart,
    initialResume,
    reloading,
    loadFailed,
    ready: !!finalSrc && readyLoad === load,
    seekDisplayTarget,
    freezeFrameCanvas,
    handleSourceChange,
    handleMediaError,
    handleSeek,
    handleSeekPreview,
    handleSeekBy,
    setPendingPaused,
    handleRestart,
    handleLoop,
    retrySource,
    handleCanPlay,
    handleLoadedMetadata,
  };
}
