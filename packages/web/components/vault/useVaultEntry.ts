import { useState } from "react";
import { useStalled } from "../../hooks/useStalled";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useVaultStore } from "../../store/vaultStore";

/** The wait before a daemon that gave no answer is asked again; it doubles up
 *  to the cap, so a machine too busy to answer is not asked harder. */
export const ASK_AGAIN_MS = 1000;
export const ASK_AGAIN_CAP_MS = 15_000;

/**
 * Whether a reader has a file to show. The file list is a scan that can lag
 * the disk (a cached copy, a missed watch event, the entry cap), so a path it
 * lacks is asked about:
 *
 * - `asking`: no answer yet.
 * - `unanswered`: none for a while (a busy daemon timed out, or none is
 *   reached). It is still being asked, and the file opens once it answers.
 * - `missing`: the daemon said there is no such file, or the row was here and
 *   left (the watcher saw the file go). Never said for want of an answer.
 */
export type VaultEntryState = "present" | "asking" | "unanswered" | "missing";

export function useVaultEntryState(path: string): [VaultEntryState, () => void] {
  const exists = useVaultStore((s) => !!s.files[path]);
  const endpoint = useVaultStore((s) => s.endpoint);
  const isRemote = useVaultStore((s) => s.isRemote);
  const noDaemon = useVaultStore((s) => s.connection === "no-daemon");
  /** The path the daemon said it does not have. */
  const [denied, setDenied] = useState<string | null>(null);
  /** The path whose row this reader has shown. */
  const [seen, setSeen] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  if (exists && seen !== path) setSeen(path);

  useWatchEffect(() => {
    if (exists) setDenied(null);
    if (exists || isRemote || !endpoint) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = ASK_AGAIN_MS;
    const ask = () =>
      void useVaultStore.getState().ensureEntry(path).then((row) => {
        if (cancelled) return;
        if (row === undefined) {
          timer = setTimeout(ask, wait);
          wait = Math.min(wait * 2, ASK_AGAIN_CAP_MS);
        } else if (row === null || row.dir) setDenied(path);
      });
    ask();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [path, exists, endpoint, isRemote, attempt]);

  // A mirrored vault's list is all there is of it: nobody else to ask.
  const missing = !exists && (isRemote || denied === path || seen === path);
  const [stalled, waitAgain] = useStalled(!exists && !missing, path);
  const retry = () => {
    setSeen(null);
    setDenied(null);
    setAttempt((n) => n + 1);
    waitAgain();
  };
  return [exists ? "present" : missing ? "missing" : stalled || noDaemon ? "unanswered" : "asking", retry];
}
