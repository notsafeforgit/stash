// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createScrubStream,
  scrubKeyframeURLs,
  scrubStreamURL,
} from "./scrub-stream";

const { instances } = vi.hoisted(() => ({
  instances: [] as {
    config: Record<string, unknown>;
    hasEnoughToStart: boolean;
    source: string;
    startLoad: ReturnType<typeof vi.fn>;
    stopLoad: ReturnType<typeof vi.fn>;
    recoverMediaError: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    events: Map<string, (...args: unknown[]) => void>;
  }[],
}));
vi.mock("@videojs/hlsjs-video", () => ({
  Hls: class {
    static isSupported = () => true;
    static Events = {
      MANIFEST_PARSED: "manifest",
      FRAG_BUFFERED: "buffered",
      ERROR: "error",
    };
    static ErrorTypes = { MEDIA_ERROR: "mediaError" };
    config: Record<string, unknown>;
    hasEnoughToStart = true;
    source = "";
    events = new Map<string, (...args: unknown[]) => void>();
    startLoad = vi.fn();
    stopLoad = vi.fn();
    recoverMediaError = vi.fn();
    destroy = vi.fn();
    constructor(config: Record<string, unknown> = {}) {
      this.config = config;
      instances.push(this);
    }
    on(event: string, callback: (...args: unknown[]) => void) {
      this.events.set(event, callback);
    }
    attachMedia() {}
    loadSource(source: string) {
      this.source = source;
    }
  },
}));

const source =
  "https://stash.test/scene/example/stream.scrub.master.m3u8?resolution=LOW";
const beacon = vi.fn();
const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  instances.length = 0;
  beacon.mockReset().mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    value: beacon,
  });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function fixture() {
  const video = document.createElement("video");
  const frames = vi.fn();
  const failure = vi.fn();
  const controller = createScrubStream(
    video,
    "example",
    source,
    frames,
    failure,
  );
  cleanup.push(controller.dispose);
  return { video, frames, failure, ...controller };
}

it("requires a library HLS endpoint and preserves authorization without inheriting the main session or clip bounds", () => {
  const url = new URL(
    scrubStreamURL([
      {
        url: "https://stash.test/base/scene/uuid/stream.hevc.master.m3u8?apikey=test-key&start=40&end=60&stream_session=main&resolution=ORIGINAL",
      },
    ])!,
  );
  expect(url.pathname).toBe("/base/scene/uuid/stream.scrub.master.m3u8");
  expect([...url.searchParams]).toEqual([
    ["apikey", "test-key"],
    ["resolution", "LOW"],
  ]);
  expect(
    scrubStreamURL([
      { url: "blob:https://stash.test/offline" },
      { url: "https://stash.test/share/token/media/scene/stream.master.m3u8" },
    ]),
  ).toBeNull();
});

it("derives keyframe endpoints from the same authenticated library stream only", () => {
  const urls = scrubKeyframeURLs([
    { url: "blob:https://stash.test/offline" },
    {
      url: "https://stash.test/base/scene/uuid/stream.master.m3u8?apikey=test-key&start=40&end=60&stream_session=main&v3_hls=1&resolution=ORIGINAL",
    },
  ])!;
  const index = new URL(urls.index);
  const still = new URL(urls.still);
  const batch = new URL(urls.batch);
  expect(index.pathname).toBe("/base/scene/uuid/keyframes");
  expect(still.pathname).toBe("/base/scene/uuid/keyframe");
  expect(batch.pathname).toBe("/base/scene/uuid/keyframes/stills");
  for (const url of [index, still, batch])
    expect([...url.searchParams]).toEqual([["apikey", "test-key"]]);
  for (const streams of [
    [{ url: "blob:https://stash.test/offline" }],
    [{ url: "https://stash.test/share/token/media/scene/stream.master.m3u8" }],
    [{ url: "https://stash.test/share/token/scene/uuid/stream" }],
    [{ url: "https://stash.test/scene/uuid/stream" }],
    [{ url: "not a url" }],
    [],
  ])
    expect(scrubKeyframeURLs(streams)).toBeNull();
});

it("does no work on a quick gesture and throttles unbuffered positions under an independent owner", () => {
  const f = fixture();
  f.preview(10);
  vi.advanceTimersByTime(100);
  f.preview(null);
  vi.advanceTimersByTime(200);
  expect(instances).toHaveLength(0);
  f.preview(20);
  vi.advanceTimersByTime(100);
  f.preview(40);
  vi.advanceTimersByTime(180);
  expect(instances).toHaveLength(1);
  const url = new URL(instances[0]!.source);
  expect(url.searchParams.get("start")).toBe("40");
  expect(url.searchParams.get("stream_session")).toMatch(/^[a-f\d-]{36}$/);
  instances[0]!.events.get("manifest")?.();
  expect(instances[0]!.startLoad).toHaveBeenLastCalledWith(40);
  f.preview(null);
  expect(instances[0]!.stopLoad).toHaveBeenCalled();
  f.dispose();
  const stopped = new URL(beacon.mock.calls.at(-1)![0] as string);
  expect(stopped.searchParams.get("stream_session")).toBe(
    url.searchParams.get("stream_session"),
  );
  expect(stopped.searchParams.get("release")).toBe("1");
});

it("reuses buffered frames without another download, then releases idle media and owns a fresh session on reuse", () => {
  const f = fixture();
  f.preview(40);
  vi.advanceTimersByTime(180);
  Object.defineProperties(f.video, {
    readyState: { get: () => 4 },
    buffered: { get: () => ({ length: 1, start: () => 38, end: () => 50 }) },
  });
  f.video.dispatchEvent(new Event("loadedmetadata"));
  f.preview(40.2);
  f.video.dispatchEvent(new Event("seeked"));
  expect(f.video.currentTime).toBe(40.2);
  expect(f.frames).toHaveBeenLastCalledWith(true, 40.2);
  expect(instances).toHaveLength(1);
  expect(instances[0]!.startLoad).not.toHaveBeenCalled();
  f.preview(null);
  vi.advanceTimersByTime(20_000);
  f.preview(41);
  expect(instances).toHaveLength(1);
  f.preview(null);
  vi.advanceTimersByTime(30_000);
  expect(instances[0]!.destroy).toHaveBeenCalledOnce();
  expect(f.video.hasAttribute("src")).toBe(false);
  f.preview(60);
  vi.advanceTimersByTime(180);
  expect(instances).toHaveLength(2);
  expect(instances[1]!.source).not.toBe(instances[0]!.source);
});

it("starts requests during continuous motion without waiting for a quiet pointer", () => {
  const f = fixture();
  for (const target of [10, 20, 30, 40, 50, 60]) {
    f.preview(target);
    vi.advanceTimersByTime(40);
  }
  expect(instances).toHaveLength(1);
  expect(new URL(instances[0]!.source).searchParams.get("start")).toBe("30");
  expect(instances[0]!.startLoad).toHaveBeenLastCalledWith(60);
});

it("stops loading once the requested frame is decoded and resumes for the next target", () => {
  const f = fixture();
  f.preview(40);
  vi.advanceTimersByTime(120);
  Object.defineProperties(f.video, {
    readyState: { get: () => 4 },
    buffered: { get: () => ({ length: 1, start: () => 38, end: () => 50 }) },
  });
  f.video.currentTime = 40;
  f.video.dispatchEvent(new Event("loadedmetadata"));
  f.video.dispatchEvent(new Event("loadeddata"));
  expect(f.frames).toHaveBeenLastCalledWith(true, 40);
  expect(instances[0]!.stopLoad).toHaveBeenCalled();
  f.preview(40.5);
  f.video.dispatchEvent(new Event("seeked"));
  expect(f.frames).toHaveBeenLastCalledWith(true, 40.5);
  f.release();
  expect(instances[0]!.destroy).toHaveBeenCalledOnce();
});

it("leaves first-fragment positioning with hls.js until its append is complete", async () => {
  const f = fixture();
  f.preview(0.16);
  vi.advanceTimersByTime(120);
  instances[0]!.hasEnoughToStart = false;
  Object.defineProperty(f.video, "readyState", { get: () => 3 });
  f.video.dispatchEvent(new Event("loadedmetadata"));
  f.video.dispatchEvent(new Event("loadeddata"));
  expect(f.video.currentTime).toBe(0);
  expect(f.frames).not.toHaveBeenCalled();
  expect(instances[0]!.stopLoad).not.toHaveBeenCalled();
  instances[0]!.hasEnoughToStart = true;
  f.video.currentTime = 0.16;
  instances[0]!.events.get("buffered")?.();
  await Promise.resolve();
  expect(f.frames).toHaveBeenLastCalledWith(true, 0.16);
  f.release();
  f.video.dispatchEvent(new Event("error"));
  expect(f.failure).not.toHaveBeenCalled();
});

it("recovers one decoder failure under the same lease and stops after a repeated failure", () => {
  const f = fixture();
  f.preview(0.086);
  vi.advanceTimersByTime(120);
  const engine = instances[0]!;
  f.video.dispatchEvent(new Event("error"));
  engine.events.get("error")?.("error", { fatal: true, type: "mediaError" });
  f.preview(9.12);
  vi.advanceTimersByTime(100);
  expect(engine.recoverMediaError).toHaveBeenCalledOnce();
  expect(engine.startLoad).toHaveBeenLastCalledWith(9.12);
  expect(instances).toHaveLength(1);
  expect(beacon).not.toHaveBeenCalled();
  expect(f.failure).not.toHaveBeenCalled();
  // Failure before the replacement even reaches metadata must also terminate.
  f.video.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(200);
  expect(engine.recoverMediaError).toHaveBeenCalledOnce();
  expect(engine.destroy).toHaveBeenCalledOnce();
  expect(f.failure).toHaveBeenCalledOnce();
});

it("cancels decoder recovery when the preview is released", () => {
  const f = fixture();
  f.preview(0.086);
  vi.advanceTimersByTime(120);
  f.video.dispatchEvent(new Event("error"));
  f.release();
  vi.advanceTimersByTime(200);
  expect(instances[0]!.recoverMediaError).not.toHaveBeenCalled();
  expect(instances[0]!.destroy).toHaveBeenCalledOnce();
  expect(f.failure).not.toHaveBeenCalled();
});

it("disposes failed downloads instead of looping requests, and cancels pending work on backgrounding", () => {
  const f = fixture();
  f.preview(50);
  vi.advanceTimersByTime(180);
  instances[0]!.events.get("error")?.("error", { fatal: true });
  expect(f.failure).toHaveBeenCalledOnce();
  f.preview(80);
  vi.advanceTimersByTime(500);
  expect(instances).toHaveLength(1);
  const next = fixture();
  next.preview(10);
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(500);
  expect(instances).toHaveLength(1);
});

it("prefers ManagedMediaSource for hls.js and keeps native HLS fallback warm briefly between drags", async () => {
  const f = fixture();
  f.preview(20);
  vi.advanceTimersByTime(120);
  expect(instances[0]!.config.preferManagedMediaSource).toBe(true);
  f.dispose();

  const { Hls } = await import("@videojs/hlsjs-video");
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const native = fixture();
  vi.spyOn(native.video, "canPlayType").mockReturnValue("maybe");
  native.preview(30);
  vi.advanceTimersByTime(120);
  expect(native.video.getAttribute("src")).toContain("start=30");
  // Releasing the finger keeps the native stream warm for quick follow-up drags.
  native.preview(null);
  vi.advanceTimersByTime(10_000);
  expect(native.video.hasAttribute("src")).toBe(true);
  // After the idle window expires, the native session is released.
  vi.advanceTimersByTime(5000);
  expect(native.video.hasAttribute("src")).toBe(false);
});

it("fires warm unbuffered seeks on the leading edge and supports immediate settled seeks", () => {
  const f = fixture();
  // Immediate settled seek bypasses the 120 ms cold-start guard.
  f.preview(25, true);
  expect(instances).toHaveLength(1);
  expect(new URL(instances[0]!.source).searchParams.get("start")).toBe("25");

  // Rapid update within 120 ms still coalesces onto the remaining throttle window.
  vi.advanceTimersByTime(40);
  f.preview(35);
  expect(instances[0]!.startLoad).not.toHaveBeenCalled();
  vi.advanceTimersByTime(80);
  expect(instances[0]!.startLoad).toHaveBeenLastCalledWith(35);

  // After >= 120 ms quiet on a warm session, crossing an unbuffered edge fires immediately.
  vi.advanceTimersByTime(150);
  f.preview(55);
  expect(instances[0]!.startLoad).toHaveBeenLastCalledWith(55);
});

it("re-seeks when fine-grained scrubbing advances less than 50 ms during a pending seek", () => {
  const f = fixture();
  f.preview(40, true);
  let seeking = false;
  let current = 40;
  const seeks: number[] = [];
  Object.defineProperties(f.video, {
    readyState: { get: () => 4 },
    seeking: { get: () => seeking },
    buffered: { get: () => ({ length: 1, start: () => 38, end: () => 50 }) },
    currentTime: {
      get: () => current,
      set: (value: number) => {
        current = value;
        seeking = true;
        seeks.push(value);
      },
    },
  });
  f.video.dispatchEvent(new Event("loadedmetadata"));

  // Start seeking to 40.10, then nudge 30 ms (< 50 ms tolerance) while still decoding.
  f.preview(40.1);
  expect(seeks).toEqual([40.1]);
  f.preview(40.13);
  expect(seeks).toEqual([40.1]);

  // First seek completes at 40.10; controller must re-seek to 40.13 rather than accepting stale 40.10.
  seeking = false;
  f.video.dispatchEvent(new Event("seeked"));
  expect(seeks).toEqual([40.1, 40.13]);
  expect(f.frames).not.toHaveBeenCalled();

  seeking = false;
  f.video.dispatchEvent(new Event("seeked"));
  expect(f.frames).toHaveBeenLastCalledWith(true, 40.13);
});

it("supersedes an in-flight unbuffered leading-edge seek when landing back in a buffered range", () => {
  const f = fixture();
  f.preview(9, true);
  let seeking = false;
  let current = 3;
  const seeks: number[] = [];
  const ranges: [number, number][] = [
    [2, 4],
    [8, 10],
  ];
  Object.defineProperties(f.video, {
    readyState: { get: () => 4 },
    seeking: { get: () => seeking },
    buffered: {
      get: () => ({
        length: ranges.length,
        start: (index: number) => ranges[index]![0],
        end: (index: number) => ranges[index]![1],
      }),
    },
    currentTime: {
      get: () => current,
      set: (value: number) => {
        current = value;
        seeking = true;
        seeks.push(value);
      },
    },
  });
  f.video.dispatchEvent(new Event("loadedmetadata"));

  // Quiet period expires, then pointer sweeps across an unbuffered gap (4.8 -> 6.6)
  // before landing on a previously buffered target (8.4) while the 4.8 seek is pending.
  vi.advanceTimersByTime(150);
  f.preview(4.8);
  expect(instances[0]!.startLoad).toHaveBeenLastCalledWith(4.8);
  expect(seeks).toEqual([4.8]);
  expect(seeking).toBe(true);

  f.preview(6.6);
  f.preview(8.4);
  expect(instances[0]!.stopLoad).toHaveBeenCalled();
  expect(seeks).toEqual([4.8, 8.4]);

  seeking = false;
  f.video.dispatchEvent(new Event("seeked"));
  expect(f.frames).toHaveBeenLastCalledWith(true, 8.4);
});
