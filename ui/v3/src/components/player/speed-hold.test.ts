import { describe, expect, it } from "vitest";
import {
  exceedsSpeedHoldMovement,
  resolveHoldPlaybackRate,
  SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
  SPEED_HOLD_MOVE_TOLERANCE_PX,
} from "./speed-hold";

describe("resolveHoldPlaybackRate", () => {
  it("uses 2x when playback is slower than 2x or invalid", () => {
    expect(resolveHoldPlaybackRate(0.5)).toBe(2);
    expect(resolveHoldPlaybackRate(1)).toBe(2);
    expect(resolveHoldPlaybackRate(1.5)).toBe(2);
    expect(resolveHoldPlaybackRate(Number.NaN)).toBe(2);
  });

  it("doubles rates at or above 2x and clamps at 16x", () => {
    expect(resolveHoldPlaybackRate(2)).toBe(4);
    expect(resolveHoldPlaybackRate(3)).toBe(6);
    expect(resolveHoldPlaybackRate(4)).toBe(8);
    expect(resolveHoldPlaybackRate(10)).toBe(16);
    expect(resolveHoldPlaybackRate(16)).toBe(16);
  });
});

describe("exceedsSpeedHoldMovement", () => {
  it("uses Euclidean distance against the supplied tolerance", () => {
    expect(
      exceedsSpeedHoldMovement(
        100,
        100,
        111,
        111,
        SPEED_HOLD_MOVE_TOLERANCE_PX,
      ),
    ).toBe(false);
    expect(
      exceedsSpeedHoldMovement(
        100,
        100,
        112,
        112,
        SPEED_HOLD_MOVE_TOLERANCE_PX,
      ),
    ).toBe(true);
    expect(
      exceedsSpeedHoldMovement(
        100,
        100,
        100 + SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
        100,
        SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
      ),
    ).toBe(false);
    expect(
      exceedsSpeedHoldMovement(
        100,
        100,
        100 + SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX + 1,
        100,
        SPEED_HOLD_MOUSE_MOVE_TOLERANCE_PX,
      ),
    ).toBe(true);
  });
});
