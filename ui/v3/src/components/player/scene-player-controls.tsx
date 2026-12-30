import {
  createContext,
  useContext,
  useMemo,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type { CreatePlayerResult, VideoPlayerStore } from "@videojs/react";
import { useCommittedRef } from "@/hooks/use-committed-ref";
import type { PlayerSource } from "./player-utils";
import type { PlaybackRange } from "@/core/marker-range";
import { createBufferedRangesReader } from "./buffered-ranges";
import { getQualityMenuSources } from "./player-quality-options";
import type { ScrubPendingStore } from "./scene-scrub-preview";

export interface ScenePlayerState {
  paused: boolean;
  muted: boolean;
  volume: number;
  rate: number;
  position: number;
  /** Scene time held steady through a seek or source transition. */
  displayPosition: number;
  /** Separate buffered intervals in scene time, including gaps and eviction. */
  bufferedRanges: readonly PlaybackRange[];
  ready: boolean;
  previewPending: boolean;
  zoomed: boolean;
  error: string | null;
  canPip: boolean;
}
export interface ScenePlayerCommands {
  read: () => Readonly<ScenePlayerState>;
  play: () => void;
  pause: () => void;
  togglePaused: () => void;
  seek: (sceneTime: number) => void;
  /** Preview buffered frames while dragging; null cancels the preview. */
  previewSeek: (sceneTime: number | null) => void;
  seekBy: (seconds: number) => void;
  setVolume: (volume: number) => void;
  toggleMuted: () => void;
  setRate: (rate: number) => void;
  /** A held rate is restored on null and never becomes a saved preference. */
  setTemporaryRate: (rate: number | null) => void;
  subscribeToZoomGesture: (cancel: () => void) => () => void;
  setCaption: (index: number | null) => void;
  toggleCaptions: () => void;
  selectSource: (src: string) => void;
  resetQuality: () => void;
  retry: () => void;
  resetZoom: () => void;
  togglePip: () => void;
}
type ControlContext = {
  commands: ScenePlayerCommands;
  readKey: <K extends keyof ScenePlayerState>(key: K) => ScenePlayerState[K];
  subscribe: (listener: () => void) => () => void;
};
const Context = createContext<ControlContext | null>(null);
const SourcesContext = createContext<{
  sources: readonly PlayerSource[];
  activeSource: PlayerSource | null;
} | null>(null);

export function useScenePlayerControls() {
  const value = useContext(Context);
  if (!value) throw new Error("Scene player controls require a ScenePlayer");
  return value.commands;
}
export function useScenePlayerValue<K extends keyof ScenePlayerState>(
  key: K,
): ScenePlayerState[K] {
  const value = useContext(Context);
  if (!value) throw new Error("Scene player state requires a ScenePlayer");
  return useSyncExternalStore(value.subscribe, () => value.readKey(key));
}
export function useScenePlayerSourcesMenu() {
  const value = useContext(SourcesContext);
  if (!value) throw new Error("Scene player sources require a ScenePlayer");
  return value;
}

/** Library adaptation lives here. TV receives only semantic commands and
 * stable snapshots; it cannot reach adapters, native fullscreen or stores. */
export function ScenePlayerControlsProvider({
  Player,
  children,
  ...options
}: {
  Player: CreatePlayerResult<VideoPlayerStore>;
  children: ReactNode;
  offsetStart: number;
  duration: number;
  range?: PlaybackRange;
  ready: boolean;
  previewPendingStore: ScrubPendingStore;
  zoomed: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  reloading: boolean;
  seekDisplayTarget: number | null;
  sources: PlayerSource[];
  activeSource: PlayerSource | null;
  seek: (position: number) => void;
  previewSeek: (position: number | null) => void;
  seekBy: (seconds: number) => void;
  play: () => void;
  pause: () => void;
  togglePaused: () => void;
  selectSource: (source: PlayerSource) => void;
  resetQuality: () => void;
  retry: () => void;
  resetZoom: () => void;
  temporaryRateChanged: (rate: number | null) => void;
  subscribeToZoomGesture: (cancel: () => void) => () => void;
}) {
  const store = Player.usePlayer();
  const [listeners] = useState(() => new Set<() => void>());
  const latest = useCommittedRef(options);
  // Presentation options commit independently of media events. Notify
  // subscribers only when one of the exposed state fields actually changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: notify subscribers when exposed presentation state changes
  useLayoutEffect(() => {
    for (const notify of listeners) notify();
  }, [
    listeners,
    options.offsetStart,
    options.ready,
    options.previewPendingStore,
    options.zoomed,
    options.reloading,
    options.seekDisplayTarget,
  ]);
  useLayoutEffect(
    () =>
      options.previewPendingStore.subscribe(() => {
        for (const notify of listeners) notify();
      }),
    [listeners, options.previewPendingStore],
  );
  const value = useMemo<ControlContext>(() => {
    let originalRate: number | undefined;
    const readBufferedRanges = createBufferedRangesReader();
    const tracks = () =>
      latest.current.rootRef.current?.querySelector("video")?.textTracks;
    const setCaption = (index: number | null) => {
      const list = tracks();
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const track = list[i];
        if (track) track.mode = i === index ? "showing" : "disabled";
      }
    };
    const readKey = <K extends keyof ScenePlayerState>(
      key: K,
    ): ScenePlayerState[K] => {
      switch (key) {
        case "paused":
          return store.state.paused as ScenePlayerState[K];
        case "muted":
          return store.state.muted as ScenePlayerState[K];
        case "volume":
          return store.state.volume as ScenePlayerState[K];
        case "rate":
          return store.state.playbackRate as ScenePlayerState[K];
        case "position":
          return (latest.current.offsetStart +
            store.state.currentTime) as ScenePlayerState[K];
        case "displayPosition":
          return (latest.current.seekDisplayTarget ??
            (latest.current.reloading
              ? latest.current.offsetStart
              : latest.current.offsetStart +
                store.state.currentTime)) as ScenePlayerState[K];
        case "bufferedRanges":
          return readBufferedRanges(
            latest.current.reloading ? [] : store.state.buffered,
            latest.current.offsetStart,
          ) as ScenePlayerState[K];
        case "ready":
          return latest.current.ready as ScenePlayerState[K];
        case "previewPending":
          return latest.current.previewPendingStore.get() as ScenePlayerState[K];
        case "zoomed":
          return latest.current.zoomed as ScenePlayerState[K];
        case "error":
          return (store.state.error?.message ?? null) as ScenePlayerState[K];
        case "canPip":
          return (store.state.pictureInPictureAvailability ===
            "available") as ScenePlayerState[K];
      }
    };
    return {
      readKey,
      subscribe: (listener) => {
        listeners.add(listener);
        const unsubscribe = store.subscribe(listener);
        return () => {
          listeners.delete(listener);
          unsubscribe();
        };
      },
      commands: {
        read: () => ({
          paused: store.state.paused,
          muted: store.state.muted,
          volume: store.state.volume,
          rate: store.state.playbackRate,
          position: latest.current.offsetStart + store.state.currentTime,
          displayPosition:
            latest.current.seekDisplayTarget ??
            (latest.current.reloading
              ? latest.current.offsetStart
              : latest.current.offsetStart + store.state.currentTime),
          bufferedRanges: readBufferedRanges(
            latest.current.reloading ? [] : store.state.buffered,
            latest.current.offsetStart,
          ),
          ready: latest.current.ready,
          previewPending: latest.current.previewPendingStore.get(),
          zoomed: latest.current.zoomed,
          error: store.state.error?.message ?? null,
          canPip: store.state.pictureInPictureAvailability === "available",
        }),
        play: () => latest.current.play(),
        pause: () => latest.current.pause(),
        togglePaused: () => latest.current.togglePaused(),
        seekBy: (seconds) => latest.current.seekBy(seconds),
        previewSeek: (position) => latest.current.previewSeek(position),
        seek: (position) => {
          if (!Number.isFinite(position)) return;
          const { range, duration, seek } = latest.current;
          seek(
            Math.max(
              range?.start ?? 0,
              Math.min(position, range?.end ?? duration),
            ),
          );
        },
        setVolume: (volume) => {
          if (Number.isFinite(volume))
            store.setVolume(Math.max(0, Math.min(1, volume)));
        },
        toggleMuted: () => store.setMuted(!store.state.muted),
        setRate: (rate) => {
          if (Number.isFinite(rate) && rate >= 0.25 && rate <= 16)
            store.setPlaybackRate(rate);
        },
        setTemporaryRate: (rate) => {
          if (rate === null) {
            if (originalRate !== undefined && store.target)
              store.setPlaybackRate(originalRate);
            originalRate = undefined;
            latest.current.temporaryRateChanged(null);
          } else if (Number.isFinite(rate) && rate >= 0.25 && rate <= 16) {
            originalRate ??= store.state.playbackRate;
            latest.current.temporaryRateChanged(rate);
            store.setPlaybackRate(rate);
          }
        },
        subscribeToZoomGesture: (cancel) =>
          latest.current.subscribeToZoomGesture(cancel),
        setCaption,
        toggleCaptions: () => {
          const list = tracks();
          setCaption(
            list && Array.from(list).some((track) => track.mode === "showing")
              ? null
              : 0,
          );
        },
        selectSource: (src) => {
          const source = latest.current.sources.find(
            (item) => item.src === src,
          );
          if (source) latest.current.selectSource(source);
        },
        resetQuality: () => latest.current.resetQuality(),
        retry: () => latest.current.retry(),
        resetZoom: () => latest.current.resetZoom(),
        togglePip: () => {
          if (store.state.pictureInPictureAvailability === "available")
            void (
              store.state.isPictureInPicture
                ? store.exitPictureInPicture()
                : store.requestPictureInPicture()
            ).catch(() => {});
        },
      },
    };
  }, [store, listeners]);
  const sources = useMemo(
    () => ({
      sources: getQualityMenuSources(options.sources, options.activeSource),
      activeSource: options.activeSource,
    }),
    [options.sources, options.activeSource],
  );
  return (
    <Context.Provider value={value}>
      <SourcesContext.Provider value={sources}>
        {children}
      </SourcesContext.Provider>
    </Context.Provider>
  );
}
