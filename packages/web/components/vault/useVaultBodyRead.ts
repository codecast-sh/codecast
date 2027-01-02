import { useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { isTransientReadFailure, readFailureLabel } from "../../lib/vault/client";
import { useVaultStore } from "../../store/vaultStore";
import { ASK_AGAIN_CAP_MS, ASK_AGAIN_MS } from "./useVaultEntry";

/**
 * Reads the text of the file a view shows, from the local daemon or from the
 * mirror for a vault on another machine, and says why when none came.
 *
 * `endpoint` is a dep on purpose: a cached boot paints the view before the
 * daemon handshake lands, and the ask has to repeat once there is one. A
 * failure is remembered for that version of the entry, so "not asked yet"
 * never flashes as "couldn't read", and a file that returns (an add or change
 * event) is read again. One that says nothing about the file (a timeout, no
 * connection) is tried again by itself; Retry asks at once.
 */
export function useVaultBodyRead(path: string, enabled: boolean, opts?: { maxBytes?: number }): { failReason: string | null; retry: () => void } {
  const hasBody = useVaultStore((s) => !!s.bodies[path]);
  const endpoint = useVaultStore((s) => s.endpoint);
  const isRemote = useVaultStore((s) => s.isRemote);
  const readKey = useVaultStore((s) => `${path}@${s.files[path]?.mtime ?? ""}`);
  // No daemon and none coming: no read will run, so say so rather than load
  // forever. A cached boot is not that: the daemon is still being reached.
  const unreachable = useVaultStore((s) => !s.isRemote && !s.endpoint && s.connection === "no-daemon");
  const [failed, setFailed] = useState<{ key: string; reason: string; tries: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const maxBytes = opts?.maxBytes;

  useWatchEffect(() => {
    if (!enabled || hasBody) return;
    const store = useVaultStore.getState();
    const read = isRemote ? store.loadRemoteBody(path) : endpoint ? store.loadTextBody(path, { maxBytes }) : null;
    if (!read) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (reason: string) => setFailed((was) => ({ key: readKey, reason, tries: was?.key === readKey ? was.tries + 1 : 1 }));
    void read.then(
      (reason) => {
        if (cancelled) return;
        const s = useVaultStore.getState();
        if (s.bodies[path]) return;
        // Someone else's read (the scan's) is under way; look again when it may be over.
        if (s.loadingPaths[path]) timer = setTimeout(() => setAttempt((n) => n + 1), ASK_AGAIN_MS);
        else fail(reason ?? "Unreadable");
      },
      (e) => !cancelled && fail(readFailureLabel(e)),
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, readKey, hasBody, endpoint, isRemote, attempt, maxBytes]);

  const current = failed?.key === readKey ? failed : null;
  useWatchEffect(() => {
    if (!enabled || hasBody || !current || !isTransientReadFailure(current.reason)) return;
    const timer = setTimeout(() => setAttempt((n) => n + 1), Math.min(ASK_AGAIN_MS * 2 ** (current.tries - 1), ASK_AGAIN_CAP_MS));
    return () => clearTimeout(timer);
  }, [enabled, hasBody, current]);

  return {
    failReason: hasBody ? null : current ? current.reason : unreachable ? "No daemon" : null,
    retry: () => {
      setFailed(null);
      if (unreachable) void useVaultStore.getState().reconnect();
      else setAttempt((n) => n + 1);
    },
  };
}
