import { useCallback, useSyncExternalStore } from "react";

const isMobile = () =>
  window.matchMedia("only screen and (max-width: 576px)").matches;

const isTouch = () => window.matchMedia("(pointer: coarse)").matches;

function matchesMediaQuery(query: string) {
  return window.matchMedia(query).matches;
}

interface MediaQueryEntry {
  mql: MediaQueryList;
  listeners: Set<() => void>;
  onChange: () => void;
}

// Keyed by the active `window.matchMedia` function so test mocks that stub
// `window.matchMedia` get a clean entry map without sharing stale listeners.
const mediaQueryStores = new WeakMap<
  typeof window.matchMedia,
  Map<string, MediaQueryEntry>
>();

function getMediaQueryEntry(query: string): MediaQueryEntry {
  const matchMediaFn = window.matchMedia;
  let map = mediaQueryStores.get(matchMediaFn);
  if (!map) {
    map = new Map();
    mediaQueryStores.set(matchMediaFn, map);
  }
  let entry = map.get(query);
  if (!entry) {
    const mql = matchMediaFn.call(window, query);
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const listener of listeners) listener();
    };
    entry = { mql, listeners, onChange };
    map.set(query, entry);
  }
  return entry;
}

/**
 * Reactive primary-pointer check. True on devices whose primary input is
 * a coarse pointer (touch). Use this — not viewport width — to gate any
 * UI that only makes sense with hover, since a touchscreen tablet can
 * have a 1024px+ viewport but no hover capability. Updates if the user
 * plugs/unplugs a mouse mid-session.
 */
export const useIsTouch = (): boolean => useMediaQuery("(pointer: coarse)");

/** Shares a single MediaQueryList listener per query across all mounted callers. */
export const useMediaQuery = (query: string): boolean => {
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = getMediaQueryEntry(query);
      if (entry.listeners.size === 0) {
        entry.mql.addEventListener("change", entry.onChange);
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          entry.mql.removeEventListener("change", entry.onChange);
        }
      };
    },
    [query],
  );
  const getSnapshot = useCallback(
    () => getMediaQueryEntry(query).mql.matches,
    [query],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
};

const ScreenUtils = {
  isMobile,
  isTouch,
  matchesMediaQuery,
};

export default ScreenUtils;
