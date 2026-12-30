// Where a session's work is on its way to production, for its inbox card
// (lib/ship/sessionShip): the team's sessions' newest change runs and the
// team's deploy records, fed once for the shell (useSyncTeamShipFeeds, in
// HostFeeders), and one map of every session's state built once per change of
// either collection, which each card reads its own entry of through its one
// store subscription (SessionCard), as a signature string.
import { useMemo } from "react";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { activeTeamIdOf } from "../lib/activeTeam";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useSyncTeamDeployRecords } from "./useSyncDeployTargets";
import { workspaceRows } from "./useWorkspaceCollection";
import { activeWorkspaceKeyOf, teamWorkspaceKey } from "../lib/workspaceScope";
import { landedShas, newestChangeRuns, sessionShips, type SessionShip } from "../lib/ship/sessionShip";
import { withShipNows, type ShipNow, type ShipNowRows } from "../lib/ship/shipNow";
import type { TeamDeployRow } from "../lib/deploys/targets";
import { cachedAt, pinDetailRows } from "../lib/detailRows";
import { useWatchEffect } from "./useWatchEffect";
import type { DeployReachRow } from "./useDeployReach";

const api = _api as any;

/** Feeder: the active team's sessions' change runs and its deploy records. Mounted once, on the sync host. */
export function useSyncTeamShipFeeds() {
  // isConvexId: a just-created team holds a "team-stub-…" id until its
  // create echoes, and both queries take an Id<"teams">; skip until it is real.
  const teamId = useInboxStore((s) => {
    const id = activeTeamIdOf(s);
    return id && isConvexId(id) ? id : null;
  });
  useSyncCollection("workflowRuns", api.sessionFlowRuns.forTeam, teamId ? { team_id: teamId } : "skip");
  useSyncTeamDeployRecords(teamWorkspaceKey(teamId));
}

/** The landed runs' commits, sorted and joined: the feeder's args change only when the set does. */
let landedMemo: { runs: unknown; workspace: string | null; key: string } | null = null;
const landedKey = (s: ShipState): string => {
  // The cards on screen are the active workspace's: its runs only.
  const workspace = activeWorkspaceKeyOf(s);
  if (!landedMemo || landedMemo.runs !== s.workflowRuns || landedMemo.workspace !== workspace) {
    const runs = Object.values(s.workflowRuns ?? {}).filter((r: any) => !workspace || !r.workspace || r.workspace === workspace);
    landedMemo = { runs: s.workflowRuns, workspace, key: landedShas(runs).join(",") };
  }
  return landedMemo.key;
};

/**
 * Feeder: how far each change a session's newest run landed has gone toward production (deployReach.many), so its card
 * says "Not live yet", "Deploying" or "Live" from the deploy records rather than from the run. Every window feeds its own
 * (deployReach is per-window), from the runs replication already gives it; the rows are pinned while they are asked for.
 */
export function useSyncLandedReach() {
  const key = useInboxStore((s) => landedKey(s as unknown as ShipState));
  const { refs, opts } = useMemo(() => {
    const refs = key ? key.split(",") : [];
    const asked = new Set(refs);
    return {
      refs,
      opts: {
        select: (rows: DeployReachRow[] | null) => rows?.map((r) => ({ ...r, _cachedAt: cachedAt(useInboxStore.getState().deployReach?.[r._id] as DeployReachRow | undefined, Date.now()) })),
        // The answer is the whole truth about the refs asked: one it leaves out touches no target, or is not on main yet.
        dropAbsent: (row: { _id: string }) => asked.has(row._id),
      },
    };
  }, [key]);
  useSyncCollection("deployReach", api.deployReach.many, refs.length ? { refs } : "skip", opts);
  useWatchEffect(() => (refs.length ? pinDetailRows("deployReach", refs) : undefined), [key]);
}

export type ShipState = Pick<ShipNowRows, "codeChanges" | "codeChangeDetails"> & {
  workflowRuns?: Record<string, any>;
  teamDeploys?: Record<string, TeamDeployRow>;
  deployReach?: Record<string, DeployReachRow>;
  clientState: { ui?: { active_team_id?: string | null } };
  currentUser?: { _id?: unknown } | null;
  /** The decisions the viewer's queue holds: a run's open card says "Your call" only when the viewer may answer it. */
  sessionDecisions?: Record<string, any>;
};

// Decision and reach updates do not change which run is newest. Retain only
// those runs until the immutable run table changes, so old history is not
// rescanned for each question or deployment update.
const newestRunsByTable = new WeakMap<object, Parameters<typeof sessionShips>[0]>();
const NO_RUNS = {};
function newestRuns(table: ShipState["workflowRuns"]) {
  const source = table ?? NO_RUNS;
  let runs = newestRunsByTable.get(source);
  if (!runs) { runs = [...newestChangeRuns(Object.values(source)).values()]; newestRunsByTable.set(source, runs); }
  return runs;
}

let memo: { runs: unknown; deploys: unknown; reach: unknown; decisions: unknown; workspace: string | null; viewer: string | null; map: Map<string, SessionShip> } | null = null;
/** The same states with each change's own now on them: rebuilt when those move, or a change's row does. */
let nowMemo: { base: unknown; changes: unknown; details: unknown; map: Map<string, SessionShip> } | null = null;

/** Every session's ship state, a change's in its own word and tone. */
export function sessionShipMap(s: ShipState): Map<string, SessionShip> {
  const base = shipMap(s);
  if (nowMemo?.base === base && nowMemo.changes === s.codeChanges && nowMemo.details === s.codeChangeDetails) return nowMemo.map;
  const map = withShipNows(base, s, s.currentUser?._id ? String(s.currentUser._id) : null);
  nowMemo = { base, changes: s.codeChanges, details: s.codeChangeDetails, map };
  return map;
}

/** Every session's ship state, built once per change of the runs, deploys, reach or decisions: the ref holds still between. */
function shipMap(s: ShipState): Map<string, SessionShip> {
  const workspace = activeWorkspaceKeyOf(s);
  const viewer = s.currentUser?._id ? String(s.currentUser._id) : null;
  if (memo && memo.runs === s.workflowRuns && memo.deploys === s.teamDeploys && memo.reach === s.deployReach && memo.decisions === s.sessionDecisions && memo.workspace === workspace && memo.viewer === viewer) return memo.map;
  const deploys = workspaceRows<TeamDeployRow>("teamDeploys", s.teamDeploys ?? {}, workspace);
  const map = sessionShips(newestRuns(s.workflowRuns), deploys, s.deployReach ?? {}, viewer, s.sessionDecisions ?? {});
  memo = { runs: s.workflowRuns, deploys: s.teamDeploys, reach: s.deployReach, decisions: s.sessionDecisions, workspace, viewer, map };
  return map;
}

/** One session's ship state as a string, "" when nothing of its work is on its way or out: a dep for the card's subscription, so it wakes only when the words change. */
export function sessionShipSig(s: ShipState, conversationId: string | null | undefined): string {
  const v = conversationId ? sessionShipMap(s).get(conversationId) : undefined;
  return v ? `${v.tone}\u0000${v.words}\u0000${v.deploy ?? ""}\u0000${v.run ?? ""}\u0000${v.sha ?? ""}\u0000${v.team ?? ""}\u0000${v.change ?? ""}\u0000${v.now ? `${v.now.tone}\u0000${v.now.word}` : ""}` : "";
}

/** The ship state a signature from sessionShipSig spells, or null for "". */
export function sessionShipFromSig(sig: string): SessionShip | null {
  if (!sig) return null;
  const [tone, words, deploy, run, sha, team, change, nowTone, word] = sig.split("\u0000");
  return { tone: tone as SessionShip["tone"], words, deploy: deploy || null, run: run || null, sha: sha || null, team: team || null, change: change || null, now: word ? { word, tone: nowTone as ShipNow["tone"] } : null };
}

/** One session's ship state, for a list row that has no card subscription to fold it into (mobile's SessionItem). */
export function useSessionShip(conversationId: string | null | undefined): SessionShip | null {
  const sig = useInboxStore((s) => sessionShipSig(s as unknown as ShipState, conversationId));
  return sessionShipFromSig(sig);
}
