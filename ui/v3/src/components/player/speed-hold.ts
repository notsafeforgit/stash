import { TOUCH_HOLD_MOVE_TOLERANCE_PX } from "./touch-tap";

export const SPEED_HOLD_DELAY_MS = 350;
export const SPEED_HOLD_MOVE_TOLERANCE_PX = TOUCH_HOLD_MOVE_TOLERANCE_PX;
export const SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX = 10;
export const MAX_HOLD_PLAYBACK_RATE = 16;

/** Jump to 2x from normal/slower speeds; double already-fast speeds up to 16x. */
export function resolveHoldPlaybackRate(currentRate: number): number {
  if (!Number.isFinite(currentRate) || currentRate < 2) return 2;
  return Math.min(MAX_HOLD_PLAYBACK_RATE, currentRate * 2);
}

export function exceedsSpeedHoldMovement(
  startX: number,
  startY: number,
  x: number,
  y: number,
  tolerancePx: number = SPEED_HOLD_MOVE_TOLERANCE_PX,
): boolean {
  return Math.hypot(x - startX, y - startY) > tolerancePx;
}
