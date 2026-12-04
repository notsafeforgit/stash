import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useCommittedRef } from "@/hooks/use-committed-ref";
import { ensureDownloadQueueInit } from "./use-download-queue";
import {
  getEntry,
  listEntries,
  subscribeToEntries,
  type OfflineEntry,
} from "./offline-db";

/** Generation belongs to the subscription, so old reads cannot overwrite a
 * newer database notification or update a newly mounted scene. */
function useOfflineQuery<T>(key: string, read: () => Promise<T>, initial: T) {
  const reader = useCommittedRef(read);
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    data: T;
    loading: boolean;
    error?: Error;
  }>({ key, data: initial, loading: true });
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    setSnapshot((previous) => ({ ...previous, loading: true }));
    // A manual refresh creates a new subscription generation too.
    let generation = revision;
    let disposed = false;
    async function reload() {
      const current = ++generation;
      try {
        await ensureDownloadQueueInit();
        const data = await reader.current();
        if (!disposed && current === generation)
          setSnapshot({ key, data, loading: false });
      } catch (error) {
        if (!disposed && current === generation)
          setSnapshot((previous) => ({
            key,
            data: previous.key === key ? previous.data : initial,
            loading: false,
            error: error instanceof Error ? error : new Error(String(error)),
          }));
      }
    }
    const unsubscribe = subscribeToEntries(() => void reload());
    void reload();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [key, revision, initial]);
  const current =
    snapshot.key === key ? snapshot : { key, data: initial, loading: true };
  return { ...current, refresh };
}

const EMPTY_ENTRIES: OfflineEntry[] = [];

interface SharedEntriesSnapshot {
  key: string;
  entries: OfflineEntry[];
  loading: boolean;
  error?: Error;
}

const INITIAL_SHARED_ENTRIES: SharedEntriesSnapshot = {
  key: "all",
  entries: EMPTY_ENTRIES,
  loading: true,
};

// Shared singleton store so multiple mounted consumers (e.g., desktop + mobile
// DownloadTray) share a single IndexedDB scan on boot and on each download
// progress checkpoint instead of multiplying IDB transactions.
let sharedSnapshot: SharedEntriesSnapshot = INITIAL_SHARED_ENTRIES;
let sharedGeneration = 0;
let sharedUnsubscribeDb: (() => void) | null = null;
const sharedListeners = new Set<() => void>();

function emitSharedEntries(next: SharedEntriesSnapshot) {
  sharedSnapshot = next;
  for (const listener of sharedListeners) listener();
}

async function reloadSharedEntries(markLoading = false) {
  const current = ++sharedGeneration;
  if (markLoading) {
    emitSharedEntries({ ...sharedSnapshot, loading: true });
  }
  try {
    await ensureDownloadQueueInit();
    const entries = await listEntries();
    if (sharedListeners.size > 0 && current === sharedGeneration) {
      emitSharedEntries({ key: "all", entries, loading: false });
    }
  } catch (error) {
    if (sharedListeners.size > 0 && current === sharedGeneration) {
      emitSharedEntries({
        key: "all",
        entries: sharedSnapshot.entries,
        loading: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }
}

function subscribeSharedEntries(listener: () => void) {
  const first = sharedListeners.size === 0;
  sharedListeners.add(listener);
  if (first) {
    sharedUnsubscribeDb = subscribeToEntries(() => {
      void reloadSharedEntries(false);
    });
    void reloadSharedEntries(false);
  }
  return () => {
    sharedListeners.delete(listener);
    if (sharedListeners.size === 0) {
      sharedGeneration++;
      sharedUnsubscribeDb?.();
      sharedUnsubscribeDb = null;
      sharedSnapshot = INITIAL_SHARED_ENTRIES;
    }
  };
}

function getSharedEntriesSnapshot() {
  return sharedSnapshot;
}

function refreshSharedEntries() {
  void reloadSharedEntries(true);
}

export function useOfflineEntries() {
  const snapshot = useSyncExternalStore(
    subscribeSharedEntries,
    getSharedEntriesSnapshot,
    () => INITIAL_SHARED_ENTRIES,
  );
  return { ...snapshot, refresh: refreshSharedEntries };
}

export function useOfflineEntry(sceneId: string) {
  const { data: entry, ...state } = useOfflineQuery(
    sceneId,
    () => getEntry(sceneId),
    undefined,
  );
  return { entry, ...state };
}
