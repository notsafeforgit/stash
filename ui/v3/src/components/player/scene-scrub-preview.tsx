import { useEffect, useRef } from "react";
import { createPreparedScrubPreview } from "./prepared-scrub-preview";

export interface ScrubTimeChannel {
  read: () => number | null;
  subscribe: (listener: (time: number | null) => void) => () => void;
}

export interface ScrubPendingStore {
  get: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

/** A passive surface in the normal zoom layer, outside the main media store. */
export function SceneScrubPreview({
  sceneId,
  source,
  keyframes,
  time,
  channel,
  start,
  end,
  offset,
  backgroundPrepare = true,
  onFailure,
  onReady,
}: {
  sceneId: string;
  source: string;
  /** Keyframe index, still and batch endpoints; null leaves stills off. */
  keyframes: { index: string; still: string; batch: string } | null;
  time?: number | null;
  /** Imperative scrub-time subscription so pointermove never re-renders ScenePlayer. */
  channel?: ScrubTimeChannel;
  start: number;
  end: number;
  offset: number;
  backgroundPrepare?: boolean;
  onFailure: () => void;
  onReady: (time: number | null) => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<ReturnType<
    typeof createPreparedScrubPreview
  > | null>(null);
  const keyframeIndex = keyframes?.index ?? null;
  const keyframeStill = keyframes?.still ?? null;
  const keyframeBatch = keyframes?.batch ?? null;

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const controller = createPreparedScrubPreview({
      surface,
      sceneId,
      source,
      keyframes:
        keyframeIndex && keyframeStill && keyframeBatch
          ? { index: keyframeIndex, still: keyframeStill, batch: keyframeBatch }
          : null,
      start,
      end,
      offset,
      backgroundPrepare,
      onFailure,
      onReady,
    });
    controllerRef.current = controller;
    if (channel) {
      const current = channel.read();
      if (current !== null) controller.preview(current);
      const unsubscribe = channel.subscribe((next) => controller.preview(next));
      return () => {
        unsubscribe();
        controllerRef.current = null;
        controller.dispose();
      };
    }
    return () => {
      controllerRef.current = null;
      controller.dispose();
    };
  }, [
    sceneId,
    source,
    keyframeIndex,
    keyframeStill,
    keyframeBatch,
    start,
    end,
    offset,
    backgroundPrepare,
    channel,
    onFailure,
    onReady,
  ]);
  // The controller is replaced when its owner/source changes, even if the
  // pointer is still at the same timestamp; pass that timestamp to the new one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: synchronize the replacement controller
  useEffect(() => {
    if (channel) return;
    controllerRef.current?.preview(time ?? null);
  }, [
    channel,
    time,
    sceneId,
    source,
    keyframeIndex,
    keyframeStill,
    keyframeBatch,
    start,
    end,
    offset,
    backgroundPrepare,
    onFailure,
    onReady,
  ]);

  return (
    <div
      ref={surfaceRef}
      data-scrub-surface
      aria-hidden
      className="absolute inset-0 pointer-events-none bg-black"
      style={{ opacity: 0 }}
    />
  );
}
