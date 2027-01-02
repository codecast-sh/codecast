import { livenessMapOf } from "@codecast/shared/contracts/inboxSplit";
import { useCallback, useRef, useState } from "react";
import { useClockedQuery } from "./useClockedQuery";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useInboxStore, InboxSession, isConvexId } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useRecoveryPoll } from "./useRecoveryPoll";
import { queryWithSignal } from "../lib/queryWithSignal";

import { useWatchEffect } from "./useWatchEffect";

/** How often the team's sessions are read. Any teammate's session write re-runs both queries (about 1 s and 3,000
 *  documents each), mostly to the same answer, so they are read on a clock. An answer names its digest, and the next ask
 *  names the one the store holds: a team where nothing changed answers in a few bytes instead of 1.9 MB. */
export const TEAM_INBOX_EVERY_MS = 15_000;
/** An answer that says "the same" is a sign of life too, so only a clock that stopped is recovered from. */
const TEAM_RECOVERY_STALE_MS = 4 * TEAM_INBOX_EVERY_MS;

/** The account and team whose answer the store holds. */
const boardOf = (teamId: string | undefined) => {
  const s = useInboxStore.getState();
  return `${s.syncLogFloorEpoch}|${s.currentUser?._id ?? ""}|${teamId ?? ""}`;
};

/**
 * The digest of the last answer of one team read that the store took in. An answer can arrive and never be applied
 * (useConvexSync drops it while the server has lost the caller), so only `took` makes a digest one to ask with, and a
 * "same" counts only while it is still the one held.
 */
function heldAnswer() {
  let held: { board: string; digest: string } | null = null;
  const digestFor = (teamId: string | undefined) => (held?.board === boardOf(teamId) ? held.digest : undefined);
  return {
    ask: (teamId: string | undefined) => ({ held: digestFor(teamId) }),
    isSame: (teamId: string | undefined, data: any) => !!data?.same && data.digest === digestFor(teamId),
    took: (teamId: string | undefined, data: any) => { held = data?.digest ? { board: boardOf(teamId), digest: data.digest } : null; },
    drop: () => { held = null; },
  };
}

// Record the team-mode active id set, change-guarded so an identical payload
// doesn't allocate a new Set and re-render every subscriber. The panel gates the
// visible list on this while inbox_scope is "team" (see filterInboxScope). Mirror
// of applyLiveInboxIds for the team board — including the persistence rule: the
// write goes through the sync() action (never raw setState) so the team-keyed
// IDB snapshot stays current and the next boot's first frame can seed from it.
export function applyTeamInboxIds(sessions: any[], teamId: string | null) {
  const ids = sessions.map((x: any) => x._id.toString());
  const next = new Set<string>(ids);
  const prev = useInboxStore.getState().teamInboxIds;
  if (prev.size === next.size && ids.every((id) => prev.has(id))) return;
  useInboxStore.getState().setTeamInboxIds(ids, teamId);
}

// One listTeamInboxSessions payload into the store: the rows through the same
// never-prune syncTable as the personal inbox, then the team's active id set.
// The subscription, the recovery probe and the simulator's host apply through
// it. False when the payload held no row list.
export function applyTeamListPayload(data: any, teamId: string | null): boolean {
  const sessions = data?.sessions ?? [];
  if (!Array.isArray(sessions)) return false;
  useInboxStore.getState().syncTable("sessions", sessions as unknown as InboxSession[]);
  applyTeamInboxIds(sessions, teamId);
  return true;
}

// The team list's args, shared by the subscription and the recovery probe.
export function teamInboxArgs(teamId: string | undefined) {
  return { activeTeamId: teamId as Id<"teams"> | undefined, include_liveness: false, fast_fields_in_overlay: true };
}

// Facts merge onto rows; stamps + the projection envelope land in the TEAM
// slot of sessionsProjection, keyed by team id, so the personal overlay and
// the team overlay never write the same slot (sync-convergence C1). Team
// stamps ship but are not compared (the replica lacks team visibility
// inputs); they exist for freshness scheduling. False when the payload held
// no liveness map and nothing was applied.
export function applyTeamLivenessPayload(teamId: string | undefined, data: any): boolean {
  if (!livenessMapOf(data)) return false;
  useInboxStore.getState().applyInboxLivenessPayload(`team:${teamId ?? ""}`, data);
  return true;
}

/**
 * Inbox "team mode" sync. When the user's scope is "team", subscribe to the
 * team-scoped inbox (every team-visible session across the active team) and
 * merge those rows into the SAME never-prune `sessions` cache the personal inbox
 * uses — they're schema-identical (both come from enrichInboxSessionRow), so the
 * card, bucketing, and sort all just work. The reported id set becomes
 * `teamInboxIds`, the active set the panel gates on in team scope.
 *
 * Mirrors the personal inbox's liveness split: the list subscription opts out of
 * heartbeat-derived liveness (include_liveness:false) and a tiny
 * teamSessionsLiveness overlay carries the live status, so team mode
 * is as heartbeat-cheap as the personal inbox.
 *
 * All subscriptions pass "skip" when scope isn't "team", so nothing runs (and no
 * team rows are fetched) until the user actually opens the team board.
 */
export function useSyncTeamInboxSessions() {
  const convex = useConvex();
  const scope = useInboxStore((s) => s.clientState.ui?.inbox_scope ?? "mine");
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  // A freshly created team holds an optimistic stub id until the server
  // echoes; a stub is not an Id<"teams">, so skip rather than throw.
  const active = scope === "team" && (!activeTeamId || isConvexId(String(activeTeamId)));
  const teamArgs = active ? teamInboxArgs(activeTeamId) : "skip";

  const [list] = useState(heldAnswer);
  const [overlay] = useState(heldAnswer);
  // Leaving the board empties its active set, so coming back asks for the whole of it.
  useWatchEffect(() => () => { list.drop(); overlay.drop(); }, [active, activeTeamId, list, overlay]);
  const teamSessions = useClockedQuery(api.conversations.listTeamInboxSessions, teamArgs, { every: TEAM_INBOX_EVERY_MS, again: () => list.ask(activeTeamId) }).data as any;
  const teamLiveness = useClockedQuery(
    api.conversations.teamSessionsLiveness,
    active ? { activeTeamId: activeTeamId as Id<"teams"> | undefined } : "skip",
    { every: TEAM_INBOX_EVERY_MS, again: () => overlay.ask(activeTeamId) },
  ).data as any;

  const lastSyncRef = useRef(Date.now());
  const lastLivenessRef = useRef(Date.now());

  useConvexSync(teamSessions, useCallback((data: any) => {
    // Team rows warm through the store-driven loop (startWarmLoop): the board's
    // cards are the rows on screen in team scope.
    if (!list.isSame(activeTeamId, data)) {
      if (data?.same || !applyTeamListPayload(data, (activeTeamId as string | undefined) ?? null)) return;
      list.took(activeTeamId, data);
    }
    lastSyncRef.current = Date.now();
  }, [activeTeamId, list]), { coalesceMs: 300 });

  // Liveness overlay into the team projection slot (applyTeamLivenessPayload).
  useConvexSync(teamLiveness, useCallback((data: any) => {
    if (overlay.isSame(activeTeamId, data)) useInboxStore.getState().advanceInboxProjection(`team:${activeTeamId ?? ""}`, data.epoch);
    else {
      if (data?.same || !applyTeamLivenessPayload(activeTeamId, data)) return;
      overlay.took(activeTeamId, data);
    }
    lastLivenessRef.current = Date.now();
  }, [activeTeamId, overlay]), { coalesceMs: 300 });

  // Leaving team mode, or switching to another team, clears the active set
  // (the teammate rows stay in the never-prune cache; the scope filter is what
  // hides them). Readers already refuse a set answering for another team
  // (teamInboxIdsOf); clearing it also hands every memo keyed on the set's
  // identity a new value, so none keeps painting the last team's board.
  useWatchEffect(() => {
    const st = useInboxStore.getState();
    if (active && (st.teamInboxIdSnapshot?.team_id ?? null) === (activeTeamId ?? null)) return;
    if (st.teamInboxIds.size === 0) return;
    useInboxStore.setState({ teamInboxIds: new Set<string>() });
  }, [active, activeTeamId]);

  // Recovery: a Convex subscription can silently stall after sleep/reconnect. When
  // team mode is active, probe a novel-token round-trip to re-sync the list and
  // active set (same pattern as the personal inbox recovery poll). The `_probe`
  // arg dodges the stalled live cache. No-op when not in team mode.
  useRecoveryPoll(lastSyncRef, useCallback(async (signal: AbortSignal) => {
    if (!active) return;
    const fresh: any = await queryWithSignal(convex, api.conversations.listTeamInboxSessions, {
      ...teamInboxArgs(activeTeamId),
      _probe: Date.now(),
    }, signal);
    if (signal.aborted) return;
    if (!applyTeamListPayload(fresh, (activeTeamId as string | undefined) ?? null)) return;
    list.took(activeTeamId, fresh);
    lastSyncRef.current = Date.now();
  }, [convex, active, activeTeamId, list]), TEAM_RECOVERY_STALE_MS);

  useRecoveryPoll(lastLivenessRef, useCallback(async (signal: AbortSignal) => {
    if (!active) return;
    const fresh: any = await queryWithSignal(convex, api.conversations.teamSessionsLiveness, {
      activeTeamId: activeTeamId as Id<"teams"> | undefined,
      _probe: Date.now(),
    }, signal);
    if (signal.aborted) return;
    if (!fresh?.liveness) return;
    // Same applier as the subscription: a recovery pass must not fork shapes.
    if (!applyTeamLivenessPayload(activeTeamId, fresh)) return;
    overlay.took(activeTeamId, fresh);
    lastLivenessRef.current = Date.now();
  }, [convex, active, activeTeamId, overlay]), TEAM_RECOVERY_STALE_MS);

  return teamSessions;
}
