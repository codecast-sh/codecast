import { useWatchEffect } from "./useWatchEffect";
import { useVaultStore } from "../store/vaultStore";

/** The wait between tries at a daemon the last look did not reach. */
export const RECONNECT_MS = 8000;

/** Keeps looking for this machine's daemon while a Files page is open without
 *  one. A daemon that was too busy to answer, or restarting, serves the page a
 *  moment later, so a link opened meanwhile opens by itself. A cause only a
 *  person can clear (none running, an old one, a refused connection) waits for
 *  their Retry, unless a cached folder is on screen, which has no Retry. */
export function useVaultReconnect(): void {
  const lost = useVaultStore(
    (s) =>
      !s.isRemote &&
      ((s.connection === "cached" && !s.endpoint) ||
        ((s.connection === "no-daemon" || s.connection === "cached") && (s.unreachableReason === "daemon-slow" || s.unreachableReason === "error"))),
  );
  useWatchEffect(() => {
    if (!lost) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const again = () => {
      timer = setTimeout(() => {
        void useVaultStore.getState().reconnect().catch(() => {}).then(() => { if (!stopped) again(); });
      }, RECONNECT_MS);
    };
    again();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [lost]);
}
