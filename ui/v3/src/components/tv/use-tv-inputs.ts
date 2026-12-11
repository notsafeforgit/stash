import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { useCommittedRef } from "@/hooks/use-committed-ref";
import { useOverlayShortcutsBlocked } from "@/components/shortcut-provider";
import { useScenePlayerControls } from "@/components/player/scene-player-controls";
import { DOUBLE_TAP_MAX_MS } from "@/components/player/video-frame-zoom";
import {
  exceedsSpeedHoldMovement,
  resolveHoldPlaybackRate,
  SPEED_HOLD_DELAY_MS,
  SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
  SPEED_HOLD_MOVE_TOLERANCE_PX,
} from "@/components/player/speed-hold";

export type TvInputCommand =
  | { type: "navigate"; direction: -1 | 1 }
  | { type: "seek"; direction: -1 | 1 }
  | {
      type: "action";
      action:
        | "delete"
        | "tags"
        | "fullscreen"
        | "info"
        | "completion"
        | "subtitles"
        | "visibility";
    }
  | { type: "exit-presentation" };

export function useTvInputs({
  surface,
  selectionKey,
  blocked,
  dispatch,
  drag,
  cancelDrag,
}: {
  surface: RefObject<HTMLDivElement | null>;
  selectionKey: string;
  blocked: boolean;
  dispatch: (command: TvInputCommand) => void;
  drag: (offset: number) => void;
  cancelDrag: () => void;
}) {
  const controls = useScenePlayerControls();
  const overlaysBlocked = useOverlayShortcutsBlocked();
  const latest = useCommittedRef({
    blocked,
    dispatch,
    drag,
    cancelDrag,
    selectionKey,
  });
  const hold = useRef<{
    direction: -1 | 1;
    wasPaused: boolean;
    speed: number;
    key: string;
    started: boolean;
    reverseTarget?: number;
    previewing?: boolean;
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reverseTimer = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const tapTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const completedTap = useRef<{
    touch: boolean;
    key: string;
    wasPaused: boolean;
  } | null>(null);
  const cancelTap = useCallback(() => {
    clearTimeout(tapTimer.current);
    completedTap.current = null;
  }, []);
  const endHold = useCallback(() => {
    clearTimeout(timer.current);
    clearInterval(reverseTimer.current);
    const current = hold.current;
    hold.current = null;
    if (current?.started) {
      if (
        current.direction === -1 &&
        current.previewing &&
        current.reverseTarget !== undefined
      ) {
        if (current.key === latest.current.selectionKey) {
          controls.seek(current.reverseTarget);
        } else {
          controls.previewSeek(null);
        }
      }
      // WebKit can finish a rate change using the prior playing state.
      // Restore pause first so releasing a hold cannot resume playback.
      if (current.wasPaused) controls.pause();
      controls.setTemporaryRate(null);
      if (
        !current.wasPaused &&
        current.direction === -1 &&
        current.key === latest.current.selectionKey
      )
        controls.play();
    }
  }, [controls]);
  const startHold = useCallback(
    (direction: -1 | 1, delay = SPEED_HOLD_DELAY_MS) => {
      if (hold.current || latest.current.blocked || overlaysBlocked()) return;
      const state = controls.read();
      hold.current = {
        direction,
        wasPaused: state.paused,
        speed: direction === 1 ? resolveHoldPlaybackRate(state.rate) : 2,
        key: latest.current.selectionKey,
        started: false,
      };
      timer.current = setTimeout(() => {
        const current = hold.current;
        if (!current) return;
        current.started = true;
        if (direction === 1) {
          controls.setTemporaryRate(current.speed);
          controls.play();
        } else {
          controls.pause();
          current.reverseTarget = controls.read().position;
          reverseTimer.current = setInterval(() => {
            const active = hold.current;
            if (!active || active.key !== latest.current.selectionKey) {
              endHold();
              return;
            }
            const nextState = controls.read();
            const nextTarget = Math.max(
              0,
              (active.reverseTarget ?? nextState.position) - active.speed * 0.2,
            );
            active.reverseTarget = nextTarget;
            const buffered = nextState.bufferedRanges.some(
              (r) => nextTarget >= r.start && nextTarget <= r.end,
            );
            if (!buffered || active.previewing) {
              // Avoid 5 full HLS reload-source cycles/sec when holding reverse
              // past backBufferLength; scrub-preview and commit once on release.
              active.previewing = true;
              controls.previewSeek(nextTarget);
            } else {
              controls.seek(nextTarget);
            }
          }, 200);
        }
      }, delay);
    },
    [controls, endHold, overlaysBlocked],
  );
  const tap = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const candidate = completedTap.current;
      cancelTap();
      if (latest.current.blocked || overlaysBlocked()) return;
      // Keyboard and assistive activation have no pointer sequence.
      if (!candidate) {
        if (event.detail === 0) controls.togglePaused();
        return;
      }
      const commit = () => {
        if (
          !latest.current.blocked &&
          !overlaysBlocked() &&
          candidate.key === latest.current.selectionKey
        ) {
          // Preserve the intent from touch-down. A marker can finish while
          // we wait for a second tap; pausing must never turn into replay.
          if (candidate.wasPaused) controls.play();
          else controls.pause();
        }
      };
      // Let the shared zoom recognizer claim a second touch before playing.
      if (candidate.touch)
        tapTimer.current = setTimeout(commit, DOUBLE_TAP_MAX_MS);
      else commit();
    },
    [cancelTap, controls, overlaysBlocked],
  );
  useEffect(() => {
    cancelTap();
    if (
      hold.current &&
      hold.current.key !== selectionKey &&
      (hold.current.direction === -1 || !hold.current.started)
    )
      endHold();
  }, [selectionKey, endHold, cancelTap]);
  const dragHeightRef = useRef(0);
  const dragFeed = useCallback(
    (offset: number) => {
      if (latest.current.blocked || overlaysBlocked()) return;
      if (!dragHeightRef.current) {
        dragHeightRef.current = surface.current?.clientHeight ?? 0;
      }
      const height = dragHeightRef.current;
      latest.current.drag(
        Math.max(-height * 0.8, Math.min(height * 0.8, offset)),
      );
    },
    [surface, overlaysBlocked],
  );
  const finishDrag = useCallback(
    (offset: number) => {
      dragHeightRef.current = 0;
      if (
        !latest.current.blocked &&
        !overlaysBlocked() &&
        Math.abs(offset) > 55
      )
        latest.current.dispatch({
          type: "navigate",
          direction: offset < 0 ? 1 : -1,
        });
      else latest.current.cancelDrag();
    },
    [overlaysBlocked],
  );
  useEffect(() => {
    const element = surface.current;
    if (!element || blocked) return;
    const ignored = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      const control = target.closest(
        "button,a,input,textarea,select,[role=slider],[role=dialog],[role=menu],[contenteditable=true],[data-tv-interactive]",
      );
      return !!control && !control.hasAttribute("data-video-gesture-surface");
    };
    const blockedNow = () => latest.current.blocked || overlaysBlocked();
    const ownsNavigation = (target: EventTarget | null) =>
      target instanceof Element &&
      !!target.closest(
        "input,textarea,select,[role=dialog],[role=menu],[contenteditable=true]",
      );
    let pointer:
      | {
          id: number;
          x: number;
          y: number;
          moved: boolean;
          touch: boolean;
          key: string;
          wasPaused: boolean;
          playback: boolean;
        }
      | undefined;
    const pointers = new Set<number>();
    let wheelLast = 0;
    let wheelTotal = 0;
    let wheelCommitted = false;
    let suppressClick = false;
    const cancel = () => {
      pointer = undefined;
      pointers.clear();
      cancelTap();
      endHold();
      latest.current.cancelDrag();
    };
    const down = (event: PointerEvent) => {
      // Controls such as the scrubber own their release and stop propagation.
      // Tracking those pointers here would leave phantom fingers in the set,
      // causing the next video tap to be discarded as a multitouch gesture.
      suppressClick = false;
      if (
        blockedNow() ||
        ownsNavigation(event.target) ||
        (event.target instanceof Element &&
          event.target.closest("[role=slider]")) ||
        event.button !== 0
      )
        return;
      pointers.add(event.pointerId);
      if (pointers.size > 1) {
        pointer = undefined;
        cancelTap();
        endHold();
        latest.current.cancelDrag();
        return;
      }
      completedTap.current = null;
      pointer = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        moved: false,
        touch: event.pointerType === "touch",
        key: latest.current.selectionKey,
        wasPaused: controls.read().paused,
        playback: !ignored(event.target),
      };
      if (pointer.playback) startHold(1);
    };
    const move = (event: PointerEvent) => {
      if (
        !pointer ||
        event.pointerId !== pointer.id ||
        blockedNow() ||
        event.defaultPrevented
      )
        return;
      if (hold.current?.started) {
        event.preventDefault();
        return;
      }
      const delta = {
        x: event.clientX - pointer.x,
        y: event.clientY - pointer.y,
      };
      if (
        !pointer.moved &&
        !exceedsSpeedHoldMovement(
          pointer.x,
          pointer.y,
          event.clientX,
          event.clientY,
          pointer.touch
            ? SPEED_HOLD_MOVE_TOLERANCE_PX
            : SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
        )
      )
        return;
      cancelTap();
      endHold();
      if (pointer.playback && controls.read().zoomed) {
        pointer = undefined;
        return;
      }
      if (!pointer.moved && Math.abs(delta.x) > Math.abs(delta.y)) {
        pointer = undefined;
        return;
      }
      pointer.moved = true;
      suppressClick = true;
      element.setPointerCapture(event.pointerId);
      event.preventDefault();
      dragFeed(delta.y);
    };
    const up = (event: PointerEvent) => {
      pointers.delete(event.pointerId);
      if (!pointer || pointer.id !== event.pointerId) return;
      const current = pointer;
      pointer = undefined;
      const held = hold.current?.started;
      endHold();
      if (element.hasPointerCapture(event.pointerId))
        element.releasePointerCapture(event.pointerId);
      const delta = {
        x: event.clientX - current.x,
        y: event.clientY - current.y,
      };
      if (held || blockedNow() || event.defaultPrevented) return;
      if (current.moved) {
        event.preventDefault();
        finishDrag(delta.y);
      } else if (current.playback) {
        completedTap.current = {
          touch: current.touch,
          key: current.key,
          wasPaused: current.wasPaused,
        };
      }
    };
    const wheel = (event: WheelEvent) => {
      if (
        blockedNow() ||
        ownsNavigation(event.target) ||
        event.ctrlKey ||
        event.metaKey ||
        (!ignored(event.target) && controls.read().zoomed) ||
        event.defaultPrevented
      )
        return;
      const now = performance.now();
      if (now - wheelLast > 180) {
        wheelCommitted = false;
        wheelTotal = 0;
      }
      wheelLast = now;
      const delta = { x: event.deltaX, y: event.deltaY };
      if (Math.abs(delta.y) < Math.abs(delta.x)) return;
      event.preventDefault();
      wheelTotal +=
        delta.y *
        (event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? element.clientHeight
            : 1);
      if (!wheelCommitted && Math.abs(wheelTotal) > 65) {
        wheelCommitted = true;
        latest.current.dispatch({
          type: "navigate",
          direction: wheelTotal > 0 ? 1 : -1,
        });
      }
    };
    const keyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        blockedNow() ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const key = event.key.toLowerCase();
      if ((key === "arrowup" || key === "arrowdown") && hold.current?.started) {
        hold.current.speed = Math.max(
          0.25,
          Math.min(16, hold.current.speed * (key === "arrowup" ? 2 : 0.5)),
        );
        if (hold.current.direction === 1)
          controls.setTemporaryRate(hold.current.speed);
        event.preventDefault();
        return;
      }
      if (ignored(event.target)) return;
      if (event.repeat) {
        if (key.startsWith("arrow")) event.preventDefault();
        return;
      }
      if (key === "arrowleft" || key === "arrowright")
        startHold(key === "arrowright" ? 1 : -1);
      else if (key === "arrowup" || key === "arrowdown")
        latest.current.dispatch({
          type: "navigate",
          direction: key === "arrowdown" ? 1 : -1,
        });
      else if (key === " ") controls.togglePaused();
      else if (key === "m") controls.toggleMuted();
      else if (key === "escape")
        latest.current.dispatch({ type: "exit-presentation" });
      else {
        const actions = {
          d: "delete",
          e: "tags",
          f: "fullscreen",
          i: "info",
          l: "completion",
          s: "subtitles",
          h: "visibility",
        } as const;
        const matched = Object.entries(actions).find(
          ([shortcut]) => shortcut === key,
        );
        if (!matched) return;
        latest.current.dispatch({ type: "action", action: matched[1] });
      }
      event.preventDefault();
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const active = hold.current;
      endHold();
      if (active && !active.started && !blockedNow())
        latest.current.dispatch({ type: "seek", direction: active.direction });
    };
    element.addEventListener("pointerdown", down);
    element.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    element.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    const unsubscribeZoom = controls.subscribeToZoomGesture(cancel);
    const contextMenu = (event: Event) => {
      if (!ignored(event.target)) event.preventDefault();
    };
    // A drag that began on a button must not activate it on release, even
    // when the pointer ends over that same button or a feed transition cancels.
    const click = (event: MouseEvent) => {
      if (!suppressClick || event.detail === 0) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    element.addEventListener("click", click, true);
    element.addEventListener("contextmenu", contextMenu);
    return () => {
      element.removeEventListener("pointerdown", down);
      element.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      element.removeEventListener("contextmenu", contextMenu);
      element.removeEventListener("click", click, true);
      element.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      unsubscribeZoom();
      cancel();
    };
  }, [
    surface,
    controls,
    overlaysBlocked,
    startHold,
    endHold,
    cancelTap,
    blocked,
    dragFeed,
    finishDrag,
  ]);
  return {
    tap,
    timelinePan: { onDrag: dragFeed, onEnd: finishDrag, onCancel: cancelDrag },
  };
}
