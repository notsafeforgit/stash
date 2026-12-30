import { afterEach } from "vitest";
import { clearStaleFocus, installPopoverStubs } from "./popover-jsdom";

// Node-environment tests have no DOM to patch; jsdom tests opt in per file.
if (typeof window !== "undefined") {
  installPopoverStubs();
  // jsdom exposes HTMLMediaElement.prototype.audioTracks as a plain Array
  // without EventTarget methods, which crashes Video.js 10.10's audioTrack feature.
  if (typeof HTMLMediaElement !== "undefined") {
    const probe = document.createElement("video") as HTMLVideoElement & {
      audioTracks?: { addEventListener?: unknown };
    };
    if (
      probe.audioTracks !== undefined &&
      typeof probe.audioTracks.addEventListener !== "function"
    ) {
      Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", {
        configurable: true,
        get: () => undefined,
      });
    }
  }
  afterEach(clearStaleFocus);
}
