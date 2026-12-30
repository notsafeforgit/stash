import type { PreviewImageData } from "@/components/shared/preview-image";
import type { PlayerQuality } from "@/core/player-quality";
import { selectScenePlayerSource } from "./scene-player-sources";
import type { SceneActivityScope } from "@/core/scene-activity";
import { SceneActivityEffectsContext } from "./scene-activity-context";
import { ScenePlayerControlsProvider } from "./scene-player-controls";
/**
 * Scene player: one player root and store per session.
 * SceneVideo passes direct and HLS sources to Video.js's HlsJsAdapter. Source
 * changes load in place; changes to type or engine configuration rebuild the
 * delegate without replacing the video element or resetting its audio state.
 *
 * useScenePlayerSources preserves playhead, paused state and playback rate,
 * explicitly resuming after canplay (required by WebKit on engine changes).
 * Buffered seeks stay in place. Distant desktop HLS seeks can restart the
 * fragment scheduler; MMS and clipped-playlist seeks reload the source URL.
 * Retain those reloads and the freeze frame that covers MediaSource teardown.
 * All transitions retain the native element, including recovery and Retry.
 * Failed loads get one automatic source retry before a visible Retry action
 * replaces loading.
 *
 * The lightbox retains this session across selections. `playbackKey` resets
 * scene/marker state; `suspended` releases media during query/OPFS gaps.
 */
import type React from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Container,
  createPlayer,
  type CreatePlayerResult,
  type VideoPlayerStore,
} from "@videojs/react";
import { GoogleCast } from "@videojs/react/extensions/google-cast";
import { videoFeatures } from "@videojs/react/video";
import { bufferFeature } from "@videojs/core/dom";
import { sceneBufferFeature } from "./scene-buffer-feature";
import { getHlsEngine } from "./hls";
import { SceneVideo } from "./scene-video";
import { SceneScrubPreview } from "./scene-scrub-preview";
import { ScrubTimingReadout } from "./scrub-timing-readout";
import { PlatformMediaEffects } from "./platform-media-effects";
import { objectTitle } from "@/core/files";
import { cn } from "src/lib/utils";
import { FastForward } from "lucide-react";
import { Badge } from "src/components/ui/badge";
import { Spinner } from "src/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { FormattedMessage } from "react-intl";
import { languageMap } from "src/utils/caption";
import { resolution as resolutionLabel } from "src/utils/file";
import type * as GQL from "src/core/generated-graphql";
import {
  useCodecsDecodableInMp4,
  useVideoCodecDecodableInMp4,
  canDecodeDirectVideo,
} from "./player-utils";
import type { IMarker } from "./player-utils";
import { PlayerControls, type ClipBoundsEdit } from "./player-controls";
import {
  CanPlayEffect,
  ControlsVisibilityEffect,
  PlaybackRangeEffect,
  PlayerNoFileOverlay,
  PlayerPoster,
  StartedEffect,
} from "./player-overlays";
import { usePlayerLoop } from "./use-player-loop";
import { useScenePlayerSources } from "./use-scene-player-sources";
import type { PlayerTranscodeSession } from "./player-transcode-session";
import { VideoFrameZoom, IDENTITY_TRANSFORM } from "./video-frame-zoom";
import type { ZoomTransform } from "./video-frame-zoom";
import "./player.css";

// ── Player factory ────────────────────────────────────────────────────────────
// Video.js v10's `createPlayer` is a factory that returns a typed Player root
// and hooks sharing one feature-set across every player instance rendered in
// the app. `Container` is shared across factories. Call the factory once at
// module scope.
const Player: CreatePlayerResult<VideoPlayerStore> = createPlayer({
  features: videoFeatures.map((feature) =>
    feature === bufferFeature ? sceneBufferFeature : feature,
  ),
  displayName: "ScenePlayer",
});

// ── Persistence keys ──────────────────────────────────────────────────────────

const AUTO_ADVANCE_STORAGE_KEY = "stash-player-auto-advance";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ScenePlayerScene = NonNullable<GQL.FindSceneQuery["findScene"]>;

/** Playback needs no library relationships, owner history or filesystem data. */
export type ScenePlaybackData = Pick<
  ScenePlayerScene,
  "id" | "title" | "sceneStreams" | "captions" | "resume_time"
> & {
  preview_image: PreviewImageData | null;
  files: Pick<
    ScenePlayerScene["files"][number],
    | "path"
    | "width"
    | "height"
    | "duration"
    | "frame_rate"
    | "video_codec"
    | "audio_codec"
    | "updated_at"
  >[];
  paths: Pick<ScenePlayerScene["paths"], "screenshot" | "caption">;
  scene_markers: Pick<
    ScenePlayerScene["scene_markers"][number],
    "title" | "seconds" | "end_seconds" | "primary_tag"
  >[];
  performers: { name: string }[];
  studio?: { name: string } | null;
};

interface ScenePlayerProps {
  /** Guest sessions cannot transfer their cookie-bound access to a cast device. */
  castingAllowed?: boolean;
  activityScope?: SceneActivityScope;
  qualityPreference?: PlayerQuality;
  nativeFullscreenAllowed?: boolean;
  initiallyMuted?: boolean;
  /** External controllers own their keyboard/gesture surface. */
  controls?: "standard" | "external";
  completionMode?: "normal" | "loop" | "advance";
  onCompletionModeChange?: (mode: "normal" | "loop" | "advance") => void;
  scene: ScenePlaybackData;
  /** Resets scene/marker state while preserving the player and media element. */
  playbackKey?: string;
  /** Release the current source while its replacement is being resolved. */
  suspended?: boolean;
  /** An optional queue owner retains this item's encoder beyond visibility. */
  transcodeSession?: PlayerTranscodeSession;
  initialTimestamp?: number;
  autoplay?: boolean;
  /**
   * Mirrors the global `interface.autostartVideo` config. When false,
   * the player loads the scene paused regardless of `autoplay`, the
   * stored resume-time, or a deep-link `?t=`. Cross-source-change
   * continuity is preserved by `handleCanPlay` in
   * `use-scene-player-sources.tsx` — if the user was already playing
   * when they swap quality, playback resumes after the in-place src
   * swap even with this off.
   */
  autostartEnabled: boolean;
  permitLoop?: boolean;
  maxLoopDuration?: number;
  onEnded?: () => void;
  onNext?: () => void;
  /**
   * Playback-initiated advance: the video ended, or a clip boundary reached
   * with auto-advance on. Falls back to `onNext`. A lightbox uses it to skip
   * scenes without a file; a manual next still lands on them.
   */
  onAutoAdvance?: () => void;
  /** Reported while the scene has no playable file; the parent may move on. */
  onNoFile?: () => void;
  onPrevious?: () => void;
  sendSetTimestamp?: (setter: (t: number) => void) => void;
  /**
   * Mirror of `sendSetTimestamp` for read access — hands the parent a
   * getter that returns the current playhead in seconds (or `undefined`
   * when the store hasn't initialised). Used by the actions menu's
   * "thumbnail from current position" command.
   */
  sendGetCurrentTime?: (getter: () => number | undefined) => void;
  /**
   * Hands the parent a function that pauses the underlying store. Used by
   * lightbox slide content to pause playback when the user opens a link in
   * a new tab — our tab loses focus and continuing to play would be
   * confusing.
   */
  sendPause?: (pauser: () => void) => void;
  className?: string;
  disableSeekArrows?: boolean;
  /**
   * Media preload strategy, forwarded to the underlying `<video preload>`.
   * Defaults to `"metadata"`; pass `"auto"` when the player is mounted inside
   * an animating container that shouldn't stall on network activity.
   */
  preload?: "none" | "metadata" | "auto";
  fill?: boolean;
  /**
   * When set, replaces the player's built-in fullscreen logic. On
   * hover-capable devices the in-bar fullscreen button is hidden (the
   * assumption is that an external surface — e.g. the lightbox toolbar
   * — provides its own affordance there). Touch devices keep the
   * in-bar button so users aren't stuck hunting for the YARL toolbar's
   * 16px icon. The `f` hotkey calls this instead. Used by
   * `SceneLightbox` so fullscreen captures the entire slide UI (title,
   * swipe gestures, toolbar) rather than just the video element.
   *
   * Return `false` from the override to fall back to the player's
   * native fullscreen path — used when the external surface's fullscreen
   * is unavailable (e.g. YARL's Fullscreen plugin is disabled on iOS
   * Safari pre-16.4). Any other return — including `void` — counts as
   * handled.
   */
  onToggleFullscreenOverride?: () => boolean | undefined;
  /** Optional dismissal action for a mobile lightbox player. */
  onClose?: () => void;
  /**
   * Controlled loop toggle. When both are provided, the parent owns the
   * loop state — used by `SceneLightbox` so the user's toggle persists
   * across closing and reopening the viewer.
   * When omitted, the player manages loop state internally and seeds it
   * from the auto-detected short-clip default.
   */
  loopEnabled?: boolean;
  onLoopToggle?: () => void;
  /**
   * Enables the always-mounted video transform layer's pinch / trackpad-pinch /
   * drag-when-zoomed gestures. Controls and other overlays stay fixed while
   * only the video frame scales. Keeping the layer mounted when this is false
   * prevents viewer-mode transitions from reparenting the `<video>` element.
   */
  enablePinchZoom?: boolean;
  /** Optional scene-detail focus viewer affordance shown over the video. */
  onToggleViewer?: () => void;
  /** Whether the scene-detail focus viewer is currently active. */
  viewerOpen?: boolean;
  /** Focus-restoration ref for the scene-detail viewer trigger. */
  viewerButtonRef?: React.Ref<HTMLButtonElement>;
  /**
   * Fired whenever the videojs/react store's `controlsVisible` flag
   * flips. Lets surrounding chrome (e.g. the scene-lightbox overlay
   * with title and performer badges) fade in lockstep with the player's
   * own control bar so a single user-active gesture reveals or hides
   * everything.
   */
  onControlsVisibilityChange?: (visible: boolean) => void;
  /**
   * Extra content rendered inside `Container` above the controls
   * overlay (e.g. the lightbox title / o-counter chrome). Rendering here
   * — rather than as a DOM sibling positioned over the player — keeps
   * the cursor "inside" the player when hovering interactive overlay
   * elements, so videojs/react's `mouseleave`-driven inactivity timer
   * doesn't immediately hide the controls. Pointer events from
   * `pointer-events-auto` descendants bubble to the container, keeping
   * `userActive` alive on hover.
   */
  topOverlay?: React.ReactNode;
  /**
   * Restrict the player's UI to a [start, end] window in scene time. When
   * set, the player presents the range as if it were the entire video:
   *   - The position slider, time display, and skip-step bounds use
   *     `(end - start)` as the effective duration; current time renders
   *     as `sceneTime - start`.
   *   - User seeks (slider, skip-arrow buttons) input clip-relative time;
   *     the parent's underlying `handleSeek` is still invoked in scene
   *     time, so resume / source-switch bookkeeping is unaffected.
   *   - When the playhead reaches `end`, the player either seeks back to
   *     `start` (if `loopEnabled`) or calls `onNext` (if auto-advance is
   *     on). Full scenes and clips share the same in-place loop restart.
   *   - Other markers on the scene are hidden from the timeline; the
   *     lightbox slide is focused on the one marker that owns the clip.
   *
   * Used by the marker lightbox so each marker reads as a standalone
   * clip rather than a position inside a longer scene.
   */
  clipRange?: { start: number; end: number };
  /**
   * Override for the poster image shown above the `<video>` until playback
   * starts. Defaults to `scene.paths.screenshot`. The marker lightbox
   * passes the active marker's `screenshot` here so the load-time placeholder
   * matches the clip the user is about to see, not the scene's cover frame.
   */
  posterSrc?: string;
  posterImage?: PreviewImageData | null;
  /**
   * When set, two draggable handles render on the position slider for
   * editing a marker's start / end. Drags update the bounds via
   * `onChange` (in scene time); playback is unaffected. Set
   * `start`/`end` to `null` to suppress the corresponding handle (e.g.
   * when the marker has no end yet). Used by the scene detail page's
   * marker editor.
   */
  clipBoundsEdit?: ClipBoundsEdit;
  /** Whether to proactively prepare background keyframe scrub stills while
   *  playing. Disable in channel-surfing surfaces like TV where users rarely
   *  scrub individual items. Defaults to true. */
  backgroundScrubPrepare?: boolean;
}

export type { ClipBoundsEdit };

// ── Store bridge ──────────────────────────────────────────────────────────────
// Parent component owns business logic (handleSeek, handleSourceChange) that
// needs to read store state and call actions. The store is only accessible
// from descendants of Player.Player via `Player.usePlayer()`, so this tiny
// child captures it into a ref the parent can read synchronously.

function StoreBridge({
  storeRef,
}: {
  storeRef: React.MutableRefObject<VideoPlayerStore | null>;
}) {
  const store = Player.usePlayer();
  useEffect(() => {
    storeRef.current = store;
    return () => {
      if (storeRef.current === store) storeRef.current = null;
    };
  }, [store, storeRef]);
  return null;
}

// Captures the live HlsJsAdapter (whose engine is null for direct files)
// into a ref so handlers in
// `useScenePlayerSources` can reach hls.js's `Hls` instance via
// `media.engine`. Used by the in-place out-of-buffer seek path:
// `flushAndRestartAt` calls `engine.stopLoad()` +
// `BUFFER_FLUSHING` trigger + `engine.startLoad(target)` to reset
// hls.js's segment scheduler WITHOUT tearing down the MediaSource —
// keeps the `<video>` element's last decoded frame on screen during
// the catch-up window (critical for iOS native fullscreen where our
// canvas overlay isn't visible).
function MediaBridge({
  mediaRef,
  sourceKey,
}: {
  mediaRef: React.MutableRefObject<unknown>;
  sourceKey: string | undefined;
}) {
  const media = Player.useMedia();
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach fatal HLS error recovery when sourceKey changes
  useEffect(() => {
    mediaRef.current = media;
    const engine = getHlsEngine(media);
    let networkRecovered = false;
    let mediaRecovered = false;
    const onHlsError = (
      _event: string,
      data: { fatal?: boolean; type?: string },
    ) => {
      if (!data?.fatal || !engine) return;
      if (data.type === "networkError" && !networkRecovered) {
        networkRecovered = true;
        engine.startLoad();
      } else if (
        data.type === "mediaError" &&
        !mediaRecovered &&
        engine.recoverMediaError
      ) {
        mediaRecovered = true;
        engine.recoverMediaError();
      }
    };
    engine?.on?.("hlsError", onHlsError);
    return () => {
      engine?.off?.("hlsError", onHlsError);
      if (mediaRef.current === media) mediaRef.current = null;
    };
  }, [media, mediaRef, sourceKey]);
  return null;
}

// ── Component ─────────────────────────────────────────────────────────────────

export const ScenePlayer: React.FC<ScenePlayerProps> = ({
  castingAllowed = true,
  activityScope,
  qualityPreference,
  nativeFullscreenAllowed = true,
  initiallyMuted = false,
  controls = "standard",
  completionMode,
  onCompletionModeChange,
  scene,
  playbackKey: playbackKeyProp,
  suspended = false,
  transcodeSession,
  initialTimestamp,
  autoplay = false,
  autostartEnabled,
  permitLoop = true,
  maxLoopDuration = 0,
  onEnded,
  onNext,
  onAutoAdvance,
  onNoFile,
  onPrevious,
  sendSetTimestamp,
  sendGetCurrentTime,
  sendPause,
  className,
  disableSeekArrows,
  preload = "metadata",
  fill,
  onToggleFullscreenOverride,
  onClose,
  loopEnabled: loopEnabledProp,
  onLoopToggle: onLoopToggleProp,
  enablePinchZoom = false,
  onToggleViewer,
  viewerOpen = false,
  viewerButtonRef,
  onControlsVisibilityChange,
  topOverlay,
  clipRange,
  posterSrc,
  posterImage,
  clipBoundsEdit,
  backgroundScrubPrepare = true,
}) => {
  const ActivityEffects = useContext(SceneActivityEffectsContext);
  const playbackKey = playbackKeyProp ?? scene.id;
  const playbackRateRef = useRef(1);
  const stoppedAtEndRef = useRef(false);
  const endedHandledRef = useRef(false);
  // Store handle captured by <StoreBridge> below — lets callbacks read
  // paused/currentTime/playbackRate and call play/pause/seek without being
  // descendants of Player.Player themselves.
  const storeRef = useRef<VideoPlayerStore | null>(null);

  // Media handle captured by <MediaBridge> — gives
  // `useScenePlayerSources` a route to the live hls.js `Hls` instance
  // (via `media.engine`) for the in-place out-of-buffer seek path.
  const mediaRef = useRef<unknown>(null);

  // Outer wrapper used as the fullscreen target. Fullscreening this
  // element (rather than Container) keeps the scope wide enough
  // that the controls bar and any overlays stay onscreen.
  const fullscreenContainerRef = useRef<HTMLDivElement>(null);

  // Pinch / wheel / double-tap zoom transform. Owned at this level so
  // it persists across source changes, including direct/HLS engine swaps.
  const [zoomTransform, setZoomTransform] =
    useState<ZoomTransform>(IDENTITY_TRANSFORM);
  useEffect(() => {
    if (!enablePinchZoom) setZoomTransform(IDENTITY_TRANSFORM);
  }, [enablePinchZoom]);
  const effectiveZoomTransform = enablePinchZoom
    ? zoomTransform
    : IDENTITY_TRANSFORM;

  // Shared cancel hooks between `VideoFrameZoom`'s gesture recognizers and
  // `PlayerControls`'s tap-style timers on the coarse-pointer overlay.
  // PlayerControls populates each ref with a cancel function; VideoFrameZoom
  // invokes `handleZoomActiveGesture` once per recognized gesture (double-tap,
  // pinch start, or pan-active) so those tap-style timers don't accidentally
  // fire mid-gesture (a double-tap-zoom flashing controls, or a long-press
  // 2× kicking in while the user was actually starting to pan).
  const cancelPendingTapToggleRef = useRef<(() => void) | null>(null);
  const cancelPendingHoldRef = useRef<(() => void) | null>(null);
  const [zoomGestureListeners] = useState(() => new Set<() => void>());
  const subscribeToZoomGesture = useCallback(
    (cancel: () => void) => {
      zoomGestureListeners.add(cancel);
      return () => {
        zoomGestureListeners.delete(cancel);
      };
    },
    [zoomGestureListeners],
  );
  const temporarySpeedActiveRef = useRef(false);
  const [temporaryPlaybackRate, setTemporaryPlaybackRate] = useState<
    number | null
  >(null);
  const handleZoomActiveGesture = useCallback(() => {
    cancelPendingTapToggleRef.current?.();
    cancelPendingHoldRef.current?.();
    for (const cancel of zoomGestureListeners) cancel();
  }, [zoomGestureListeners]);
  const handleTemporaryPlaybackRateChange = useCallback(
    (rate: number | null) => {
      temporarySpeedActiveRef.current = rate != null;
      setTemporaryPlaybackRate(rate);
    },
    [],
  );
  const isTemporarySpeedActive = useCallback(
    () => temporarySpeedActiveRef.current,
    [],
  );

  const file = scene.files[0];
  const hasFile = scene.files.length > 0;
  // A scene without a file never fires `ended`. Report it so a lightbox can
  // advance past it; the parent decides whether this arrival should skip.
  const fileless = hasFile ? undefined : scene.id;
  useEffect(() => {
    if (fileless !== undefined && !suspended) onNoFile?.();
  }, [fileless, suspended, onNoFile]);
  const fileDuration = file?.duration ?? undefined;
  const sourceResolution = useMemo(
    () =>
      file && file.width > 0 && file.height > 0
        ? resolutionLabel(file.width, file.height)
        : undefined,
    [file],
  );
  // Mobile (non-fill) uses the file's intrinsic aspect-ratio so the
  // inline player matches the video shape — portrait videos no longer
  // pillarbox inside a 16:9 frame, and wide landscapes (e.g. 21:9) no
  // longer letterbox. Desktop ignores it because `lg:h-full lg:w-full`
  // sets both axes explicitly.
  const videoAspect =
    file && file.width > 0 && file.height > 0
      ? `${file.width} / ${file.height}`
      : undefined;
  const canDecodeSnapshot = useCodecsDecodableInMp4(
    file?.video_codec,
    file?.audio_codec,
  );
  const canDecodeVideoSnapshot = useVideoCodecDecodableInMp4(file?.video_codec);
  const canDecodeDirect = canDecodeDirectVideo(file?.video_codec);
  const [decodeSnapshot, setDecodeSnapshot] = useState({
    sceneId: scene.id,
    playbackKey,
    canDecode: canDecodeSnapshot,
    canDecodeVideo: canDecodeVideoSnapshot,
  });
  if (
    decodeSnapshot.sceneId !== scene.id ||
    decodeSnapshot.playbackKey !== playbackKey
  ) {
    setDecodeSnapshot({
      sceneId: scene.id,
      playbackKey,
      canDecode: canDecodeSnapshot,
      canDecodeVideo: canDecodeVideoSnapshot,
    });
  }
  const { canDecode, canDecodeVideo } = decodeSnapshot;

  // Auto-detected: true for short clips that should loop by default. The
  // user-controllable `loopEnabled` state below seeds itself from this
  // value on each scene mount; thereafter the user's toggle in the
  // settings menu drives the player's completion behavior.
  const looping = useMemo(
    () =>
      !!fileDuration &&
      permitLoop &&
      maxLoopDuration > 0 &&
      fileDuration < maxLoopDuration,
    [fileDuration, permitLoop, maxLoopDuration],
  );

  // Loop preference. Uncontrolled by default — internal state seeds from
  // the auto-detected short-clip `looping` value and resets on scene
  // change via playbackKey. When the
  // parent supplies `loopEnabled` + `onLoopToggle` (lightbox), the parent
  // owns the value so it persists across opening sessions.
  const isLoopControlled = loopEnabledProp !== undefined;
  const [internalLoopEnabled, setInternalLoopEnabled] = useState(looping);
  const loopEnabled =
    completionMode !== undefined
      ? completionMode === "loop"
      : isLoopControlled
        ? loopEnabledProp
        : internalLoopEnabled;
  const setLoopEnabled = useCallback(
    (value: boolean) => {
      if (isLoopControlled) {
        // Parent owns a simple toggle — only call when flipping is needed.
        if (value !== loopEnabledProp) onLoopToggleProp?.();
      } else {
        setInternalLoopEnabled(value);
      }
    },
    [isLoopControlled, loopEnabledProp, onLoopToggleProp],
  );

  // Session-wide auto-advance preference. Persisted to localStorage so
  // the choice carries across scenes / page loads. Only takes effect when
  // `onNext` is wired up by the parent (i.e. inside the lightbox); on the
  // standalone scene page there's no "next" so the playback-mode cycle
  // skips this state entirely.
  const [autoAdvanceEnabled, setAutoAdvanceEnabled] = useState(() => {
    try {
      return localStorage.getItem(AUTO_ADVANCE_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const setAutoAdvancePersisted = useCallback((value: boolean) => {
    setAutoAdvanceEnabled(value);
    try {
      localStorage.setItem(AUTO_ADVANCE_STORAGE_KEY, String(value));
    } catch {
      /* localStorage unavailable */
    }
  }, []);

  // Tri-state playback mode: normal → advance → loop → normal. Auto-advance
  // leads the cycle since users typically want to chain through a marker /
  // scene feed, and loop is the "stay here" exception. `advance` is only
  // available when `onNext` is wired up; otherwise the cycle collapses to
  // normal ↔ loop and the persisted auto-advance preference is treated as
  // off (the standalone scene-detail page should never present an
  // advance affordance even when the lightbox previously left auto-
  // advance turned on). Loop and auto-advance are mutually exclusive —
  // toggling into one always clears the other.
  const canAdvance = !!onNext;
  const autoAdvance =
    completionMode !== undefined
      ? completionMode === "advance"
      : autoAdvanceEnabled;
  const advanceActive = canAdvance && autoAdvance;
  const playbackMode: "normal" | "loop" | "advance" = loopEnabled
    ? "loop"
    : advanceActive
      ? "advance"
      : "normal";
  const handleCyclePlaybackMode = useCallback(() => {
    const current: "normal" | "loop" | "advance" = loopEnabled
      ? "loop"
      : advanceActive
        ? "advance"
        : "normal";
    let next: "normal" | "loop" | "advance";
    if (current === "normal") next = canAdvance ? "advance" : "loop";
    else if (current === "advance") next = "loop";
    else next = "normal";
    if (completionMode !== undefined) {
      onCompletionModeChange?.(next);
      return;
    }
    setLoopEnabled(next === "loop");
    // Only mutate the persisted auto-advance flag in contexts that
    // support advance — otherwise cycling through `loop` on the scene-
    // detail page would silently wipe the lightbox's preference.
    if (canAdvance && (next === "advance") !== autoAdvanceEnabled) {
      setAutoAdvancePersisted(next === "advance");
    }
  }, [
    completionMode,
    onCompletionModeChange,
    loopEnabled,
    advanceActive,
    autoAdvanceEnabled,
    canAdvance,
    setLoopEnabled,
    setAutoAdvancePersisted,
  ]);

  // Wraps the parent's `onEnded` so auto-advance can intercept. When the
  // user has enabled auto-advance and a `onNext` callback is available,
  // advance instead of firing the generic ended hook (the lightbox uses
  // `onNext` to swipe to the next slide; firing both would double-fire
  // any analytics tied to the ended event).
  const handleEnded = useCallback(() => {
    if (endedHandledRef.current) return;
    endedHandledRef.current = true;
    if (autoAdvance && onNext) {
      (onAutoAdvance ?? onNext)();
      return;
    }
    onEnded?.();
  }, [autoAdvance, onNext, onAutoAdvance, onEnded]);

  const captions = useMemo(() => {
    const captionBasePath = scene.paths.caption;
    if (!captionBasePath) return [];
    return (scene.captions ?? []).map((caption) => {
      const { language_code: lang, caption_type: type } = caption;
      const label =
        (languageMap.get(lang) ?? lang) + (type ? ` (${type})` : "");
      return {
        kind: "captions" as const,
        src: `${captionBasePath}?lang=${lang}&type=${type}`,
        srclang: lang,
        label,
      };
    });
  }, [scene.captions, scene.paths.caption]);

  const markers = useMemo<IMarker[]>(
    () =>
      scene.scene_markers.map((m) => ({
        title: m.title,
        seconds: m.seconds,
        end_seconds: m.end_seconds ?? null,
        primaryTag: { name: m.primary_tag?.name ?? "" },
      })),
    [scene.scene_markers],
  );

  const [lastPlaybackKey, setLastPlaybackKey] = useState(playbackKey);
  const [hasEverStarted, setHasEverStarted] = useState(false);
  if (lastPlaybackKey !== playbackKey) {
    setLastPlaybackKey(playbackKey);
    setHasEverStarted(false);
    setZoomTransform(IDENTITY_TRANSFORM);
    setInternalLoopEnabled(looping);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: These latches belong to a playback selection, including its loading gap.
  useLayoutEffect(() => {
    stoppedAtEndRef.current = false;
    endedHandledRef.current = false;
  }, [playbackKey, suspended]);

  // Page-level autoplay gate. Stamps `wasPaused` on the initial
  // pending-resume so a deep-link `?t=` doesn't autoplay when the user
  // has the global autostart toggle off.
  const allowAutoplay =
    autostartEnabled ||
    (completionMode === undefined && autoAdvance && !!onNext);

  const {
    sources,
    activeSource,
    finalSrc,
    startPosition,
    offsetStart,
    initialResume,
    reloading,
    loadFailed,
    ready: sourceReady,
    scrubSource,
    scrubKeyframes,
    scrubActive,
    scrubChannel,
    scrubPendingStore,
    handleScrubReady,
    handleScrubFailure,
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
  } = useScenePlayerSources({
    transcodeSession,
    qualityPreference,
    nativeFullscreenAllowed,
    scene,
    autoplay,
    playbackKey,
    suspended,
    playbackRateRef,
    initialTimestamp,
    canDecode,
    canDecodeVideo,
    canDecodeDirect,
    frameRate: file?.frame_rate ?? undefined,
    fileDuration,
    fileWidth: file?.width ?? undefined,
    fileHeight: file?.height ?? undefined,
    sourceRevision: file?.updated_at,
    rootRef: fullscreenContainerRef,
    storeRef,
    mediaRef,
    allowAutoplay,
    clipRange,
  });

  usePlayerLoop({
    enabled: loopEnabled && sourceReady && !suspended,
    rootRef: fullscreenContainerRef,
    source: finalSrc,
    start: clipRange?.start ?? 0,
    end: clipRange?.end,
    offsetStart,
    frameRate: file?.frame_rate ?? undefined,
    onLoop: handleLoop,
  });

  // Hand the parent `handleRestart` (seek + play) rather than `handleSeek`
  // (seek only). Only consumer is the marker-tab "jump to marker" — user
  // expects playback to start at the marker. Direct-seek path runs
  // `seek + play` synchronously in the click handler so iOS keeps the
  // gesture context; remount path sets `wasPaused: false` so the autoplay
  // recovery in `handleCanPlay` engages once the new playlist is ready.
  useEffect(() => {
    if (!sendSetTimestamp) return;
    sendSetTimestamp(handleRestart);
  }, [sendSetTimestamp, handleRestart]);

  useEffect(() => {
    if (!sendGetCurrentTime) return;
    sendGetCurrentTime(() => {
      const store = storeRef.current;
      if (!store) return undefined;
      // Frame capture and marker bounds need the playhead at the click, while
      // the reactive store can still contain an earlier timeupdate sample.
      const video = fullscreenContainerRef.current?.querySelector("video");
      return offsetStart + (video?.currentTime ?? store.state.currentTime);
    });
  }, [sendGetCurrentTime, offsetStart]);

  // Force-abort the <video>'s network activity on unmount. Rapid lightbox
  // swipes otherwise queue stale fetches behind Chrome's per-host
  // connection pool (default 6) and saturate the backend transcoder, so
  // the next scene's metadata request stalls. `pause()` + clear `src` +
  // `load()` cancels in-flight requests before React detaches the node.
  useEffect(() => {
    const root = fullscreenContainerRef.current;
    return () => {
      const video = root?.querySelector("video");
      if (video instanceof HTMLVideoElement) {
        try {
          video.pause();
          video.removeAttribute("src");
          video.load();
        } catch {
          /* ignore — element already torn down */
        }
      }
    };
  }, []);

  const handleStarted = useCallback(() => setHasEverStarted(true), []);

  // Latched true between the clip-end auto-stop and the next "fresh
  // playthrough" trigger (user-initiated play after the stop, or a manual
  // scrub back into the clip range). Lives at this layer — not inside
  // PlaybackRangeEffect — because the user-initiated-play side of the
  // replay needs to run *inside* the play button's click handler so it
  // can issue `seek()` + `play()` synchronously in the user's gesture
  // context. Doing the seek across an `await` (or even waiting for React
  // to re-render the new `paused: false` state) loses Safari's gesture
  // permission and the programmatic `play()` gets blocked, leaving the
  // user with a "click play twice" experience. See `handleTogglePaused`
  // below for the synchronous replay path. Both this latch and the explicit
  // user-playback intent reset at the playbackKey boundary above.
  const handleClipStop = useCallback(() => {
    if (!clipRange) return;
    stoppedAtEndRef.current = true;
    const s = storeRef.current;
    if (!s) return;
    s.pause();
    // Pin the playhead exactly at `clipRange.end` so the timeline displays
    // the marker as finished. This automatic stop does not need the visual
    // feedback or source recovery used by user-initiated seeking.
    void s.seek(Math.max(0, clipRange.end - offsetStart));
  }, [clipRange, offsetStart]);
  const handleClipResume = useCallback(() => {
    stoppedAtEndRef.current = false;
  }, []);
  const handlePause = useCallback(() => {
    // A pending source load must retain an explicit pause command.
    setPendingPaused(true);
    storeRef.current?.pause();
  }, [setPendingPaused]);
  useEffect(() => {
    sendPause?.(handlePause);
  }, [sendPause, handlePause]);
  const handlePlay = useCallback(() => {
    const store = storeRef.current;
    if (!store) return;
    setPendingPaused(false);
    // Replay is a new playthrough. Keep its seek and play in the original
    // gesture, including sources trimmed past the start of a marker/scene.
    if (clipRange && stoppedAtEndRef.current) {
      stoppedAtEndRef.current = false;
      handleRestart(clipRange.start);
      return;
    }
    if (!clipRange && store.state.ended) {
      endedHandledRef.current = false;
      handleRestart(0);
      return;
    }
    // A subsequent pause/seek can cancel play before its promise settles.
    void store.play().catch(() => {});
  }, [clipRange, handleRestart, setPendingPaused]);
  const handleTogglePaused = useCallback(() => {
    const store = storeRef.current;
    if (!store) return;
    // Native intent updates synchronously; another tap may precede the
    // store's queued pause event. Remote targets retain store ownership.
    const video = fullscreenContainerRef.current?.querySelector("video");
    const paused =
      store.state.remotePlaybackState === "disconnected" &&
      video instanceof HTMLVideoElement
        ? video.paused
        : store.state.paused;
    if (paused) handlePlay();
    else handlePause();
  }, [handlePause, handlePlay]);

  // Initial-load autoplay covers three triggers: caller-driven autoplay,
  // a resume-time on the scene, and a deep-link `?t=` timestamp. All
  // three are gated on `autostartEnabled` (the global "Auto-start video"
  // config), unless the lightbox auto-advance toggle is on — auto-advance
  // is an explicit per-session opt-in for continuous playback, so it
  // overrides the global setting and keeps the next slide playing after
  // a swipe. Gated on `!!onNext` so the override only takes effect in
  // contexts that actually have a next-scene callback (i.e. the
  // lightbox); the standalone detail page never gets it.
  //
  // The cross-source-change continuity path is handled by
  // `handleCanPlay` in `use-scene-player-sources.tsx`: when the
  // captured pending-resume's `wasPaused === false`, it explicitly
  // calls `s.play()` after the in-place src swap. No
  // `<video autoplay>`-attribute hack needed.
  const initialAutoplayIntent =
    autoplay || initialResume.offset > 0 || (initialResume.seekTo ?? 0) > 0;
  const autoAdvanceOverride =
    completionMode === undefined && autoAdvance && !!onNext;
  const effectiveAutoPlay =
    !suspended &&
    (autostartEnabled || autoAdvanceOverride) &&
    initialAutoplayIntent;

  const handleUserPlaybackGesture = useCallback(() => {
    setPendingPaused(false);
  }, [setPendingPaused]);

  // Memoized so the array reference is stable when only an unrelated state
  // change re-renders ScenePlayer — keeps `SceneVideo`'s shallow equality
  // check passing through such renders.
  const trackElements = useMemo(
    () =>
      captions.map((c) => (
        <track
          key={c.src}
          kind="captions"
          src={c.src}
          srcLang={c.srclang}
          label={c.label}
        />
      )),
    [captions],
  );

  // Clip-display transform. When `clipRange` is set the player UI is
  // shifted so it reads as a clip from 0 → (end - start). The underlying
  // store / source machinery still operates in scene time — only the
  // values handed to `PlayerControls` are translated, and user seeks are
  // un-translated on the way back into `handleSeek`. See the prop
  // docstring above for the full behaviour summary.
  const clipStart = clipRange?.start ?? 0;
  const effectiveFileDuration = clipRange
    ? clipRange.end - clipRange.start
    : fileDuration;
  const effectiveOffsetStart = offsetStart - clipStart;
  const effectiveSeekDisplayTarget =
    seekDisplayTarget != null ? seekDisplayTarget - clipStart : null;
  const handleClipSeek = useCallback(
    (clipTime: number) => handleSeek(clipTime + clipStart),
    [handleSeek, clipStart],
  );
  const effectiveOnSeek = clipRange ? handleClipSeek : handleSeek;
  const handleClipSeekPreview = useCallback(
    (clipTime: number | null) =>
      handleSeekPreview(clipTime === null ? null : clipTime + clipStart),
    [handleSeekPreview, clipStart],
  );
  // Hide the scene's other markers in clip mode — the slide is dedicated
  // to one marker, and other markers' tick-positions have no meaning on a
  // timeline that no longer represents the whole scene.
  const effectiveMarkers = clipRange ? [] : markers;

  const mediaMetadata = useMemo<MediaMetadataInit>(
    () => ({
      title: objectTitle(scene),
      artist: scene.performers.map((performer) => performer.name).join(", "),
      album: scene.studio?.name ?? "",
      artwork:
        (posterSrc ?? scene.paths.screenshot)
          ? [{ src: posterSrc ?? scene.paths.screenshot ?? "" }]
          : [],
    }),
    [scene, posterSrc],
  );

  const handleVideoSeeking = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget.currentTime < event.currentTarget.duration - 0.25)
        endedHandledRef.current = false;
    },
    [],
  );

  const handleVideoLoopEnded = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget.ended) handleLoop(0);
    },
    [handleLoop],
  );

  const handleVideoRateChange = useCallback(
    (event: React.SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      playbackRateRef.current = video.playbackRate;
      // load() resets playbackRate to defaultPlaybackRate. Keep the native
      // default in sync, including a held 2× gesture spanning auto-advance.
      if (video.defaultPlaybackRate !== video.playbackRate) {
        video.defaultPlaybackRate = video.playbackRate;
      }
    },
    [],
  );

  const mediaElement = (
    <SceneVideo
      data-playback-video
      src={finalSrc}
      startPosition={startPosition}
      sourceType={activeSource?.type}
      autoPlay={effectiveAutoPlay}
      muted={initiallyMuted || undefined}
      onSeeking={handleVideoSeeking}
      playsInline
      disableRemotePlayback={!castingAllowed || finalSrc?.startsWith("blob:")}
      preload={preload}
      // PlaybackRangeEffect owns clip completion, including native EOF.
      // Handling both here would advance twice when a clip ends at EOF.
      // Explicitly restart full scenes too: WebKit's native loop can stick
      // on the first frame of a Direct file after seeking back to zero.
      onEnded={
        sourceReady && !clipRange
          ? loopEnabled
            ? handleVideoLoopEnded
            : handleEnded
          : undefined
      }
      // Observe native failures before the media adapter processes the event.
      onErrorCapture={handleMediaError}
      onLoadedMetadata={handleLoadedMetadata}
      onRateChange={handleVideoRateChange}
      className="size-full"
    >
      {trackElements}
    </SceneVideo>
  );

  return (
    <div
      ref={fullscreenContainerRef}
      className={cn(
        "relative w-full bg-black overflow-hidden",
        fill ? "h-full" : "lg:h-full",
        className,
      )}
      data-scene-player
      data-playback-key={playbackKey}
      data-playback-ready={sourceReady}
      inert={suspended}
      aria-hidden={suspended || undefined}
      data-fill={fill ? "" : undefined}
    >
      <div
        className={cn(
          // `isolate` (CSS `isolation: isolate`) makes this div a new
          // stacking context, so the z-index values below — canvas (5),
          // dim (6), spinner (7), and PlayerControls' bottom bar (10) —
          // resolve against each other instead of escaping to whatever
          // ancestor context happens to exist. Without this, the canvas
          // would race with sibling UI elsewhere on the page.
          "relative w-full vjs-player-container isolate",
          fill
            ? "h-full"
            : cn(
                // Fall back to 16:9 only when we don't know the file's
                // dimensions yet; otherwise the inline `aspectRatio`
                // style below wins.
                !videoAspect && "aspect-video",
                "lg:aspect-auto lg:h-full lg:w-full lg:max-w-none lg:mx-0",
              ),
        )}
        style={!fill && videoAspect ? { aspectRatio: videoAspect } : undefined}
      >
        {/* Source changes and recovery retain the player and native video. */}
        <Player.Player>
          <StoreBridge storeRef={storeRef} />
          <MediaBridge mediaRef={mediaRef} sourceKey={finalSrc} />
          {activityScope?.kind === "online-scene" && ActivityEffects && (
            <ActivityEffects
              Player={Player}
              scope={activityScope}
              duration={fileDuration ?? 0}
              offsetStart={offsetStart}
              source={finalSrc}
              suspended={suspended}
              ready={sourceReady}
            />
          )}
          <PlatformMediaEffects
            Player={Player}
            metadata={mediaMetadata}
            duration={effectiveFileDuration}
            offsetStart={effectiveOffsetStart}
            suspended={suspended}
            seek={effectiveOnSeek}
            play={handlePlay}
            pause={handlePause}
            next={onNext}
            previous={onPrevious}
          />
          {/* Each source load needs its own once-only resume, even though
              the store and native video element remain attached. */}
          <CanPlayEffect
            onCanPlay={handleCanPlay}
            rootRef={fullscreenContainerRef}
            srcKey={finalSrc}
            playbackKey={playbackKey}
          />
          <StartedEffect
            Player={Player}
            onStarted={handleStarted}
            ready={sourceReady}
          />
          {onControlsVisibilityChange && (
            <ControlsVisibilityEffect
              Player={Player}
              onChange={onControlsVisibilityChange}
            />
          )}
          {clipRange && sourceReady && (
            <PlaybackRangeEffect
              Player={Player}
              start={clipRange.start}
              end={clipRange.end}
              offsetStart={offsetStart}
              loopEnabled={loopEnabled}
              onLoop={handleLoop}
              onAdvance={autoAdvance ? (onAutoAdvance ?? onNext) : undefined}
              onStop={handleClipStop}
              onClipResume={handleClipResume}
            />
          )}
          <Container className="absolute inset-0 overflow-hidden">
            <VideoFrameZoom
              enabled={enablePinchZoom}
              transform={effectiveZoomTransform}
              onTransformChange={setZoomTransform}
              onActiveGesture={handleZoomActiveGesture}
              isTemporarySpeedActive={isTemporarySpeedActive}
            >
              {mediaElement}
              {scrubSource && !!fileDuration && (
                <SceneScrubPreview
                  key={`${playbackKey}:${file?.updated_at}`}
                  sceneId={scene.id}
                  source={scrubSource}
                  keyframes={scrubKeyframes}
                  channel={scrubChannel}
                  start={clipRange?.start ?? 0}
                  end={clipRange?.end ?? fileDuration}
                  offset={offsetStart}
                  backgroundPrepare={backgroundScrubPrepare}
                  onFailure={handleScrubFailure}
                  onReady={handleScrubReady}
                />
              )}
            </VideoFrameZoom>

            {/* Also hide while reloading: the dim layer of the
                source-change overlay is partially transparent
                (`bg-black/40`), so without this guard the screenshot
                would read through whenever the frozen frame failed to
                capture (e.g. iOS canvas CORS taint), giving the
                "cover briefly visible" flash the user sees. */}
            <PlayerPoster
              key={playbackKey}
              ready={sourceReady}
              Player={Player}
              src={posterSrc ?? scene.paths.screenshot ?? undefined}
              previewImage={
                posterSrc !== undefined || posterImage !== undefined
                  ? posterImage
                  : scene.preview_image
              }
              hide={reloading || scrubActive}
              minMediaTime={
                clipRange ? Math.max(0, clipRange.start - offsetStart) : 0
              }
            />

            {!hasFile && <PlayerNoFileOverlay />}

            {controls === "standard" && hasFile && (
              <PlayerControls
                hotkeysEnabled={!suspended}
                castingAllowed={castingAllowed}
                Player={Player}
                playbackKey={playbackKey}
                sources={sources}
                activeSource={activeSource}
                onSourceChange={handleSourceChange}
                markers={effectiveMarkers}
                fileDuration={effectiveFileDuration}
                frameRate={file?.frame_rate ?? undefined}
                sourceResolution={sourceResolution}
                offsetStart={effectiveOffsetStart}
                onSeek={effectiveOnSeek}
                onSeekPreview={handleClipSeekPreview}
                previewPendingStore={scrubPendingStore}
                onSeekBy={handleSeekBy}
                onPause={handlePause}
                disableSeekArrows={disableSeekArrows}
                hasEverStarted={hasEverStarted}
                reloading={reloading}
                seekDisplayTarget={effectiveSeekDisplayTarget}
                fullscreenContainerRef={fullscreenContainerRef}
                playbackMode={playbackMode}
                canAdvance={canAdvance}
                onCyclePlaybackMode={handleCyclePlaybackMode}
                onTogglePaused={handleTogglePaused}
                onUserPlaybackGesture={handleUserPlaybackGesture}
                onToggleFullscreenOverride={onToggleFullscreenOverride}
                onClose={onClose}
                onToggleViewer={onToggleViewer}
                viewerOpen={viewerOpen}
                viewerButtonRef={viewerButtonRef}
                clipBoundsEdit={clipBoundsEdit}
                cancelPendingTapToggleRef={cancelPendingTapToggleRef}
                cancelPendingHoldRef={cancelPendingHoldRef}
                onTemporaryPlaybackRateChange={
                  handleTemporaryPlaybackRateChange
                }
              />
            )}

            <ScenePlayerControlsProvider
              Player={Player}
              reloading={reloading}
              seekDisplayTarget={seekDisplayTarget}
              offsetStart={offsetStart}
              duration={fileDuration ?? 0}
              range={clipRange}
              ready={sourceReady && !suspended}
              zoomed={effectiveZoomTransform.scale > 1}
              rootRef={fullscreenContainerRef}
              sources={sources}
              activeSource={activeSource}
              seek={handleSeek}
              previewSeek={handleSeekPreview}
              previewPendingStore={scrubPendingStore}
              seekBy={handleSeekBy}
              play={handlePlay}
              pause={handlePause}
              togglePaused={handleTogglePaused}
              selectSource={handleSourceChange}
              resetZoom={() => setZoomTransform(IDENTITY_TRANSFORM)}
              temporaryRateChanged={handleTemporaryPlaybackRateChange}
              subscribeToZoomGesture={subscribeToZoomGesture}
              retry={() =>
                retrySource(
                  offsetStart + (storeRef.current?.state.currentTime ?? 0),
                )
              }
              resetQuality={() => {
                const source = selectScenePlayerSource(
                  sources,
                  qualityPreference,
                  {
                    width: file?.width,
                    height: file?.height,
                  },
                );
                if (source) handleSourceChange(source);
              }}
            >
              {topOverlay}
            </ScenePlayerControlsProvider>
            {temporaryPlaybackRate != null && (
              <Badge
                variant="secondary"
                role="status"
                aria-live="polite"
                className={cn(
                  "pointer-events-none absolute left-1/2 z-20 -translate-x-1/2 gap-1 border-white/15 bg-black/75 px-2.5 py-1 text-white tabular-nums shadow-sm backdrop-blur-sm animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none",
                  fill ? "top-[calc(var(--safe-area-top)+1rem)]" : "top-4",
                )}
              >
                <FastForward className="size-3.5" aria-hidden="true" />
                {temporaryPlaybackRate}×
              </Badge>
            )}
            <ScrubTimingReadout />
          </Container>
          {castingAllowed && !finalSrc?.startsWith("blob:") && <GoogleCast />}
        </Player.Player>

        {/* Freeze-frame canvas masks the engine-detach gap between
            the old MediaSource clearing and the new one decoding its
            first frame. Sits at z-[5], beneath the dim+spinner
            overlay (z-[6]/z-[7]) and the controls bar (z-[10]).
            Lives outside `Player.Player` so it's not affected by
            anything the player root does (and so the canvas's persistent
            backing buffer survives across source swaps). */}
        {freezeFrameCanvas}

        {/* Always-mounted dim + spinner. Conditionally rendering them
            on `reloading` meant the first reload was also the first
            time their compositor layers were created, which on iOS
            Safari can cause a brief compositor restructure flash
            adjacent to the <video>'s layer. Mounting them up-front
            with `translateZ(0)` keeps the layers alive from start;
            opacity-toggle is the visibility flip. */}
        <div
          aria-hidden
          className="absolute inset-0 bg-black/40 pointer-events-none z-[6]"
          style={{
            opacity: reloading ? 1 : 0,
            transform: "translateZ(0)",
            willChange: "opacity",
          }}
        />
        <div
          aria-hidden
          className="absolute inset-0 flex items-center justify-center pointer-events-none z-[7]"
          style={{
            opacity: reloading ? 1 : 0,
            transform: "translateZ(0)",
            willChange: "opacity",
          }}
        >
          <Spinner className="size-12 text-white" />
        </div>
        {controls === "standard" && !activeSource && sources.length > 0 && (
          <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none p-4">
            <Alert className="max-w-xs pointer-events-auto">
              <AlertTitle>
                <FormattedMessage
                  id="errors.playback_quality_unavailable"
                  defaultMessage="Saved quality unavailable"
                />
              </AlertTitle>
              <AlertDescription>
                <FormattedMessage
                  id="errors.playback_quality_unavailable_description"
                  defaultMessage="No compatible source fits your saved resolution ceiling. Use Quality to choose a source."
                />
              </AlertDescription>
            </Alert>
          </div>
        )}
        {loadFailed && (
          <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
            <div
              role="alert"
              className="pointer-events-auto flex max-w-xs flex-col items-center gap-3 rounded-lg bg-black/90 p-4 text-center text-white"
            >
              <FormattedMessage
                id="errors.playback_resume_failed"
                defaultMessage="Playback could not resume. Try again."
              />
              <Button
                variant="secondary"
                className="min-h-11"
                onClick={() =>
                  retrySource(
                    offsetStart + (storeRef.current?.state.currentTime ?? 0),
                  )
                }
              >
                <FormattedMessage id="actions.retry" defaultMessage="Retry" />
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
