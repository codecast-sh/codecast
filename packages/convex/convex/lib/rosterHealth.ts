/** One machine's daemon health as the roster shows it (devices.listDevices; web: useDaemonHealth). */
export function rosterHealth(d: any) {
  return {
    daemon_started_at: d.daemon_started_at ?? undefined,
    loop_freeze_ms: d.loop_freeze_ms ?? undefined,
    // Rounded again on the way out. The daemon already rounds before it
    // beats, and that is what keeps the row itself from churning; this is
    // the guard for any future writer that sends raw milliseconds, since a
    // moving number here re-renders every viewer's roster.
    loop_freeze_1h_ms:
      d.loop_freeze_1h_ms === undefined ? undefined : Math.round(d.loop_freeze_1h_ms / 5000) * 5000,
    loop_freeze_max_ms: d.loop_freeze_max_ms ?? undefined,
    // Stripped again for the same reason the hour value is rounded again.
    // The web builds a roster signature by joining fields with "|" and rows
    // with newlines, then decodes it by position, so one row carrying
    // either character misreads every OTHER device in the roster too.
    loop_freeze_top: d.loop_freeze_top
      ? d.loop_freeze_top.replace(/[|\r\n]+/g, " ").slice(0, 120)
      : undefined,
    pending_sync_count: d.pending_sync_count ?? undefined,
    oldest_pending_ms: d.oldest_pending_ms ?? undefined,
    pending_sync_messages: d.pending_sync_messages ?? undefined,
    pending_sync_conversations: d.pending_sync_conversations ?? undefined,
    sync_no_progress_ms: d.sync_no_progress_ms ?? undefined,
  };
}
