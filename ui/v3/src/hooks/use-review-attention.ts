import { useEffect, useSyncExternalStore } from "react";
import {
  createReviewQueueAPI,
  type ReviewQueueAPI,
  type ReviewSummary,
} from "@/core/native-archive/review-queue-api";
import { useSourceTracking } from "@/hooks/use-source-tracking";

// The app shell owns one poller (useReviewAttentionPolling) and every badge
// reads its counts. Isolated component views render badges without polling.
// The summary is a cheap count of new decisions; failures keep the last known
// count rather than hiding a badge.
const pollInterval = 5 * 60_000;
const focusThrottle = 30_000;

export interface ReviewAttentionSummary extends ReviewSummary {
  total: number;
}

const emptySummary: ReviewAttentionSummary = {
  sources: 0,
  runs: 0,
  pauses: 0,
  total: 0,
};

let api: ReviewQueueAPI | undefined;
let currentSummary: ReviewAttentionSummary = emptySummary;
let users = 0;
let lastRequest = 0;
let controller: AbortController | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function publish(next: ReviewSummary) {
  if (
    next.sources === currentSummary.sources &&
    next.runs === currentSummary.runs &&
    next.pauses === currentSummary.pauses
  )
    return;
  currentSummary = {
    sources: next.sources,
    runs: next.runs,
    pauses: next.pauses,
    total: next.sources + next.runs + next.pauses,
  };
  for (const listener of listeners) listener();
}

/** Re-reads the counts now, e.g. after resolving a held source, run, or pause. */
export function refreshReviewAttention() {
  if (users === 0) return;
  controller?.abort();
  const current = new AbortController();
  controller = current;
  lastRequest = Date.now();
  api ??= createReviewQueueAPI();
  api.summary(current.signal).then(
    (summary) => {
      if (controller === current) publish(summary);
    },
    () => {},
  );
}

function onVisible() {
  if (
    document.visibilityState === "visible" &&
    Date.now() - lastRequest >= focusThrottle
  )
    refreshReviewAttention();
}

function start() {
  users += 1;
  if (users > 1) return;
  refreshReviewAttention();
  timer = setInterval(() => {
    if (document.visibilityState === "visible") refreshReviewAttention();
  }, pollInterval);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
}

function stop() {
  users -= 1;
  if (users > 0) return;
  clearInterval(timer);
  timer = undefined;
  controller?.abort();
  controller = undefined;
  document.removeEventListener("visibilitychange", onVisible);
  window.removeEventListener("focus", onVisible);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Polls the review summary while source tracking is active. */
export function useReviewAttentionPolling() {
  const enabled = useSourceTracking();
  useEffect(() => {
    if (!enabled) return;
    start();
    return stop;
  }, [enabled]);
}

/** Per-category review counts awaiting a decision; zeroes while source tracking is off. */
export function useReviewAttentionSummary(): ReviewAttentionSummary {
  const enabled = useSourceTracking();
  const summary = useSyncExternalStore(
    subscribe,
    () => currentSummary,
    () => emptySummary,
  );
  return enabled ? summary : emptySummary;
}

/** Total items awaiting a decision; zero while source tracking is off. */
export function useReviewAttention(): number {
  return useReviewAttentionSummary().total;
}
