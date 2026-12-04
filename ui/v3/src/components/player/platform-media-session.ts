export interface PlatformPlayback {
  paused: boolean;
  ended: boolean;
  currentTime: number;
  duration: number;
  playbackRate: number;
}

export interface PlatformMediaOptions {
  metadata: MediaMetadataInit;
  offsetStart: number;
  duration?: number;
  suspended: boolean;
  seek(time: number): void;
  /** Share explicit play intent and replay behavior with the app controls. */
  play?: () => void;
  /** Share explicit pause intent with the app controls. */
  pause?: () => void;
  next?: () => void;
  previous?: () => void;
}

let owner: symbol | undefined;
const actions = [
  "play",
  "pause",
  "stop",
  "seekto",
  "seekbackward",
  "seekforward",
  "nexttrack",
  "previoustrack",
] as const satisfies readonly MediaSessionAction[];

/** The most recently started player owns OS controls. A paused preview cannot
 * replace it, and an old player's cleanup cannot clear a newer session. */
export function createPlatformMediaSession(
  playback: { state: PlatformPlayback; play(): unknown; pause(): unknown },
  options: () => PlatformMediaOptions,
) {
  const token = Symbol("media-session");
  const session = navigator.mediaSession;
  let wasPlaying = false;
  let handlersBound = false;
  let previousMetadata: MediaMetadataInit | undefined;
  let previousPlaybackState: MediaSessionPlaybackState | undefined;
  let previousNext: (() => void) | null | undefined;
  let previousPrevious: (() => void) | null | undefined;
  let lastPosition:
    | {
        valid: false;
      }
    | {
        valid: true;
        duration: number;
        position: number;
        playbackRate: number;
        playing: boolean;
        updatedAt: number;
      }
    | undefined;
  const handle = (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler | null,
  ) => {
    // Safari exposes MediaSession without supporting every action.
    try {
      session?.setActionHandler(action, handler);
    } catch {}
  };
  const position = () => {
    const config = options();
    const duration = config.duration ?? playback.state.duration;
    return {
      duration,
      position: Math.max(
        0,
        Math.min(duration, config.offsetStart + playback.state.currentTime),
      ),
    };
  };
  const seek = (time: number) => {
    const { duration } = position();
    if (Number.isFinite(time) && Number.isFinite(duration) && duration > 0)
      options().seek(Math.max(0, Math.min(duration, time)));
  };
  const pause = () => {
    const handler = options().pause;
    if (handler) handler();
    else playback.pause();
  };
  const onPlay: MediaSessionActionHandler = () => {
    const handler = options().play;
    if (handler) handler();
    else void Promise.resolve(playback.play()).catch(() => {});
  };
  const onStop: MediaSessionActionHandler = () => {
    pause();
    clear();
  };
  const onSeekTo: MediaSessionActionHandler = (event) => {
    if (event.seekTime !== undefined) seek(event.seekTime);
  };
  const onSeekBackward: MediaSessionActionHandler = (event) =>
    seek(position().position - (event.seekOffset ?? 10));
  const onSeekForward: MediaSessionActionHandler = (event) =>
    seek(position().position + (event.seekOffset ?? 10));
  const resetCache = () => {
    handlersBound = false;
    previousMetadata = undefined;
    previousPlaybackState = undefined;
    previousNext = undefined;
    previousPrevious = undefined;
    lastPosition = undefined;
  };
  const clear = () => {
    if (!session || owner !== token) return;
    owner = undefined;
    for (const action of actions) handle(action, null);
    session.metadata = null;
    session.playbackState = "none";
    try {
      session.setPositionState?.();
    } catch {}
    resetCache();
  };
  const refresh = () => {
    if (!session) return;
    const config = options();
    const playing =
      !config.suspended && !playback.state.paused && !playback.state.ended;
    if (playing && !wasPlaying) {
      owner = token;
      resetCache();
    }
    wasPlaying = playing;
    if (owner !== token) return;
    if (config.suspended) {
      clear();
      return;
    }
    if (
      previousMetadata !== config.metadata &&
      typeof MediaMetadata !== "undefined"
    ) {
      session.metadata = new MediaMetadata(config.metadata);
      previousMetadata = config.metadata;
    }
    const nextPlaybackState: MediaSessionPlaybackState = playing
      ? "playing"
      : "paused";
    if (previousPlaybackState !== nextPlaybackState) {
      session.playbackState = nextPlaybackState;
      previousPlaybackState = nextPlaybackState;
    }
    if (!handlersBound) {
      handle("play", onPlay);
      handle("pause", pause);
      handle("stop", onStop);
      handle("seekto", onSeekTo);
      handle("seekbackward", onSeekBackward);
      handle("seekforward", onSeekForward);
      handlersBound = true;
    }
    const nextHandler = config.next ?? null;
    if (previousNext !== nextHandler) {
      handle("nexttrack", nextHandler);
      previousNext = nextHandler;
    }
    const previousHandler = config.previous ?? null;
    if (previousPrevious !== previousHandler) {
      handle("previoustrack", previousHandler);
      previousPrevious = previousHandler;
    }
    const current = position();
    const valid =
      Number.isFinite(current.duration) &&
      current.duration > 0 &&
      Number.isFinite(current.position);
    if (!valid) {
      if (!lastPosition || lastPosition.valid) {
        try {
          session.setPositionState?.(undefined);
        } catch {}
        lastPosition = { valid: false };
      }
      return;
    }
    const playbackRate =
      playback.state.playbackRate > 0 ? playback.state.playbackRate : 1;
    const now = performance.now();
    // OS MediaSession interpolates position while playing; only publish on
    // state/rate/duration changes or seeks/stalls (>0.5s drift).
    const shouldPublishPosition =
      !lastPosition?.valid ||
      lastPosition.playing !== playing ||
      lastPosition.duration !== current.duration ||
      lastPosition.playbackRate !== playbackRate ||
      (playing
        ? Math.abs(
            current.position -
              (lastPosition.position +
                ((now - lastPosition.updatedAt) / 1000) *
                  lastPosition.playbackRate),
          ) >= 0.5
        : Math.abs(current.position - lastPosition.position) >= 0.05);
    if (shouldPublishPosition) {
      try {
        session.setPositionState?.({
          ...current,
          playbackRate,
        });
      } catch {}
      lastPosition = {
        valid: true,
        duration: current.duration,
        position: current.position,
        playbackRate,
        playing,
        updatedAt: now,
      };
    }
  };
  return { refresh, dispose: clear };
}
