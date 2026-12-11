// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { Container, createPlayer } from "@videojs/react";
import { Video, videoFeatures } from "@videojs/react/video";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import messages from "@/locales/en-GB.json";
import flattenMessages from "@/utils/flatten-messages";
import { PlayerControls } from "./player-controls";
import { SPEED_HOLD_DELAY_MS } from "./speed-hold";

const Player = createPlayer({ features: videoFeatures });
const noop = () => {};
const playerMessages = flattenMessages(messages);

let container: HTMLDivElement;
let root: Root;
const onError = vi.fn();
const onTemporaryPlaybackRateChange = vi.fn();

function PlayerSession() {
  return (
    <IntlProvider locale="en-GB" messages={playerMessages}>
      <Player.Player>
        <Container>
          <Video />
          <PlayerControls
            Player={Player}
            sources={[]}
            activeSource={null}
            onSourceChange={noop}
            markers={[]}
            fileDuration={60}
            offsetStart={0}
            onSeek={noop}
            onSeekBy={noop}
            onPause={noop}
            playbackMode="advance"
            canAdvance
            onCyclePlaybackMode={noop}
            onTemporaryPlaybackRateChange={onTemporaryPlaybackRateChange}
          />
        </Container>
      </Player.Player>
    </IntlProvider>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container, { onUncaughtError: onError });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function video() {
  const element = container.querySelector("video");
  if (!element) throw new Error("Missing player video");
  return element;
}

it("mutes and restores sound through the player controls", async () => {
  await act(async () => root.render(<PlayerSession />));
  for (const [label, muted] of [
    ["Mute", true],
    ["Unmute", false],
  ] as const) {
    const button = container.querySelector(`button[aria-label="${label}"]`);
    if (!(button instanceof HTMLButtonElement))
      throw new Error(`Missing ${label} button`);
    await act(async () => button.click());
    expect(video().muted).toBe(muted);
  }
  expect(onError).not.toHaveBeenCalled();
});

it("enters and exits Safari picture-in-picture through the current player API", async () => {
  const prototype = HTMLVideoElement.prototype;
  const keys = ["webkitPresentationMode", "webkitSetPresentationMode"];
  const descriptors = keys.map((key) =>
    Object.getOwnPropertyDescriptor(prototype, key),
  );
  const modes: string[] = [];
  Object.defineProperties(prototype, {
    webkitPresentationMode: {
      configurable: true,
      get(this: HTMLVideoElement) {
        return this.dataset.presentationMode ?? "inline";
      },
    },
    webkitSetPresentationMode: {
      configurable: true,
      value(this: HTMLVideoElement, mode: string) {
        modes.push(mode);
        this.dataset.presentationMode = mode;
        this.dispatchEvent(new Event("webkitpresentationmodechanged"));
      },
    },
  });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(
    HTMLMediaElement.HAVE_METADATA,
  );
  try {
    await act(async () => root.render(<PlayerSession />));
    for (const action of ["Enter", "Exit"]) {
      const button = container.querySelector(
        `button[aria-label="${action} picture-in-picture"]`,
      );
      if (!(button instanceof HTMLButtonElement))
        throw new Error(`Missing ${action} picture-in-picture button`);
      await act(async () => button.click());
    }
    expect(modes).toEqual(["picture-in-picture", "inline"]);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    keys.forEach((key, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(prototype, key, descriptor);
      else Reflect.deleteProperty(prototype, key);
    });
  }
});

it("offers AirPlay only when Video.js reports an available target", async () => {
  const picker = vi.fn();
  const remoteDescriptor = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    "remote",
  );
  const remote = Object.assign(new EventTarget(), {
    state: "disconnected",
    prompt: picker,
  });
  Object.defineProperty(HTMLMediaElement.prototype, "remote", {
    configurable: true,
    value: remote,
  });
  const audioDescriptor = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    "audioTracks",
  );
  const audioTracks = Object.assign(new EventTarget(), {
    length: 0,
    [Symbol.iterator]: () => [][Symbol.iterator](),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", {
    configurable: true,
    value: audioTracks,
  });
  Object.defineProperty(
    HTMLMediaElement.prototype,
    "webkitShowPlaybackTargetPicker",
    { configurable: true, value: picker },
  );
  Object.defineProperty(
    HTMLMediaElement.prototype,
    "webkitCurrentPlaybackTargetIsWireless",
    { configurable: true, value: false },
  );
  vi.stubGlobal("WebKitPlaybackTargetAvailabilityEvent", Event);
  try {
    await act(async () => root.render(<PlayerSession />));
    const availability = async (value: string) => {
      const event = new Event("webkitplaybacktargetavailabilitychanged");
      Object.defineProperty(event, "availability", { value });
      await act(async () => video().dispatchEvent(event));
    };
    await availability("available");
    const button = container.querySelector('button[aria-label="AirPlay"]');
    if (!(button instanceof HTMLButtonElement))
      throw new Error("Missing AirPlay button");
    expect(button.hidden).toBe(false);
    await act(async () => button.click());
    expect(picker).toHaveBeenCalledOnce();
    await availability("not-available");
    expect(button.isConnected).toBe(false);
  } finally {
    if (remoteDescriptor)
      Object.defineProperty(
        HTMLMediaElement.prototype,
        "remote",
        remoteDescriptor,
      );
    else Reflect.deleteProperty(HTMLMediaElement.prototype, "remote");
    if (audioDescriptor)
      Object.defineProperty(
        HTMLMediaElement.prototype,
        "audioTracks",
        audioDescriptor,
      );
    else Reflect.deleteProperty(HTMLMediaElement.prototype, "audioTracks");
    Reflect.deleteProperty(
      HTMLMediaElement.prototype,
      "webkitShowPlaybackTargetPicker",
    );
    Reflect.deleteProperty(
      HTMLMediaElement.prototype,
      "webkitCurrentPlaybackTargetIsWireless",
    );
  }
});

async function startHold() {
  await act(async () => root.render(<PlayerSession key="first" />));
  const media = video();
  await act(async () => {
    media.currentTime = 1;
    media.playbackRate = 1.25;
    media.dispatchEvent(new Event("play"));
    media.dispatchEvent(new Event("ratechange"));
  });
  const overlay = container.querySelector('[class*="pointer:coarse"]');
  if (!overlay) throw new Error("Missing touch controls");
  const start = new Event("touchstart", { bubbles: true });
  Object.defineProperty(start, "touches", {
    value: [{ clientX: 100, clientY: 100 }],
  });
  await act(async () => {
    overlay.dispatchEvent(start);
  });
  return { media, overlay };
}

it("restores the previous speed when a hold is released on a live player", async () => {
  const { media, overlay } = await startHold();
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
  expect(media.playbackRate).toBe(2);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(2);

  await act(async () => {
    overlay.dispatchEvent(new Event("touchend", { bubbles: true }));
  });
  expect(media.playbackRate).toBe(1.25);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(null);
  expect(onError).not.toHaveBeenCalled();
});

it("can replace the player while 2× is held without interrupting the next player", async () => {
  const { media } = await startHold();
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
  expect(media.playbackRate).toBe(2);

  // The lightbox replaces the active player on scene and marker advance.
  // The previous media detaches before the controls' passive cleanup runs.
  await act(async () => root.render(<PlayerSession key="next" />));
  expect(onError).not.toHaveBeenCalled();
  expect(video()).not.toBe(media);
  expect(video().playbackRate).toBe(1);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(null);
});

it("cancels a pending hold when its player leaves before activation", async () => {
  await startHold();
  await act(async () => root.render(<PlayerSession key="next" />));
  await act(async () => {
    vi.advanceTimersByTime(SPEED_HOLD_DELAY_MS);
  });
  expect(onTemporaryPlaybackRateChange).not.toHaveBeenCalledWith(2);
  expect(video().playbackRate).toBe(1);
  expect(onError).not.toHaveBeenCalled();
});

it("plays temporarily when holding on a paused video and re-pauses before restoring rate", async () => {
  const events: string[] = [];
  const playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(function (this: HTMLMediaElement) {
      events.push(`play@${this.playbackRate}`);
      Object.defineProperty(this, "paused", {
        configurable: true,
        value: false,
      });
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    events.push(`pause@${this.playbackRate}`);
    Object.defineProperty(this, "paused", {
      configurable: true,
      value: true,
    });
    this.dispatchEvent(new Event("pause"));
  });

  await act(async () => root.render(<PlayerSession key="paused" />));
  const media = video();
  await act(async () => {
    media.currentTime = 1;
    media.playbackRate = 1.25;
    media.dispatchEvent(new Event("play"));
    media.dispatchEvent(new Event("ratechange"));
    Object.defineProperty(media, "paused", {
      configurable: true,
      value: true,
    });
    media.dispatchEvent(new Event("pause"));
  });
  events.length = 0;

  const overlay = container.querySelector("[data-player-touch-surface]");
  if (!overlay) throw new Error("Missing touch controls");
  const start = new Event("touchstart", { bubbles: true });
  Object.defineProperty(start, "touches", {
    value: [{ clientX: 100, clientY: 100 }],
  });
  await act(async () => {
    overlay.dispatchEvent(start);
    vi.advanceTimersByTime(SPEED_HOLD_DELAY_MS);
  });
  expect(playSpy).toHaveBeenCalledOnce();
  expect(media.playbackRate).toBe(2);
  expect(events).toEqual(["play@2"]);

  await act(async () => {
    overlay.dispatchEvent(new Event("touchend", { bubbles: true }));
  });
  expect(events).toEqual(["play@2", "pause@2"]);
  expect(media.paused).toBe(true);
  expect(media.playbackRate).toBe(1.25);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(null);
});

it("doubles speeds already at or above 2x and cancels active holds on window blur", async () => {
  await act(async () => root.render(<PlayerSession key="fast" />));
  const media = video();
  await act(async () => {
    media.currentTime = 1;
    media.playbackRate = 2;
    media.dispatchEvent(new Event("play"));
    media.dispatchEvent(new Event("ratechange"));
  });
  const overlay = container.querySelector("[data-player-touch-surface]");
  if (!overlay) throw new Error("Missing touch controls");
  const start = new Event("touchstart", { bubbles: true });
  Object.defineProperty(start, "touches", {
    value: [{ clientX: 100, clientY: 100 }],
  });
  await act(async () => {
    overlay.dispatchEvent(start);
    vi.advanceTimersByTime(SPEED_HOLD_DELAY_MS);
  });
  expect(media.playbackRate).toBe(4);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(4);

  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });
  expect(media.playbackRate).toBe(2);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(null);
});

it("supports desktop click-and-hold on the gesture surface without toggling pause on release", async () => {
  const pauseSpy = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {});
  await act(async () => root.render(<PlayerSession key="desktop" />));
  const media = video();
  await act(async () => {
    media.currentTime = 1;
    media.playbackRate = 1;
    Object.defineProperty(media, "paused", {
      configurable: true,
      value: false,
    });
    media.dispatchEvent(new Event("play"));
    media.dispatchEvent(new Event("ratechange"));
  });
  const surface = container.querySelector<HTMLButtonElement>(
    "button[data-video-gesture-surface]",
  );
  if (!surface) throw new Error("Missing desktop gesture surface");

  const dispatchPointer = (
    target: EventTarget,
    type: string,
    coords: { x: number; y: number },
  ) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: coords.x,
      clientY: coords.y,
    });
    Object.defineProperties(event, {
      pointerId: { value: 7 },
      pointerType: { value: "mouse" },
    });
    target.dispatchEvent(event);
  };

  // Dragging past the mouse slop before activation cancels the hold.
  await act(async () => {
    dispatchPointer(surface, "pointerdown", { x: 100, y: 100 });
    dispatchPointer(window, "pointermove", { x: 120, y: 100 });
    vi.advanceTimersByTime(SPEED_HOLD_DELAY_MS);
  });
  expect(media.playbackRate).toBe(1);

  // Holding still activates 2x; releasing restores 1x and swallows the follow-up click.
  await act(async () => {
    dispatchPointer(surface, "pointerdown", { x: 100, y: 100 });
    vi.advanceTimersByTime(SPEED_HOLD_DELAY_MS);
  });
  expect(media.playbackRate).toBe(2);
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(2);

  await act(async () => {
    dispatchPointer(window, "pointerup", { x: 100, y: 100 });
    surface.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
    );
  });
  expect(media.playbackRate).toBe(1);
  expect(pauseSpy).not.toHaveBeenCalled();
  expect(onTemporaryPlaybackRateChange).toHaveBeenLastCalledWith(null);
});
