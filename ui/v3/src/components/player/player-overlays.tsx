import {
  PreviewImage,
  type PreviewImageData,
} from "@/components/shared/preview-image";
/**
 * Tiny render-null effect components and the poster overlay that
 * `<ScenePlayer>` mounts inside `Player.Player`. Split out of
 * `scene-player.tsx` so the component file is layout + state, not
 * a grab-bag of one-off store subscribers.
 *
 * Each takes the `Player` factory as a prop so the same component can
 * be reused if the parent ever creates more than one `createPlayer(...)`.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { FormattedMessage } from "react-intl";
import type { CreatePlayerResult, VideoPlayerStore } from "@videojs/react";
import { useCommittedRef } from "@/hooks/use-committed-ref";

type PlayerInstance = CreatePlayerResult<VideoPlayerStore>;

// ── No-file message ───────────────────────────────────────────────────────────
// A scene without a playable file keeps the poster behind this message and
// shows no controls. The player root stays mounted so a lightbox can move on.
export function PlayerNoFileOverlay() {
  return (
    <div
      role="status"
      className="absolute inset-0 z-[1] flex items-center justify-center p-4 pointer-events-none"
    >
      <div className="max-w-xs rounded-md bg-black/70 px-4 py-3 text-center text-white">
        <p className="font-medium">
          <FormattedMessage
            id="media_player.no_file"
            defaultMessage="No file"
          />
        </p>
        <p className="mt-1 text-sm text-white/80">
          <FormattedMessage
            id="media_player.no_file_description"
            defaultMessage="This scene has no file to play."
          />
        </p>
      </div>
    </div>
  );
}

// ── Poster overlay ────────────────────────────────────────────────────────────
// Rendered above the <video> until the video has actually reached the
// playhead the caller asked for. Latches once revealed so backward scrubs
// don't bring the poster back. Hidden when the caller signals it should be
// (e.g. during the source-change overlay so the poster doesn't bleed
// through the dim+spinner mask).
//
// `minMediaTime` is the media-element `currentTime` (NOT scene time) that
// must be reached before the poster releases. Defaults to 0 — i.e. just
// wait for `started`. Marker slides pass `clipRange.start - offsetStart`
// so the poster persists through the initial seek into the file: without
// this gate, `started` flips true on the seek itself and the poster
// vanishes before the seek-target frame is decoded, briefly exposing the
// browser's frame 0 (or the loading void) underneath.
//
// Reveal is also gated on `!seeking`: setting `currentTime` in
// `loadedmetadata` flips the store's `currentTime` to the target
// immediately, but Safari keeps the previously-painted frame 0 on
// screen until the seek actually completes (`seeked` fires). Without
// this gate the poster releases on the synchronous time write while
// the underlying paint is still on frame 0, producing a brief flash
// of the scene's first frame in the marker lightbox.

function PlayerPosterRevealWatcher({
  Player,
  minMediaTime,
  ready,
  onReveal,
}: {
  Player: PlayerInstance;
  minMediaTime: number;
  ready: boolean;
  onReveal: () => void;
}) {
  const canReveal = Player.usePlayer(
    (s) => ready && s.started && !s.seeking && s.currentTime >= minMediaTime,
  );
  useEffect(() => {
    if (canReveal) onReveal();
  }, [canReveal, onReveal]);
  return null;
}

export function PlayerPoster({
  Player,
  src,
  previewImage,
  hide,
  minMediaTime = 0,
  ready = true,
}: {
  Player: PlayerInstance;
  src?: string;
  previewImage?: PreviewImageData | null;
  hide: boolean;
  minMediaTime?: number;
  ready?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  if (revealed) return null;
  return (
    <>
      <PlayerPosterRevealWatcher
        Player={Player}
        minMediaTime={minMediaTime}
        ready={ready}
        onReveal={() => setRevealed(true)}
      />
      {(src || previewImage) && !hide && (
        <PreviewImage
          src={src}
          preview={previewImage}
          className="absolute inset-0 w-full h-full object-contain pointer-events-none"
          style={{ zIndex: 0 }}
          alt=""
        />
      )}
    </>
  );
}

// ── Can-play latch ────────────────────────────────────────────────────────────
// Fires `onCanPlay` once per source generation, on the first DOM `canplay`
// event from the underlying `<video>` element. Source changes update
// `srcKey`, which resets the latch and attaches to the current media element.
// Subsequent `canplay` blips during playback (Safari's native
// HLS pipeline drops readiness briefly on seeks while it re-validates
// the new segment range) must NOT re-fire: the consumer's pending-resume
// work is one-shot, and its autoplay-recovery branch would un-pause the
// player after legitimate auto-stops at marker clip boundaries.
//
// We deliberately do NOT consume the player store's `canPlay` flag
// here. `@videojs/core` defines that flag as
// `media.readyState >= HAVE_ENOUGH_DATA` (readyState 4), which is the
// `canplaythrough` event's threshold — not `canplay`'s
// (`HAVE_FUTURE_DATA`, readyState 3). For HLS sources that aren't
// auto-playing yet (the new <video> after a remount, before the
// autoplay-recovery branch runs), browsers typically only buffer up to
// readyState 3; the store's `canPlay` then never flips true and the
// effect never fires. The DOM event itself fires reliably at readyState
// 3, so listening directly is what we want for the "we have enough to
// resume" signal — the autoplay-recovery branch the consumer runs in
// response will then call `play()` and the buffer will fill the rest of
// the way on its own.

export function CanPlayEffect({
  onCanPlay,
  rootRef,
  srcKey,
  playbackKey,
}: {
  onCanPlay: () => void;
  /** Outer fullscreen wrapper. The effect does a `querySelector("video")`
   *  from this root to find the live media element. */
  rootRef: RefObject<HTMLElement | null>;
  /** Optional re-fire key. When supplied, every change resets the
   *  once-per-mount latch and re-attaches the listener — needed by the
   *  stable-`<video>` `ScenePlayer` where source URL changes don't remount
   *  the player root but still need a fresh `canplay` fire
   */
  srcKey?: string;
  playbackKey?: string;
}) {
  const firedRef = useRef(false);
  // The readyState >= 3 fast-path below is safe for a newly attached video.
  // On srcKey-driven re-runs of the same element its readyState
  // still reflects the *previous* source (HlsJsAdapter's source transition
  // and the resulting `emptied` event come a couple of microtasks after
  // the React effect runs), so the fast-path would otherwise
  // fire `onCanPlay` before the new source has even started loading
  // — see the comment block below for the diagnostic trace.
  // Records the srcKey generation the watcher last attached for; `null`
  // means "never attached" (the true first run).
  const attachedForRef = useRef<{
    srcKey?: string;
    playbackKey?: string;
    video: HTMLVideoElement;
  } | null>(null);
  useEffect(() => {
    firedRef.current = false;
    const root = rootRef.current;
    if (!root) return;
    const video = root.querySelector("video");
    if (!(video instanceof HTMLVideoElement)) return;
    const handler = () => {
      if (firedRef.current) return;
      firedRef.current = true;
      onCanPlay();
    };
    // `readyState >= HAVE_FUTURE_DATA` (3) — first-mount race fix:
    // Safari can finish loading a warm-cache HLS playlist before this
    // effect attaches, so we check up-front. Skip a retained element's
    // source-change fast path because readyState may reflect the OLD source.
    const isFirstRun = attachedForRef.current === null;
    const replacedVideo = attachedForRef.current?.video !== video;
    const sameSourceNewPlayback =
      attachedForRef.current?.srcKey === srcKey &&
      attachedForRef.current?.playbackKey !== playbackKey;
    attachedForRef.current = { srcKey, playbackKey, video };
    if (
      (isFirstRun || replacedVideo || sameSourceNewPlayback) &&
      video.readyState >= 3
    ) {
      handler();
      return;
    }
    video.addEventListener("canplay", handler);
    video.addEventListener("loadeddata", handler);
    return () => {
      video.removeEventListener("canplay", handler);
      video.removeEventListener("loadeddata", handler);
    };
  }, [onCanPlay, rootRef, srcKey, playbackKey]);
  return null;
}

// ── Started latch ─────────────────────────────────────────────────────────────
// Fires `onStarted` the first time `started` becomes true. Used to latch a
// `hasEverStarted` flag in the parent without subscribing it to every
// store update itself.

export function StartedEffect({
  Player,
  onStarted,
  ready = true,
}: {
  Player: PlayerInstance;
  onStarted: () => void;
  ready?: boolean;
}) {
  const started = Player.usePlayer((s) => s.started);
  useEffect(() => {
    if (ready && started) onStarted();
  }, [ready, started, onStarted]);
  return null;
}

// ── Controls-visibility relay ─────────────────────────────────────────────────
// Surfaces the videojs/react store's `controlsVisible` flag to the parent so
// surrounding chrome (e.g. the lightbox slide overlay with title /
// performers) can fade in lockstep with the player's own control bar.

export function ControlsVisibilityEffect({
  Player,
  onChange,
}: {
  Player: PlayerInstance;
  onChange: (visible: boolean) => void;
}) {
  const visible = Player.usePlayer((s) => s.controlsVisible);
  useEffect(() => {
    onChange(visible);
  }, [visible, onChange]);
  return null;
}

// ── Playback-range gate ───────────────────────────────────────────────────────
// Watches the player's `currentTime` against a [start, end] window in scene
// time. When the playhead reaches `end` it picks one of three actions in
// order: loop back to `start` (`loopEnabled`), advance to the next slide
// (`onAdvance` provided), or stop — pause the player (`onStop`). The
// "stop" branch is what makes a clip behave like a self-contained video
// when neither loop nor auto-advance is on; without it the underlying
// stream keeps playing past the boundary until the file's natural end.
// `firedRef` debounces against the store's high-frequency `currentTime`
// updates so the boundary action fires once per crossing rather than
// every frame. The store reports media time; we add `offsetStart` to
// land in scene time (matches the rest of the player's seek/onSeek API
// surface).

export function PlaybackRangeEffect({
  Player,
  start,
  end,
  offsetStart,
  loopEnabled,
  onLoop,
  onAdvance,
  onStop,
  onClipResume,
}: {
  Player: PlayerInstance;
  start: number;
  end: number;
  offsetStart: number;
  loopEnabled: boolean;
  /** Restart at `start` through the scene-time source pipeline, retaining
   *  the current media and buffer whenever possible. */
  onLoop: (start: number) => void;
  /** Advance to the next slide / scene. When omitted, reaching `end`
   *  with loop off falls through to `onStop`. */
  onAdvance?: () => void;
  /** Pause playback when the boundary is hit and neither loop nor
   *  advance is configured. The caller typically also seeks the
   *  playhead exactly to `end` so the timeline reads as "finished".
   *  Caller is also responsible for tracking the "stopped at end" state
   *  so the next user-initiated play can synchronously seek back to
   *  `start` inside the gesture handler — see `handleTogglePaused` in
   *  scene-player.tsx. */
  onStop?: () => void;
  /** Fired on every render where the playhead is inside the clip range
   *  (`trueTime < end`). The caller uses this edge to clear any
   *  "stopped at end" latch they're keeping — a manual scrub back into
   *  the range counts as the start of a fresh playthrough. Idempotent;
   *  may fire repeatedly. */
  onClipResume?: () => void;
}) {
  const store = Player.usePlayer();
  const latest = useCommittedRef({
    start,
    end,
    offsetStart,
    loopEnabled,
    onLoop,
    onAdvance,
    onStop,
    onClipResume,
  });
  const firedRef = useRef(false);
  const insideRef = useRef(false);
  const checkRef = useRef<() => void>(() => {});
  useEffect(() => {
    const check = () => {
      const options = latest.current;
      const state = store.state;
      const trueTime = options.offsetStart + state.currentTime;
      // Encoded clip duration may end just before the requested boundary.
      // This effect is the sole completion owner for both that EOF and an
      // in-file marker boundary, so a final timeupdate + ended advances once.
      if (!state.ended && trueTime < options.end) {
        firedRef.current = false;
        if (!insideRef.current) {
          insideRef.current = true;
          options.onClipResume?.();
        }
        return;
      }
      insideRef.current = false;
      if (firedRef.current) return;
      firedRef.current = true;
      if (options.loopEnabled) {
        options.onLoop(options.start);
      } else if (options.onAdvance) {
        options.onAdvance();
      } else {
        options.onStop?.();
      }
    };
    checkRef.current = check;
    const unsubscribe = store.subscribe(check);
    check();
    return () => {
      checkRef.current = () => {};
      unsubscribe();
    };
  }, [store, latest]);
  useEffect(() => {
    checkRef.current();
  }, [start, end, offsetStart, loopEnabled]);
  return null;
}
