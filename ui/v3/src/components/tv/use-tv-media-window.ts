import { useEffect, useLayoutEffect, useState } from "react";
import { useApolloClient } from "@apollo/client/react";
import type { TvFeedItem } from "@/core/tv/feed-state";
import type { TvSettings } from "@/core/tv/settings";
import { TvPreparedItem } from "./tv-prepared-item";

export function tvMediaWindow(
  items: readonly TvFeedItem[],
  selected: number,
  count: TvSettings["preloadCount"],
) {
  const radius = (count - 1) / 2;
  return items.slice(Math.max(0, selected - radius), selected + radius + 1);
}

export function useTvMediaWindow({
  items,
  selected,
  settings,
  seed,
  identity,
  leaving,
  ready,
}: {
  items: readonly TvFeedItem[];
  selected: number;
  settings: TvSettings;
  seed: number;
  identity: string;
  leaving: boolean;
  ready: boolean;
}) {
  const client = useApolloClient();
  const desired = leaving
    ? []
    : tvMediaWindow(items, selected, settings.preloadCount);
  const configuration = JSON.stringify([
    identity,
    seed,
    settings.defaultQuality,
    settings.start,
    settings.window,
  ]);
  const keys = desired.map((item) => `${item.key}/${item.sceneId}`).join(",");
  const create = (previous: readonly TvPreparedItem[] = []) => ({
    configuration,
    keys,
    entries: desired.map(
      (item) =>
        previous.find(
          (entry) =>
            entry.item.key === item.key && entry.item.sceneId === item.sceneId,
        ) ?? new TvPreparedItem(item, client, settings, seed),
    ),
  });
  const [state, setWindow] = useState(create);
  if (state.configuration !== configuration || state.keys !== keys)
    setWindow(
      create(state.configuration === configuration ? state.entries : []),
    );
  const active = state.entries.find(
    (entry) => entry.item.key === items[selected]?.key,
  );

  useLayoutEffect(() => {
    const releases = state.entries.map((entry) => entry.retain());
    active?.activate();
    return () => {
      for (const release of releases) release();
    };
  }, [state.entries, active]);

  useEffect(() => {
    let hidden = false;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      for (const entry of state.entries) entry.cancelPreparation();
    };
    const prepare = () => {
      if (hidden || document.hidden || !ready) return;
      cancelled = false;
      // Prioritize immediate forward neighbors (+1, +2, ...) before backward
      // items (-1, -2, ...) and run sequentially so upcoming video #1 never
      // competes with distant slots for HTTP connections or transcode workers.
      const activeIndex = active ? state.entries.indexOf(active) : -1;
      const ordered = state.entries
        .filter((entry) => entry !== active)
        .sort((a, b) => {
          const da = state.entries.indexOf(a) - activeIndex;
          const db = state.entries.indexOf(b) - activeIndex;
          const aForward = da > 0;
          const bForward = db > 0;
          if (aForward !== bForward) return aForward ? -1 : 1;
          return Math.abs(da) - Math.abs(db);
        });
      void (async () => {
        for (const entry of ordered) {
          if (cancelled || hidden || document.hidden) return;
          await entry.prepare();
        }
      })();
    };
    const visibility = () => {
      if (document.hidden) cancel();
      else prepare();
    };
    const pagehide = () => {
      hidden = true;
      cancel();
    };
    const pageshow = () => {
      hidden = false;
      prepare();
    };
    prepare();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pagehide);
    window.addEventListener("pageshow", pageshow);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", pageshow);
    };
  }, [state.entries, active, ready]);
  return active?.session;
}
