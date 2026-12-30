/**
 * Controls overlay for `<ScenePlayer>`. Rendered inside `Container`
 * so the Video.js v10 hooks (`Player.usePlayer`) can read state and call
 * actions. Handles scene-time vs media-time math, hotkeys, touch overlay,
 * source/speed menus, markers, and the frozen-frame + reloading overlay
 * interplay.
 *
 * The `Player` factory is threaded in as a prop so this file doesn't create
 * its own store type; the parent `ScenePlayer` owns the single
 * `createPlayer(...)` call and passes its `CreatePlayerResult` down.
 */
import type React from "react";
import {
  useEffect,
  useCallback,
  useState,
  useRef,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  AirPlayButton,
  CastButton,
  Controls,
  VolumeSlider,
  type CreatePlayerResult,
  type VideoPlayerStore,
} from "@videojs/react";
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  PictureInPicture,
  PictureInPicture2,
  RotateCcw,
  RotateCw,
  Airplay,
  Cast,
  Repeat,
  Scan,
  SkipForward,
} from "lucide-react";
import { useIntl } from "react-intl";
import { cn } from "src/lib/utils";
import { Button } from "src/components/ui/button";
import { Spinner } from "src/components/ui/spinner";
import type { PlayerSource } from "./player-utils";
import { PlayerMarkers } from "./player-markers";
import type { ScrubPendingStore } from "./scene-scrub-preview";
import { PositionScrubber, type ClipBoundsEdit } from "./position-scrubber";
export type { ClipBoundsEdit } from "./position-scrubber";
import type { IMarker } from "./player-utils";
import { SpeedMenu, QualityMenu } from "./player-menus";
import { PlayerCloseButton } from "./player-close-button";
import { DOUBLE_TAP_MAX_MS } from "./video-frame-zoom";
import {
  exceedsTouchTapMovement,
  isCompletedTouchTap,
  shouldCancelTouchHoldOnMove,
  type TouchTapCandidate,
} from "./touch-tap";
import {
  exceedsSpeedHoldMovement,
  resolveHoldPlaybackRate,
  SPEED_HOLD_DELAY_MS,
  SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
} from "./speed-hold";

type PlayerInstance = CreatePlayerResult<VideoPlayerStore>;

// Common transparent-on-video button style. Static-color callers compose
// `cn(OVERLAY_BTN, "text-white/80")`; dynamic-color callers (loop /
// auto-advance / cast) supply their own active-state class.
const OVERLAY_BTN =
  "shrink-0 bg-transparent hover:bg-transparent hover:text-white";

function controlsFadeClass(hidden: boolean) {
  return cn(
    "transition-opacity duration-300 motion-reduce:transition-none",
    hidden ? "opacity-0" : "opacity-100",
  );
}

// ── Playback-mode button ──────────────────────────────────────────────────────
// Single tri-state cycle: normal → advance → loop → normal. Replaces the two
// separate Loop / Auto-advance toggles since the states are mutually
// exclusive in practice (the marker-range gate uses one or the other, never
// both). When the parent didn't wire `onNext` (standalone scene page) the
// `advance` step is skipped and the cycle collapses to normal ↔ loop.
//
// In normal (inactive) mode the button shows both candidate icons separated
// by a slash so the cycle's two destinations are visible at a glance. In an
// active mode it shows only the corresponding icon, in blue, so the current
// state reads cleanly without the cycle hint clutter.

function PlaybackModeButton({
  mode,
  canAdvance,
  onCycle,
  className,
}: {
  mode: "normal" | "loop" | "advance";
  canAdvance: boolean;
  onCycle: () => void;
  className?: string;
}) {
  const label =
    mode === "advance"
      ? "Playback: auto-advance"
      : mode === "loop"
        ? "Playback: loop"
        : canAdvance
          ? "Playback: normal — click to cycle auto-advance / loop"
          : "Playback: normal — click to enable loop";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={onCycle}
      aria-label={label}
      title={label}
      className={cn(
        OVERLAY_BTN,
        mode === "normal" ? "text-white/80" : "text-blue-400",
        // In normal mode + canAdvance, the content (icon + slash + icon)
        // is wider than `size-8`; let the button auto-expand so the
        // press/focus indicator wraps the visible glyphs.
        mode === "normal" && canAdvance && "w-auto min-w-8 px-1.5",
        className,
      )}
    >
      {mode === "advance" ? (
        <SkipForward size={15} />
      ) : mode === "loop" ? (
        <Repeat size={15} />
      ) : (
        <span className="inline-flex items-center gap-0.5 text-[0.7rem] leading-none">
          {canAdvance && <SkipForward size={12} />}
          {canAdvance && <span aria-hidden>/</span>}
          <Repeat size={12} />
        </span>
      )}
    </Button>
  );
}

// ── Duration formatting ────────────────────────────────────────────────────────

function formatDuration(secs: number): string {
  const t = !Number.isFinite(secs) || secs < 0 ? 0 : secs;
  const s = Math.floor(t);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

// ── Position slider ───────────────────────────────────────────────────────────
// Custom slider operating in scene time against `fileDuration`. v10's built-in
// `<TimeSlider>` binds to the media element's duration/currentTime and would
// break on live-transcoded fragmented-MP4 sources whose `media.duration` is
// Infinity.

interface PositionSliderProps {
  onScrubChange: (time: number | null) => void;
  Player: PlayerInstance;
  offsetStart: number;
  fileDuration: number;
  markers: IMarker[];
  onSeek: (trueTime: number) => void;
  onSeekPreview?: (time: number | null) => void;
  previewPendingStore?: ScrubPendingStore;
  reloading: boolean;
  seekDisplayTarget: number | null;
  /**
   * When set, renders two draggable handles on the slider for editing a
   * marker's start / end. Drags emit `onChange` with the new value(s) in
   * scene time and never call `onSeek` — the underlying playhead is
   * untouched. A `null` boundary value hides that handle (e.g. while the
   * user hasn't picked an end yet for a single-point marker). Used by the
   * scene detail page's marker editor.
   */
  clipBoundsEdit?: ClipBoundsEdit;
}

const EMPTY_BUFFERED: [number, number][] = [];
const IDLE_PENDING_STORE: ScrubPendingStore = {
  get: () => false,
  subscribe: () => () => {},
};

interface ScrubTimeStore {
  get: () => number | null;
  set: (time: number | null) => void;
  subscribe: (listener: () => void) => () => void;
}

function createScrubTimeStore(): ScrubTimeStore {
  let value: number | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (value === next) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function PositionSlider({
  onScrubChange,
  Player,
  offsetStart,
  fileDuration,
  markers,
  onSeek,
  onSeekPreview,
  previewPendingStore,
  reloading,
  seekDisplayTarget,
  clipBoundsEdit,
}: PositionSliderProps) {
  const pendingStore = previewPendingStore ?? IDLE_PENDING_STORE;
  const previewPending = useSyncExternalStore(
    pendingStore.subscribe,
    pendingStore.get,
  );
  const controlsVisible = Player.usePlayer((s) => s.controlsVisible);
  // Skip 60-120 Hz position updates while controls are hidden (opacity-0 inert).
  const mediaCurrentTime = Player.usePlayer((s) =>
    s.controlsVisible ? s.currentTime : -1,
  );
  const mediaBuffered = Player.usePlayer((s) =>
    s.controlsVisible ? s.buffered : EMPTY_BUFFERED,
  );

  // `Math.max(0, …)` covers the brief reload window in clip-display mode:
  // for HLS / direct sources `offsetStart` is shifted negative by the
  // clip start (so `offsetStart + mediaCurrentTime` lands at clip-time 0
  // once Safari's currentTime reaches the clip start), but during reload
  // mediaCurrentTime is stale at 0 and the raw expression underflows.
  // The slider's `progress` is already clamped to [0, 1] downstream;
  // clamping here keeps any time-ish displays consistent.
  const trueTime = Math.max(
    0,
    seekDisplayTarget != null
      ? seekDisplayTarget
      : reloading
        ? offsetStart
        : mediaCurrentTime < 0
          ? offsetStart
          : offsetStart + mediaCurrentTime,
  );
  const bufferedRanges = useMemo(
    () =>
      reloading
        ? []
        : mediaBuffered.map(([start, end]) => ({
            start: start + offsetStart,
            end: end + offsetStart,
          })),
    [reloading, mediaBuffered, offsetStart],
  );

  return (
    <PositionScrubber
      value={trueTime}
      bufferedRanges={bufferedRanges}
      duration={fileDuration}
      disabled={!controlsVisible}
      markers={<PlayerMarkers markers={markers} duration={fileDuration} />}
      clipBoundsEdit={clipBoundsEdit}
      onSeek={onSeek}
      onSeekPreview={onSeekPreview}
      previewPending={previewPending}
      onScrubChange={onScrubChange}
    />
  );
}

// ── Seek button ───────────────────────────────────────────────────────────────

interface RelSeekButtonProps {
  seconds: number;
  children: React.ReactNode;
  className?: string;
  onSeekBy: (seconds: number) => void;
  label: string;
}

function RelSeekButton({
  seconds,
  children,
  className,
  onSeekBy,
  label,
}: RelSeekButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn("bg-transparent hover:bg-transparent", className)}
      onClick={() => onSeekBy(seconds)}
      aria-label={label}
    >
      {children}
    </Button>
  );
}

// ── Hotkeys ────────────────────────────────────────────────────────────────────

function useHotkeys({
  enabled,
  Player,
  frameRate,
  onSeekBy,
  onPause,
  onToggleFullscreen,
  onTogglePaused,
  disableSeekArrows,
}: {
  enabled: boolean;
  Player: PlayerInstance;
  frameRate: number;
  onSeekBy: (seconds: number) => void;
  onPause: () => void;
  onToggleFullscreen: () => void;
  /** Resolved play/pause toggle — already wraps the marker replay-from-stop
   *  case where applicable, so the spacebar shortcut shares the same path
   *  as the play button. */
  onTogglePaused: () => void;
  disableSeekArrows?: boolean;
}) {
  const store = Player.usePlayer();
  const volume = Player.usePlayer((s) => s.volume);
  const frameStep = 1 / (frameRate > 0 ? frameRate : 30);

  const handler = useCallback(
    (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest('[role="slider"]') ||
          target.closest("[data-player-hotkeys-disabled]"))
      )
        return;

      const key = e.key.toLowerCase();
      // The primary play surface uses its native button activation. Keep other
      // player shortcuts (including seeking) available while it holds focus.
      if (
        (key === " " || key === "enter") &&
        target instanceof HTMLElement &&
        target.closest("[data-player-native-button]")
      )
        return;
      const hasModifier = e.altKey || e.ctrlKey || e.metaKey || e.shiftKey;

      const adjustVolume = (delta: number) =>
        store.setVolume(Math.max(0, Math.min(1, volume + delta)));
      const frameStepAndPause = (direction: 1 | -1) => {
        onPause();
        onSeekBy(direction * frameStep);
      };

      if (key === "arrowleft" || key === "arrowright") {
        if (disableSeekArrows) return;
        const sign = key === "arrowright" ? 1 : -1;
        const step = e.shiftKey ? 5 : e.ctrlKey || e.altKey ? 60 : 10;
        onSeekBy(sign * step);
        e.preventDefault();
        return;
      }

      if (hasModifier) return;

      let handled = true;
      switch (key) {
        case " ":
        case "enter":
        case "k":
          onTogglePaused();
          break;

        case "j":
          onSeekBy(-10);
          break;
        case "l":
          onSeekBy(10);
          break;

        case ",":
          frameStepAndPause(-1);
          break;
        case ".":
          frameStepAndPause(1);
          break;

        case "m":
          store.setMuted(!store.state.muted);
          break;
        case "f":
          onToggleFullscreen();
          break;
        case "arrowup":
          adjustVolume(+0.1);
          break;
        case "arrowdown":
          adjustVolume(-0.1);
          break;

        default:
          handled = false;
      }
      if (handled) e.preventDefault();
    },
    [
      store,
      volume,
      onSeekBy,
      onPause,
      onToggleFullscreen,
      onTogglePaused,
      frameStep,
      disableSeekArrows,
    ],
  );

  useEffect(() => {
    if (!enabled) return;
    // Capture phase, not bubble: a player button (e.g. the +10s seek
    // button in the control bar) that happens to hold keyboard focus
    // would otherwise have its keydown processed first, and Safari
    // queues that button's synthetic spacebar→click activation before
    // the bubble-phase handler here gets a chance to call
    // `preventDefault`. Capture flips the order — our handler runs as
    // the event travels down to the target, so the `preventDefault`
    // that the switch below issues for handled keys lands before the
    // browser commits to the activation, suppressing the spurious
    // button click cleanly without touching focus.
    window.addEventListener("keydown", handler, { capture: true });
    return () =>
      window.removeEventListener("keydown", handler, { capture: true });
  }, [handler, enabled]);
}

// ── Touch overlay ─────────────────────────────────────────────────────────────

const TOUCH_BTN_CLASS =
  "rounded-full bg-transparent text-white hover:bg-transparent hover:text-white";

function TouchOverlay({
  Player,
  onSeekBy,
  onTogglePaused,
  hidden,
}: {
  Player: PlayerInstance;
  onSeekBy: (seconds: number) => void;
  onTogglePaused: () => void;
  hidden: boolean;
}) {
  const paused = Player.usePlayer((s) => s.paused);
  const intl = useIntl();

  return (
    <div
      data-player-touch-controls=""
      className="contents"
      inert={hidden || undefined}
      aria-hidden={hidden || undefined}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-xl"
        onClick={() => onSeekBy(-10)}
        aria-label={intl.formatMessage({
          id: "media_player.skip_back",
          defaultMessage: "Skip back 10 seconds",
        })}
        className={TOUCH_BTN_CLASS}
      >
        <RotateCcw />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xl"
        onClick={onTogglePaused}
        aria-label={paused ? "Play" : "Pause"}
        className={TOUCH_BTN_CLASS}
      >
        {paused ? <Play fill="white" /> : <Pause fill="white" />}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xl"
        onClick={() => onSeekBy(10)}
        aria-label={intl.formatMessage({
          id: "media_player.skip_forward",
          defaultMessage: "Skip forward 10 seconds",
        })}
        className={TOUCH_BTN_CLASS}
      >
        <RotateCw />
      </Button>
    </div>
  );
}

// ── Time display ──────────────────────────────────────────────────────────────

function TimeDisplay({
  Player,
  offsetStart,
  fileDuration,
  reloading,
  seekDisplayTarget,
  scrubStore,
}: {
  Player: PlayerInstance;
  offsetStart: number;
  fileDuration: number;
  reloading: boolean;
  seekDisplayTarget: number | null;
  scrubStore: ScrubTimeStore;
}) {
  const scrubTime = useSyncExternalStore(scrubStore.subscribe, scrubStore.get);
  const displayOverride = scrubTime ?? seekDisplayTarget;
  // Format shows whole seconds; floor in the selector so this component
  // re-renders at <=1 Hz during playback (and 0 Hz while controls are hidden).
  const mediaWholeSecond = Player.usePlayer((s) =>
    s.controlsVisible
      ? Math.floor(Math.max(0, offsetStart + s.currentTime))
      : -1,
  );
  // See PositionSlider for the `Math.max(0, …)` rationale — the same
  // negative-time underflow during the reload window in clip-display mode
  // applies here.
  const trueTime = Math.max(
    0,
    displayOverride != null
      ? displayOverride
      : reloading
        ? offsetStart
        : mediaWholeSecond < 0
          ? offsetStart
          : mediaWholeSecond,
  );

  return (
    <div
      data-player-time-display
      className="flex items-center gap-1 text-white/80 text-xs tabular-nums shrink-0 px-1"
    >
      <span className="text-white">{formatDuration(trueTime)}</span>
      <span className="text-white/50">/</span>
      {fileDuration > 0 && <span>{formatDuration(fileDuration)}</span>}
    </div>
  );
}

// ── Control bar ────────────────────────────────────────────────────────────────

interface ControlBarProps {
  castingAllowed: boolean;
  Player: PlayerInstance;
  playbackKey?: string;
  sources: PlayerSource[];
  activeSource: PlayerSource | null;
  onSourceChange: (source: PlayerSource) => void;
  sourceResolution?: string;
  markers: IMarker[];
  fileDuration: number;
  offsetStart: number;
  onSeek: (t: number) => void;
  onSeekPreview?: (time: number | null) => void;
  previewPendingStore?: ScrubPendingStore;
  onSeekBy: (seconds: number) => void;
  reloading: boolean;
  seekDisplayTarget: number | null;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  /** Hide the in-bar fullscreen button on hover-capable devices — set
   *  when an external surface (e.g. the lightbox) owns fullscreen and
   *  surfaces its own affordance. Touch devices still get the in-bar
   *  button (the YARL toolbar's 16px icon is hard to find on phones).
   *  The `f` hotkey still works because `onToggleFullscreen` itself
   *  delegates to the override. */
  hideFullscreenButton: boolean;
  /** Tri-state playback mode. The cycle button toggles loop / auto-advance /
   *  normal; mutual exclusion is enforced by the parent. */
  playbackMode: "normal" | "loop" | "advance";
  /** Whether the cycle should pass through the `advance` state — `false`
   *  on the standalone scene page where no `onNext` is wired. */
  canAdvance: boolean;
  onCyclePlaybackMode: () => void;
  onTogglePaused: () => void;
  onClose?: () => void;
  controlsHidden: boolean;
  /** Notifies the parent when any popup menu (speed/quality) opens or
   *  closes. Used so the parent can suppress its click-anywhere
   *  play/pause toggle for the click that dismisses the menu: the menus
   *  are non-modal, so the close-click reaches the player otherwise. */
  onMenuOpenChange?: (open: boolean) => void;
  clipBoundsEdit?: ClipBoundsEdit;
}

function ControlBar({
  castingAllowed,
  Player,
  playbackKey,
  sources,
  activeSource,
  onSourceChange,
  sourceResolution,
  markers,
  fileDuration,
  offsetStart,
  onSeek,
  onSeekPreview,
  previewPendingStore,
  onSeekBy,
  reloading,
  seekDisplayTarget,
  isFullscreen,
  onToggleFullscreen,
  hideFullscreenButton,
  playbackMode,
  canAdvance,
  onCyclePlaybackMode,
  onTogglePaused,
  onClose,
  controlsHidden,
  onMenuOpenChange,
  clipBoundsEdit,
}: ControlBarProps) {
  // Both readouts follow the draft even while a buffered frame is decoding,
  // isolated in a store so scrubbing never re-renders the whole ControlBar.
  const [scrubStore] = useState(createScrubTimeStore);
  const intl = useIntl();
  const paused = Player.usePlayer((s) => s.paused);
  const muted = Player.usePlayer((s) => s.muted);
  const pip = Player.usePlayer((s) => s.isPictureInPicture);
  const canPip = Player.usePlayer(
    (s) => s.pictureInPictureAvailability === "available",
  );
  const store = Player.usePlayer();

  // Lightbox callers provide dismissal only on touch devices. Time and
  // device controls sit above the full-width timeline so the main row
  // retains seven 44px targets even at 320px, without an overflow menu.
  const mobileControlClass = onClose ? "size-11 min-w-11 flex-1" : undefined;
  const fadeClass = controlsFadeClass(controlsHidden);
  const timeDisplay = (
    <TimeDisplay
      Player={Player}
      offsetStart={offsetStart}
      fileDuration={fileDuration}
      reloading={reloading}
      seekDisplayTarget={seekDisplayTarget}
      scrubStore={scrubStore}
    />
  );
  const deviceControls = (
    <>
      {canPip && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => {
            void (
              store.state.isPictureInPicture
                ? store.exitPictureInPicture()
                : store.requestPictureInPicture()
            ).catch(() => {});
          }}
          className={cn(OVERLAY_BTN, "text-white/80", onClose && "size-11")}
          aria-label={
            pip ? "Exit picture-in-picture" : "Enter picture-in-picture"
          }
        >
          {pip ? <PictureInPicture2 /> : <PictureInPicture />}
        </Button>
      )}
      {castingAllowed && (
        <AirPlayButton
          aria-label="AirPlay"
          className={(state) =>
            cn(
              OVERLAY_BTN,
              state.state === "connected" ? "text-primary" : "text-white/80",
              onClose && "size-11",
            )
          }
          render={
            <Button type="button" variant="ghost" size="icon">
              <Airplay data-icon="inline-start" />
            </Button>
          }
        />
      )}
      {castingAllowed && (
        <CastButton
          className={(state) =>
            cn(
              OVERLAY_BTN,
              state.connection === "connected"
                ? "text-blue-400"
                : "text-white/80",
              onClose && "size-11",
            )
          }
          render={
            <Button type="button" variant="ghost" size="icon">
              <Cast />
            </Button>
          }
        />
      )}
    </>
  );

  return (
    // `mt-auto` pins the bar to the bottom of `<Controls.Content>`'s
    // flex-col regardless of which siblings render in the row above.
    // Without it, a brief render where neither the touch-overlay nor
    // the click-to-play div claims the flex-1 slot — e.g. the moment
    // `started` flips to true on first playback while React hasn't
    // yet painted the touch-overlay group — causes the bar to sit
    // adjacent to the top of the player area before snapping to the
    // bottom on the next frame.
    //
    // `relative z-10` lifts the bar above the now-`absolute inset-0`
    // touch-overlay and click-to-play siblings so its buttons stay
    // tappable; without an explicit z-index those positioned siblings
    // would paint over this static-positioned bar (per CSS stacking
    // rules: positioned-with-z-auto > non-positioned).
    <Controls.Group
      data-player-control-bar=""
      className={cn(
        "pointer-events-none relative z-10 mt-auto flex flex-col gap-1 px-2 py-1 w-full",
        // Visible desktop gaps absorb seek misses before they hit play/pause.
        !controlsHidden && "pointer-fine:pointer-events-auto",
        onClose && "viewport-controls",
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 -z-10 bg-gradient-to-t from-black/70 to-transparent",
          fadeClass,
        )}
      />
      {onClose && (
        <div
          inert={controlsHidden || undefined}
          aria-hidden={controlsHidden || undefined}
          className={cn(
            "pointer-events-auto flex items-center justify-between gap-1.5",
            fadeClass,
          )}
        >
          {timeDisplay}
          <div className="flex items-center gap-1">{deviceControls}</div>
        </div>
      )}
      <div
        inert={controlsHidden || undefined}
        aria-hidden={controlsHidden || undefined}
        className={cn("pointer-events-auto", fadeClass)}
      >
        <PositionSlider
          key={`${playbackKey}:${fileDuration}:${offsetStart}`}
          Player={Player}
          offsetStart={offsetStart}
          fileDuration={fileDuration}
          markers={markers}
          onSeek={onSeek}
          onSeekPreview={onSeekPreview}
          previewPendingStore={previewPendingStore}
          onScrubChange={scrubStore.set}
          reloading={reloading}
          seekDisplayTarget={seekDisplayTarget}
          clipBoundsEdit={clipBoundsEdit}
        />
      </div>

      <div data-player-control-row="" className="flex items-center w-full">
        <div
          data-player-playback-controls=""
          inert={controlsHidden || undefined}
          aria-hidden={controlsHidden || undefined}
          className={cn(
            "pointer-events-auto flex min-w-0 flex-1 items-center justify-between",
            fadeClass,
            !onClose && "gap-1",
          )}
        >
          <div className={onClose ? "contents" : "flex items-center gap-1"}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onTogglePaused}
              className={cn(OVERLAY_BTN, "text-white/80", mobileControlClass)}
              aria-label={paused ? "Play" : "Pause"}
            >
              {paused ? (
                <Play size={16} fill="currentColor" />
              ) : (
                <Pause size={16} fill="currentColor" />
              )}
            </Button>

            <RelSeekButton
              seconds={-10}
              label={intl.formatMessage({
                id: "media_player.skip_back",
                defaultMessage: "Skip back 10 seconds",
              })}
              className={cn(
                "hidden text-white/80 hover:text-white",
                !onClose && "lg:flex",
              )}
              onSeekBy={onSeekBy}
            >
              <RotateCcw size={14} />
            </RelSeekButton>

            <RelSeekButton
              seconds={10}
              label={intl.formatMessage({
                id: "media_player.skip_forward",
                defaultMessage: "Skip forward 10 seconds",
              })}
              className={cn(
                "hidden text-white/80 hover:text-white",
                !onClose && "lg:flex",
              )}
              onSeekBy={onSeekBy}
            >
              <RotateCw size={14} />
            </RelSeekButton>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => store.setMuted(!store.state.muted)}
              className={cn(OVERLAY_BTN, "text-white/80", mobileControlClass)}
              aria-label={muted ? "Unmute" : "Mute"}
            >
              {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </Button>

            <VolumeSlider.Root
              className={cn(
                "hidden items-center w-20 h-8 group touch-none",
                !onClose && "lg:relative lg:flex",
              )}
            >
              <VolumeSlider.Track className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-1 bg-white/30 rounded-full group-hover:h-1.5 transition-[height]" />
              <VolumeSlider.Fill className="absolute left-0 top-1/2 -translate-y-1/2 h-1 w-[var(--media-slider-fill)] bg-white rounded-full group-hover:h-1.5 transition-[height]" />
              <VolumeSlider.Thumb className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 left-[var(--media-slider-fill)] w-3 h-3 bg-white rounded-full opacity-0 group-hover:opacity-100 transition-opacity" />
            </VolumeSlider.Root>

            {!onClose && timeDisplay}
          </div>

          <div className={onClose ? "contents" : "flex items-center gap-1"}>
            <PlaybackModeButton
              mode={playbackMode}
              canAdvance={canAdvance}
              onCycle={onCyclePlaybackMode}
              className={mobileControlClass}
            />

            <SpeedMenu
              Player={Player}
              onOpenChange={onMenuOpenChange}
              className={mobileControlClass}
            />

            <QualityMenu
              sources={sources}
              activeSource={activeSource}
              onSourceChange={onSourceChange}
              sourceResolution={sourceResolution}
              onOpenChange={onMenuOpenChange}
              className={mobileControlClass}
            />

            {!onClose && deviceControls}

            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              // Hide on hover-capable devices when an external surface
              // (e.g. lightbox) owns fullscreen — its toolbar already
              // exposes the affordance there. Touch devices keep the
              // in-bar button so users aren't stuck hunting for the
              // 16px YARL toolbar icon at the top-right corner.
              className={cn(
                OVERLAY_BTN,
                "text-white/80",
                hideFullscreenButton && "[@media(hover:hover)]:hidden",
                mobileControlClass,
              )}
            >
              {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
            </Button>
          </div>
        </div>
        {onClose && (
          <PlayerCloseButton onClose={onClose} subtle={controlsHidden} />
        )}
      </div>
    </Controls.Group>
  );
}

// ── Main export ────────────────────────────────────────────────────────────────

export interface PlayerControlsProps {
  hotkeysEnabled?: boolean;
  castingAllowed?: boolean;
  Player: PlayerInstance;
  /** End an outgoing scene/marker's scrub without interrupting held speed. */
  playbackKey?: string;
  sources: PlayerSource[];
  activeSource: PlayerSource | null;
  onSourceChange: (source: PlayerSource) => void;
  sourceResolution?: string;
  markers: IMarker[];
  fileDuration?: number;
  frameRate?: number;
  offsetStart: number;
  onSeek: (trueTime: number) => void;
  onSeekPreview?: (time: number | null) => void;
  previewPendingStore?: ScrubPendingStore;
  onSeekBy: (seconds: number) => void;
  onPause: () => void;
  disableSeekArrows?: boolean;
  hasEverStarted?: boolean;
  reloading?: boolean;
  seekDisplayTarget?: number | null;
  fullscreenContainerRef?: React.RefObject<HTMLElement | null>;
  /** Tri-state playback mode (normal / loop / advance). The advance step is
   *  available only when `canAdvance` is true. */
  playbackMode: "normal" | "loop" | "advance";
  canAdvance: boolean;
  onCyclePlaybackMode: () => void;
  /** Override for the play/pause toggle wired into every play button and
   *  the spacebar hotkey. Defaults to the store's play/pause actions. The marker
   *  lightbox supplies a wrapper that intercepts an unpause-after-clip-end
   *  to also seek the playhead back to the clip start synchronously
   *  (Safari blocks programmatic `play()` that crosses an async boundary,
   *  so the seek + play has to happen inside the click-handler call
   *  stack). */
  onTogglePaused?: () => void;
  /** Notifies the parent that the user explicitly initiated playback
   *  outside the `onTogglePaused` path (the pre-start big-play-button
   *  click calls `store.play()` directly). The scene player retains that
   *  intent if a source load is still pending. */
  onUserPlaybackGesture?: () => void;
  /** When set, replaces the player's built-in fullscreen logic and
   *  hides the in-bar fullscreen button on hover-capable devices.
   *  Touch devices keep the in-bar button (the alternative — typically
   *  YARL's 16px toolbar icon — is hard to find on phones). The `f`
   *  hotkey calls this instead. Used by the lightbox so fullscreen
   *  captures the entire slide UI (title overlay, swipe nav, toolbar)
   *  rather than just the video.
   *
   *  Return `false` to signal "couldn't handle it, please fall back" —
   *  used when the external surface's fullscreen is unavailable on the
   *  current device (e.g. YARL's Fullscreen plugin is disabled on iOS
   *  Safari pre-16.4 because Element.requestFullscreen isn't supported).
   *  In that case the player's native fullscreen path (container request,
   *  with v10 store fallback to webkitEnterFullscreen on the video) runs
   *  instead. Any other return — including `void` — counts as handled. */
  onToggleFullscreenOverride?: () => boolean | undefined;
  onClose?: () => void;
  /** Optional in-place scene viewer affordance rendered over the video. */
  onToggleViewer?: () => void;
  viewerOpen?: boolean;
  viewerButtonRef?: React.Ref<HTMLButtonElement>;
  /** When set, the position slider grows two draggable handles for
   *  start / end editing. Drags emit `onChange` with new scene-time
   *  values; the playhead is left alone. Used by the scene detail page's
   *  marker editor. */
  clipBoundsEdit?: ClipBoundsEdit;
  /** When provided, this ref's `.current` is populated with a function
   *  that cancels any pending tap-to-toggle action on the touch overlay.
   *  `VideoFrameZoom` calls it on double-tap recognition so a double-tap-
   *  zoom doesn't flicker the controls / surrounding lightbox overlay
   *  between the first tap and the second.
   */
  cancelPendingTapToggleRef?: React.MutableRefObject<(() => void) | null>;
  /** When provided, this ref's `.current` is populated with a function
   *  that cancels any in-flight long-press 2×-speed hold and restores
   *  the previous playback rate. `VideoFrameZoom` calls it once a gesture
   *  is recognized as not-a-still-tap (pinch start, pan activation, or
   *  double-tap), so the long-press timer / 2× speed doesn't linger
   *  through a deliberate zoom or pan.
   */
  cancelPendingHoldRef?: React.MutableRefObject<(() => void) | null>;
  /** Keeps the independent speed indicator and zoom gesture ownership in sync
   *  with the temporary long-press playback rate. `null` means inactive. */
  onTemporaryPlaybackRateChange: (rate: number | null) => void;
}

export function PlayerControls({
  hotkeysEnabled = true,
  castingAllowed = true,
  Player,
  playbackKey,
  sources,
  activeSource,
  onSourceChange,
  sourceResolution,
  markers,
  fileDuration,
  frameRate,
  offsetStart,
  onSeek,
  onSeekPreview,
  previewPendingStore,
  onSeekBy,
  onPause,
  disableSeekArrows,
  hasEverStarted,
  reloading: reloadingProp,
  seekDisplayTarget = null,
  fullscreenContainerRef,
  playbackMode,
  canAdvance,
  onCyclePlaybackMode,
  onTogglePaused,
  onUserPlaybackGesture,
  onToggleFullscreenOverride,
  onClose,
  onToggleViewer,
  viewerOpen,
  viewerButtonRef,
  clipBoundsEdit,
  cancelPendingTapToggleRef,
  cancelPendingHoldRef,
  onTemporaryPlaybackRateChange,
}: PlayerControlsProps) {
  const paused = Player.usePlayer((state) => state.paused);
  const intl = useIntl();
  const duration = fileDuration ?? 0;
  const store = Player.usePlayer();
  // Default to the store's play/pause actions when the parent doesn't override.
  // The marker lightbox passes its own to intercept replay-from-stop.
  const togglePaused =
    onTogglePaused ??
    (() => {
      if (store.state.paused) void store.play().catch(() => {});
      else store.pause();
    });

  // Native fullscreen on the outer wrapper survives provider key-remounts
  // (quality switch, seek past buffer); v10's store-level fullscreen is used
  // as a fallback when the container can't be fullscreened (iOS → video
  // element fullscreen).
  const storeFullscreen = Player.usePlayer((s) => s.isFullscreen);
  const [containerFullscreen, setContainerFullscreen] = useState(false);
  useEffect(() => {
    function onChange() {
      const el = fullscreenContainerRef?.current ?? null;
      setContainerFullscreen(!!el && document.fullscreenElement === el);
    }
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [fullscreenContainerRef]);
  const isFullscreen = containerFullscreen || storeFullscreen;

  const toggleFullscreen = useCallback(() => {
    // External override (e.g. lightbox YARL fullscreen) gets first
    // crack. The in-bar button (visible on touch, hidden on hover-
    // capable when an override is set) and the `f` hotkey both route
    // through here. The override returns `false` when it can't handle
    // the request (e.g. YARL's Fullscreen plugin is disabled on iOS
    // Safari pre-16.4 because Element.requestFullscreen isn't
    // supported); in that case fall through to the native path so
    // mobile users still get fullscreen via webkitEnterFullscreen on
    // the video element.
    if (onToggleFullscreenOverride && onToggleFullscreenOverride() !== false) {
      return;
    }
    const el = fullscreenContainerRef?.current;
    // Touch devices (iOS Safari especially): prefer
    // `webkitEnterFullscreen` on the video element directly.
    // Element.requestFullscreen on a `<div>` exists since iOS 16.4
    // but silently rejects in many configurations (and v10's
    // store-level requestFullscreen tries the container first too,
    // hitting the same failure). webkitEnterFullscreen on the video
    // has worked reliably since iOS 5; it's effectively the only
    // fullscreen path that consistently works on iPhone Safari.
    // Gated on `pointer: coarse` so desktop Safari (where
    // requestFullscreen on the player container is preferred so the
    // controls overlay survives in fullscreen) still uses the
    // container path.
    type IOSVideo = HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
      webkitExitFullscreen?: () => void;
      webkitDisplayingFullscreen?: boolean;
    };
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    const video = isTouch
      ? (el?.querySelector("video") as IOSVideo | null)
      : null;
    if (video && typeof video.webkitEnterFullscreen === "function") {
      if (video.webkitDisplayingFullscreen) {
        video.webkitExitFullscreen?.();
      } else {
        video.webkitEnterFullscreen();
      }
      return;
    }
    if (!el || typeof el.requestFullscreen !== "function") {
      void (
        store.state.isFullscreen
          ? store.exitFullscreen()
          : store.requestFullscreen()
      ).catch(() => {});
      return;
    }
    if (document.fullscreenElement === el) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen().catch(() => {});
    }
  }, [onToggleFullscreenOverride, fullscreenContainerRef, store]);

  useHotkeys({
    enabled: hotkeysEnabled,
    Player,
    frameRate: frameRate ?? 0,
    onSeekBy,
    onPause,
    onToggleFullscreen: toggleFullscreen,
    onTogglePaused: togglePaused,
    disableSeekArrows,
  });
  const controlsVisible = Player.usePlayer((s) => s.controlsVisible);
  const started = Player.usePlayer((s) => s.started);
  const seeking = Player.usePlayer((s) => s.seeking);
  const [pendingPlay, setPendingPlay] = useState(false);

  // Hold `pendingPlay` (and therefore the pre-start spinner) until the
  // initial seek-to-target completes. videojs/store flips `started` true
  // as soon as the seek begins, but the painted frame is still the
  // pre-seek frame on Safari — clearing `pendingPlay` on `started` alone
  // hid the spinner before `PlayerPoster` could release (which gates on
  // `!seeking`), leaving the user staring at a stale poster with no
  // loading indicator while the seek finished.
  useEffect(() => {
    if (started && !seeking) {
      setPendingPlay(false);
    }
  }, [started, seeking]);

  const reloading = !!reloadingProp;

  const [controlsGrace, setControlsGrace] = useState(hasEverStarted ?? false);
  useEffect(() => {
    if (!controlsGrace || !started) return;
    const t = setTimeout(() => setControlsGrace(false), 800);
    return () => clearTimeout(t);
  }, [controlsGrace, started]);

  // Track popup menu (speed/quality) open state. Used for two things:
  //   1. Suppress the click-anywhere play/pause toggle while a menu is
  //      open and for a short grace period after it closes: the menus
  //      are non-modal, so the dismiss-click reaches the player.
  //   2. Pin the control bar visible while a menu is open, so the user
  //      can move the pointer off the player onto the menu without the
  //      bar fading out from under their selection.
  // State (not just a ref) so the opacity calculation re-renders when
  // a menu opens or closes.
  const [menuOpenCount, setMenuOpenCount] = useState(0);
  const menuClosedAtRef = useRef(0);
  const handleMenuOpenChange = useCallback((open: boolean) => {
    if (open) {
      setMenuOpenCount((c) => c + 1);
    } else {
      setMenuOpenCount((c) => Math.max(0, c - 1));
      menuClosedAtRef.current = Date.now();
    }
  }, []);
  const menuOpen = menuOpenCount > 0;
  const isMenuActive = useCallback(
    () => menuOpen || Date.now() - menuClosedAtRef.current < 300,
    [menuOpen],
  );

  // Deferred tap-to-toggle for the coarse-pointer touch overlay. The
  // empty-area tap path stops vjs's container-level pointerup from
  // running its setActive (see `onPointerUpCapture` below), then schedules
  // a toggle DOUBLE_TAP_MAX_MS after `click`. `VideoFrameZoom` calls into
  // `cancelPendingTapToggleRef.current` when it recognizes a double-tap,
  // which clears the pending toggle so the controls / lightbox overlay
  // don't flash between the first tap and the zoom-on-second-tap. The
  // delay is the same constant `VideoFrameZoom` uses for double-tap
  // recognition — they must match so the cancellation window covers the
  // full recognition window. Imported (rather than redeclared) so the two
  // can't drift.
  const tapToggleTimerRef = useRef<number | null>(null);
  const activeTouchPointerIdRef = useRef<number | null>(null);
  const touchTapCandidateRef = useRef<
    (TouchTapCandidate & { pointerId: number }) | null
  >(null);
  const completedTouchTapRef = useRef(false);
  const clearPendingTapToggle = useCallback(() => {
    if (tapToggleTimerRef.current != null) {
      window.clearTimeout(tapToggleTimerRef.current);
      tapToggleTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    if (!cancelPendingTapToggleRef) return;
    cancelPendingTapToggleRef.current = clearPendingTapToggle;
    return () => {
      if (cancelPendingTapToggleRef.current === clearPendingTapToggle) {
        cancelPendingTapToggleRef.current = null;
      }
    };
  }, [cancelPendingTapToggleRef, clearPendingTapToggle]);
  useEffect(() => clearPendingTapToggle, [clearPendingTapToggle]);

  // Press-and-hold speed boost for both touch and pointer (mouse/pen) surfaces.
  // Coordinated with `VideoFrameZoom` via `cancelPendingHoldRef` so pinch, pan,
  // and double-tap cancel a pending hold before it activates.
  const holdTimerRef = useRef<number | null>(null);
  const holdOriginalRateRef = useRef<number | null>(null);
  const holdWasPausedRef = useRef(false);
  const holdStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const holdPointerIdRef = useRef<number | null>(null);
  const holdFiredRef = useRef(false);
  const cancelHold = useCallback(() => {
    if (holdTimerRef.current != null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (holdOriginalRateRef.current != null) {
      const originalRate = holdOriginalRateRef.current;
      const wasPaused = holdWasPausedRef.current;
      holdOriginalRateRef.current = null;
      holdWasPausedRef.current = false;
      // Auto-advance detaches the old media before this effect's cleanup.
      // Restore a live player, but never call actions on a detached store.
      if (store.target) {
        // WebKit can finish a rate change using the prior playing state.
        // Restore pause first so releasing a hold cannot resume playback.
        if (wasPaused) {
          store.pause();
        }
        store.setPlaybackRate(originalRate);
      }
    }
    holdStartPosRef.current = null;
    holdPointerIdRef.current = null;
    onTemporaryPlaybackRateChange(null);
  }, [store, onTemporaryPlaybackRateChange]);
  const startSpeedHold = useCallback(
    (x: number, y: number, pointerId: number | null) => {
      cancelHold();
      holdStartPosRef.current = { x, y };
      holdPointerIdRef.current = pointerId;
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        const originalRate = store.state.playbackRate ?? 1;
        const holdRate = resolveHoldPlaybackRate(originalRate);
        const wasPaused = store.state.paused;
        holdOriginalRateRef.current = originalRate;
        holdWasPausedRef.current = wasPaused;
        store.setPlaybackRate(holdRate);
        if (wasPaused) {
          void Promise.resolve(store.play()).catch(() => {});
        }
        holdFiredRef.current = true;
        onTemporaryPlaybackRateChange(holdRate);
        clearPendingTapToggle();
      }, SPEED_HOLD_DELAY_MS);
    },
    [cancelHold, clearPendingTapToggle, onTemporaryPlaybackRateChange, store],
  );
  useEffect(() => {
    if (!cancelPendingHoldRef) return;
    cancelPendingHoldRef.current = cancelHold;
    return () => {
      if (cancelPendingHoldRef.current === cancelHold) {
        cancelPendingHoldRef.current = null;
      }
    };
  }, [cancelPendingHoldRef, cancelHold]);
  useEffect(() => {
    if (menuOpen) cancelHold();
  }, [menuOpen, cancelHold]);
  useEffect(() => {
    const onBlur = () => cancelHold();
    const onVisibilityChange = () => {
      if (document.hidden) cancelHold();
    };
    const onPointerMove = (e: PointerEvent) => {
      if (
        holdPointerIdRef.current == null ||
        e.pointerId !== holdPointerIdRef.current ||
        holdOriginalRateRef.current != null
      ) {
        return;
      }
      const start = holdStartPosRef.current;
      if (
        start &&
        exceedsSpeedHoldMovement(
          start.x,
          start.y,
          e.clientX,
          e.clientY,
          SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
        )
      ) {
        cancelHold();
      }
    };
    const onPointerEnd = (e: PointerEvent) => {
      if (
        holdPointerIdRef.current == null ||
        e.pointerId !== holdPointerIdRef.current
      ) {
        return;
      }
      cancelHold();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (holdPointerIdRef.current != null) return;
      if (!e.touches || e.touches.length === 0) cancelHold();
    };
    const onTouchCancel = () => {
      if (holdPointerIdRef.current != null) return;
      cancelHold();
      holdFiredRef.current = false;
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchCancel);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [cancelHold]);
  useEffect(() => cancelHold, [cancelHold]);

  const controlsHidden =
    started && !controlsVisible && !controlsGrace && !menuOpen;

  return (
    <Controls.Root>
      <Controls.Content
        data-player-controls
        className="absolute inset-0 flex flex-col"
      >
        {onToggleViewer && !viewerOpen && (
          <Button
            ref={viewerButtonRef}
            type="button"
            variant="ghost"
            onClick={onToggleViewer}
            data-player-hotkeys-disabled=""
            aria-hidden={controlsHidden || undefined}
            tabIndex={controlsHidden ? -1 : undefined}
            aria-label={intl.formatMessage({
              id: "actions.open_scene_viewer",
              defaultMessage: "Open scene viewer",
            })}
            title={intl.formatMessage({
              id: "actions.open_scene_viewer",
              defaultMessage: "Open scene viewer",
            })}
            className={cn(
              "absolute top-2 right-2 z-20 h-11 w-auto rounded-full bg-black/50 px-3 text-white/80 shadow-sm hover:bg-black/70 hover:text-white",
              controlsFadeClass(controlsHidden),
              controlsHidden && "pointer-events-none",
            )}
          >
            <Scan />
            <span>
              {intl.formatMessage({
                id: "scene_viewer",
                defaultMessage: "Scene viewer",
              })}
            </span>
          </Button>
        )}

        {/* Keep the gesture target mounted while sources load so a held
            speed gesture can receive touchend after auto-advance. */}
        <Controls.Group
          data-player-touch-surface=""
          className={cn(
            "[@media(pointer:coarse)]:flex hidden absolute inset-0 items-center justify-around",
            controlsFadeClass(controlsHidden),
            !started && !hasEverStarted && "invisible pointer-events-none",
          )}
          inert={!started && !hasEverStarted}
          onPointerDownCapture={(e) => {
            completedTouchTapRef.current = e.pointerType !== "touch";
            activeTouchPointerIdRef.current =
              e.pointerType === "touch" ? e.pointerId : null;
            touchTapCandidateRef.current =
              e.pointerType === "touch" && e.target === e.currentTarget
                ? {
                    pointerId: e.pointerId,
                    startedAt: e.timeStamp,
                    startX: e.clientX,
                    startY: e.clientY,
                    moved: false,
                  }
                : null;
          }}
          onPointerMove={(e) => {
            if (
              e.pointerType !== "touch" ||
              e.pointerId !== activeTouchPointerIdRef.current
            ) {
              return;
            }

            const candidate = touchTapCandidateRef.current;
            if (
              candidate &&
              !candidate.moved &&
              exceedsTouchTapMovement(candidate, e.clientX, e.clientY)
            ) {
              candidate.moved = true;
            }
          }}
          onTouchStart={(e) => {
            holdFiredRef.current = false;
            if (
              menuOpen ||
              e.target !== e.currentTarget ||
              e.touches.length !== 1
            ) {
              cancelHold();
              return;
            }
            const t = e.touches[0];
            if (!t) return;
            startSpeedHold(t.clientX, t.clientY, null);
          }}
          onContextMenu={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
          onTouchMove={(e) => {
            const start = holdStartPosRef.current;
            if (!start) return;
            const touch = e.touches.length === 1 ? e.touches[0] : null;
            if (
              shouldCancelTouchHoldOnMove(
                start,
                touch ? { x: touch.clientX, y: touch.clientY } : null,
                e.touches.length,
                holdOriginalRateRef.current != null,
              )
            ) {
              cancelHold();
            }
          }}
          onTouchEnd={() => {
            cancelHold();
          }}
          onTouchCancel={() => {
            cancelHold();
            holdFiredRef.current = false;
          }}
          onPointerUpCapture={(e) => {
            if (
              e.pointerType === "touch" &&
              e.pointerId === activeTouchPointerIdRef.current
            ) {
              const candidate = touchTapCandidateRef.current;
              completedTouchTapRef.current =
                e.target === e.currentTarget &&
                candidate?.pointerId === e.pointerId &&
                isCompletedTouchTap(
                  candidate,
                  e.timeStamp,
                  e.clientX,
                  e.clientY,
                );
              activeTouchPointerIdRef.current = null;
              touchTapCandidateRef.current = null;
            }

            // Suppress vjs's container-level pointerup → setActive for
            // taps on the overlay's empty space, so a double-tap-zoom
            // doesn't flash controls between the first tap's pointerup
            // and `VideoFrameZoom` recognising the second tap. The toggle
            // is performed by our own deferred timer in `onClick` below,
            // which `VideoFrameZoom` cancels on double-tap. Only stop
            // empty-area taps — taps on the inner buttons (play / skip)
            // still need vjs's setActive to reset the auto-hide idle
            // timer. Limited to touch pointers; mouse taps run vjs's
            // normal activity-tracking path.
            if (e.target !== e.currentTarget) return;
            if (e.pointerType !== "touch") return;
            // A drag must reach the carousel so it can finish the swipe.
            if (!completedTouchTapRef.current) return;
            e.stopPropagation();
          }}
          onPointerCancelCapture={(e) => {
            if (
              e.pointerType !== "touch" ||
              e.pointerId !== activeTouchPointerIdRef.current
            ) {
              return;
            }
            activeTouchPointerIdRef.current = null;
            touchTapCandidateRef.current = null;
            completedTouchTapRef.current = false;
          }}
          onClickCapture={(e) => {
            // The Quality / Speed menus use `modal={false}`, so the tap
            // that dismisses the menu also lands on whatever sits
            // underneath — on mobile that's this overlay (with the
            // big play/pause and seek buttons inside TouchOverlay).
            // Without this guard, dismissing the menu also toggles
            // playback or seeks. Stopping propagation in the capture
            // phase prevents the inner button onClicks from firing as
            // well as our own onClick below. The 300ms grace inside
            // `isMenuActive()` covers the gap between the menu closing
            // on the outside press and React's click event arriving
            // here.
            if (isMenuActive()) {
              e.stopPropagation();
              e.preventDefault();
            }
          }}
          onClick={(e) => {
            // Only react to taps on the empty space between the touch
            // overlay's big buttons; the buttons themselves stop the
            // event by virtue of being descendants — `e.target ===
            // e.currentTarget` matches only when the tap landed on the
            // group itself.
            if (e.target !== e.currentTarget) return;
            // The synthesized click after releasing a long-press should
            // not also toggle controls — the hold already consumed the
            // gesture. Consume and clear the flag here so a follow-up
            // single tap (new gesture) still toggles normally.
            if (holdFiredRef.current) {
              holdFiredRef.current = false;
              completedTouchTapRef.current = false;
              return;
            }
            // Only a short, stationary press followed by release is a tap.
            // A hold or drag is consumed and must be followed by a fresh tap
            // before controls can be revealed.
            if (!completedTouchTapRef.current) return;
            completedTouchTapRef.current = false;
            clearPendingTapToggle();
            tapToggleTimerRef.current = window.setTimeout(() => {
              tapToggleTimerRef.current = null;
              // The container's activity handler was suppressed above.
              // A single tap only reveals or dismisses the controls.
              store.toggleControls();
            }, DOUBLE_TAP_MAX_MS);
          }}
        >
          <TouchOverlay
            Player={Player}
            hidden={controlsHidden}
            onSeekBy={onSeekBy}
            onTogglePaused={togglePaused}
          />
        </Controls.Group>
        {(() => {
          // `pendingPlay` keeps us in pre-start so the spinner above the
          // Play button stays mounted until the initial seek finishes —
          // see the `pendingPlay` effect above for the rationale.
          const mode: "pre-start" | "reloading" | "playing" =
            pendingPlay || (!started && !hasEverStarted)
              ? "pre-start"
              : reloading
                ? "reloading"
                : "playing";

          return (
            // `absolute inset-0` (rather than `flex-1` in the flex-col)
            // so the pre-start play button / spinner sit at the player's
            // true vertical center — aligning with the touch-overlay
            // buttons (also absolute inset-0) and the YARL lightbox
            // prev/next arrows. Without this, the play button centers in
            // the slice above the ControlBar and is offset upward.
            <Button
              variant="transparent"
              data-player-native-button=""
              data-video-gesture-surface=""
              disabled={mode === "reloading"}
              aria-label={intl.formatMessage(
                paused || mode === "pre-start"
                  ? { id: "actions.play" }
                  : { id: "accessibility.pause", defaultMessage: "Pause" },
              )}
              className={cn(
                "absolute inset-0 size-full rounded-none p-0 flex items-center justify-center active:translate-y-0",
                mode === "reloading"
                  ? "pointer-events-none"
                  : "pointer-events-auto",
                controlsFadeClass(controlsHidden),
                mode === "pre-start" && "cursor-pointer",
                mode === "playing" &&
                  "[@media(pointer:fine)]:cursor-pointer [@media(pointer:coarse)]:hidden",
              )}
              onPointerDown={(e) => {
                holdFiredRef.current = false;
                if (
                  mode !== "playing" ||
                  menuOpen ||
                  e.pointerType === "touch" ||
                  e.button !== 0
                ) {
                  return;
                }
                startSpeedHold(e.clientX, e.clientY, e.pointerId);
              }}
              onClick={(e) => {
                if (mode === "reloading") return;
                if (e.detail !== 0 && holdFiredRef.current) {
                  holdFiredRef.current = false;
                  return;
                }
                if (isMenuActive()) return;
                if (mode === "pre-start") {
                  onUserPlaybackGesture?.();
                  setPendingPlay(true);
                  void store.play();
                } else {
                  togglePaused();
                }
              }}
            >
              {mode === "pre-start" &&
                (pendingPlay ? (
                  <Spinner className="size-12 text-white pointer-events-none" />
                ) : (
                  <div className="flex items-center justify-center w-20 h-20 rounded-full bg-black/40 text-white pointer-events-none">
                    <Play size={40} fill="white" />
                  </div>
                ))}
            </Button>
          );
        })()}

        <ControlBar
          castingAllowed={castingAllowed}
          Player={Player}
          playbackKey={playbackKey}
          sources={sources}
          activeSource={activeSource}
          onSourceChange={onSourceChange}
          sourceResolution={sourceResolution}
          markers={markers}
          fileDuration={duration}
          offsetStart={offsetStart}
          onSeek={onSeek}
          onSeekPreview={onSeekPreview}
          previewPendingStore={previewPendingStore}
          onSeekBy={onSeekBy}
          reloading={reloading}
          seekDisplayTarget={seekDisplayTarget}
          isFullscreen={isFullscreen}
          onToggleFullscreen={toggleFullscreen}
          hideFullscreenButton={!!onToggleFullscreenOverride}
          playbackMode={playbackMode}
          canAdvance={canAdvance}
          onCyclePlaybackMode={onCyclePlaybackMode}
          onTogglePaused={togglePaused}
          onClose={onClose}
          controlsHidden={controlsHidden}
          onMenuOpenChange={handleMenuOpenChange}
          clipBoundsEdit={clipBoundsEdit}
        />
      </Controls.Content>
    </Controls.Root>
  );
}
