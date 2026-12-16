// How a daemon heartbeat compares with the stored device row. users.daemonHeartbeat
// skips the device write when a beat says nothing new and last_seen is still
// fresh, so a false "unchanged" here silently drops a real device update.

/**
 * Did a heartbeat field actually change? A device row carries small arrays and
 * records (settings, cc_accounts, local_project_roots, git_plane), so identity
 * alone reports a change on every beat; compare their content instead.
 */
export function sameHeartbeatValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

// last_input_at is `now` minus the idle time the daemon measured a moment
// earlier, so it drifts by a second or so on every beat even when nobody has
// touched the machine. Compared exactly it would report a change on every beat
// and the throttle below would never fire. Input since the last beat moves it by
// seconds at least, because beats are 30s apart.
const INPUT_AT_TOLERANCE_MS = 5 * 1000;

// The sync queue and loop load as the daemon measures them on each beat. Two of
// them are ages (oldest_pending_ms, sync_no_progress_ms) and the counts move
// with every message a busy machine syncs, so compared exactly they made every
// beat and every 10s command poll a device write: 4 writes a second across the
// fleet on 2026-12-15, each re-running every subscription that reads devices.
// They follow the user doc's rule instead: a flip between zero and non-zero
// (a queue that just backed up or drained, a loop that just started or stopped
// freezing) writes at once, and the rest refreshes on the 45s throttle.
const DEVICE_VOLATILE_HEALTH_FIELDS = new Set([
  "pending_sync_count",
  "oldest_pending_ms",
  "pending_sync_messages",
  "pending_sync_conversations",
  "sync_no_progress_ms",
  "loop_freeze_ms",
]);

/**
 * Does this beat say anything the stored device row does not already say?
 * Ignores the two timestamps the server derives from `now`: last_seen is the
 * value being throttled, and last_input_at is compared with a tolerance that
 * absorbs measurement drift but not real input. The volatile health fields
 * count only when they cross zero.
 */
export function deviceBeatChanged(
  existing: Record<string, any>,
  patch: Record<string, unknown>,
): boolean {
  return Object.entries(patch).some(([k, val]) => {
    if (k === "last_seen") return false;
    if (k === "last_input_at") {
      const prev = existing.last_input_at;
      return typeof prev !== "number" || Math.abs((val as number) - prev) >= INPUT_AT_TOLERANCE_MS;
    }
    if (DEVICE_VOLATILE_HEALTH_FIELDS.has(k)) {
      const prev = existing[k];
      if (typeof prev !== "number") return true;
      return (prev === 0) !== (val === 0);
    }
    return !sameHeartbeatValue(existing[k], val);
  });
}
