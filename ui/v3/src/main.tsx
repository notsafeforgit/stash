import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/app";
import { SessionRecoveryDialog } from "@/components/auth/session-recovery-dialog";
import { SceneLightbox } from "@/components/lightbox/deferred-lightboxes";
import { prewarmCommonCodecs } from "@/components/player/player-utils";
import { registerOfflineWorker } from "@/pwa/register";
import { installPagePinchZoomGuard } from "src/lib/prevent-page-pinch-zoom";
import { installVitePreloadErrorHandler } from "src/lib/vite-preload-error-handler";
import "@/styles/globals.css";

installVitePreloadErrorHandler();
installPagePinchZoomGuard();

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(
  <StrictMode>
    <SessionRecoveryDialog />
    <App />
  </StrictMode>,
);

// Warm common video/audio codec probes early so cold scene or TV loads never
// fall back to full HLS transcoding while MediaCapabilities resolves.
prewarmCommonCodecs();

// Defer service worker registration and heavy player/lightbox preloading until
// after initial load/idle so they don't compete with critical startup chunks.
const scheduleIdle = (fn: () => void, timeoutMs: number) => {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(fn, { timeout: timeoutMs });
  } else {
    globalThis.setTimeout(fn, timeoutMs);
  }
};

const startDeferredBootWork = () => {
  void registerOfflineWorker();
  scheduleIdle(() => {
    void SceneLightbox.preload().catch(() => {});
  }, 1500);
};

if (document.readyState === "complete") {
  startDeferredBootWork();
} else {
  window.addEventListener("load", startDeferredBootWork, { once: true });
}
