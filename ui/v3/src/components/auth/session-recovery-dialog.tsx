import { lazy, Suspense, useSyncExternalStore } from "react";
import { sessionRecovery } from "@/core/session-recovery";

const SessionRecoveryDialogContent = lazy(
  () => import("./session-recovery-dialog-content"),
);

/** Mounted beside App so initial configuration requests can also recover. */
export function SessionRecoveryDialog() {
  const open = useSyncExternalStore(
    sessionRecovery.subscribe,
    sessionRecovery.getSnapshot,
  );
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <SessionRecoveryDialogContent />
    </Suspense>
  );
}
