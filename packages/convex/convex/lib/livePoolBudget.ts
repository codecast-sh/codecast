// The live pool reads one conversation per live session the scan did not
// return, and the AUQ probe one message per live child with an open status.
// Both grow with how many sessions the viewer's daemons beat, not with the
// inbox: on 2026-12-19 an account beating about 2,000 sessions (52 of them
// live in its inbox) pushed sessionsLiveness past Convex's 4,096-call limit,
// and every web overlay subscription on that account failed from 14:00 UTC.
// Each is capped, the most relevant first, and an overflow is named in
// `truncated` rather than failing the whole query.
export const LIVE_POOL_HYDRATE_BUDGET = 400;
export const CHILD_AUQ_PROBE_BUDGET = 150;

// Pending-decision ids first (they lift a row outright), then sessions with a
// non-idle status, newest status change first, then the rest by heartbeat.
export function prioritizeLivePoolIds(missing: string[], maps: { agentStatusMap: Map<string, unknown>; agentStatusUpdatedAtMap: Map<string, number>; lastHeartbeatMap: Map<string, number> }, extra: ReadonlySet<string>): string[] {
  const rank = (cid: string) => (extra.has(cid) ? 0 : (maps.agentStatusMap.get(cid) ?? "idle") !== "idle" ? 1 : 2);
  const at = (cid: string) => maps.agentStatusUpdatedAtMap.get(cid) ?? maps.lastHeartbeatMap.get(cid) ?? 0;
  return [...missing].sort((a, b) => rank(a) - rank(b) || at(b) - at(a));
}
