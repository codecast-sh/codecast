// A workspace's deploy targets into the store (deploys.md DP10 to DP12): one feed,
// convex deployTargets.view, fanned into three homes. Each target's config and
// waiting queue go to `deployTargets`; every deploy the view names (live,
// going out, history) goes to `teamDeploys` once, with its target and
// repository, so a target's live and open deploy derive from it at read time;
// each repository's production (its pause, DP17) goes to `deployProductions`
// once, and every target of the repository reads it from there.
import { useCallback, useMemo, useState } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useConvexSync } from "./useConvexSync";
import { principalOf } from "./useBootstrapCollection";
import { useCoarseNow } from "./useCoarseNow";
import { useWatchEffect } from "./useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { useWorkspaceCollection } from "./useWorkspaceCollection";
import { deployScopeArgs, type StrictWorkspaceKey } from "../lib/workspaceScope";
import { mergeDeployRow, readQueue, type DeployProductionRow, type DeployTargetRow, type TeamDeployRow } from "../lib/deploys/targets";

const api = _api as any;

/** Feeder: one workspace's targets and their deploys (`team:<id>`, or `user:<id>` for a person's own), or only those
 *  of one repository (a pull request's page). Mounted by the Deploys page, a session whose change has landed, and a
 *  pull request's page. */
export function useSyncDeployTargets(workspace: StrictWorkspaceKey | null | undefined, repository?: string | null) {
  const syncTable = useInboxStore((s) => s.syncTable);
  const { data, error } = useQueryNoThrow(api.deployTargets.view, workspace ? { ...deployScopeArgs(workspace), ...(repository ? { repository } : {}) } : "skip");
  useConvexSync(
    data,
    useCallback((d: { team_id?: string; targets?: any[]; productions?: Array<Omit<DeployProductionRow, "_id" | "workspace" | "team_id">> }) => {
      if (!workspace) return;
      // A personal workspace has no team: nothing on it presses, so its rows name none.
      const teamId = workspace.startsWith("team:") ? workspace.slice(5) : "";
      const targets: DeployTargetRow[] = [];
      const deploys = new Map<string, TeamDeployRow>();
      for (const t of d.targets ?? []) {
        const { live, open, history, ...rest } = t;
        targets.push({ ...rest, _id: `${t.repository}#${t.name}`, workspace, team_id: teamId });
        for (const dp of [live, open, ...(history ?? [])]) {
          if (!dp?._id) continue;
          const prev = deploys.get(dp._id);
          deploys.set(dp._id, { ...prev, ...dp, ...(dp.steps ? { steps: dp.steps } : {}), workspace, target: t.name, repository: t.repository });
        }
      }
      const productions: DeployProductionRow[] = (d.productions ?? []).map((p) => ({ ...p, _id: p.repository, workspace, team_id: teamId }));
      syncTable("deployTargets", targets, { isDelta: true });
      syncTable("teamDeploys", withRecorded([...deploys.values()]), { isDelta: true });
      syncTable("deployProductions", productions, { isDelta: true });
    }, [syncTable, workspace]),
  );
  const { ready: recordsReady } = useSyncTeamDeployRecords(workspace);
  return { ready: data !== undefined || recordsReady, /** The targets could not be read. */ failed: data === undefined && !!error };
}

/** How often the records are read again with no deploy changed: a session's title and its priority move without one. */
export const RECORDS_REFRESH_MS = 5 * 60_000;
/** How long after a failed read of the records it is tried again. */
export const RECORDS_RETRY_MS = 15_000;

/** The newest read of each workspace's records in this window: who and what it was for, and when it lands. */
const recordReads = new Map<string, { of: string; landed: Promise<boolean> }>();

/** Feeder: a workspace's deploys by their records, every target, declared or not, with what each carried. The Deploys
 *  page reads them so a workspace with deploys never reads as empty; inbox cards read them to say which sessions made it out.
 *
 *  Live is only their stamp (deployRefs.recentStamp): the deploys' own rows, and who may read what they name. The records are read once per change of it,
 *  once for the whole window however many surfaces ask, and every RECORDS_REFRESH_MS: held live, each message of any
 *  session they name ran them again for the same answer (2027-01-01: 109 new answers in 7,197 runs). */
export function useSyncTeamDeployRecords(workspace: StrictWorkspaceKey | null | undefined) {
  const convex = useConvex();
  const { data: stamp } = useQueryNoThrow(api.deployRefs.recentStamp, workspace ? deployScopeArgs(workspace) : "skip") as { data: string | undefined };
  const principal = useInboxStore(principalOf);
  const epoch = useInboxStore((s) => s.syncLogFloorEpoch);
  const refresh = useCoarseNow(RECORDS_REFRESH_MS);
  const [tries, setTries] = useState(0);
  const [landed, setLanded] = useState<string | null>(null);
  const asker = `${principal}|${epoch}|${workspace}`;
  useWatchEffect(() => {
    if (!workspace || !principal || !stamp) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const of = `${asker}|${stamp}|${refresh}`;
    let read = recordReads.get(workspace);
    if (read?.of !== of) {
      const mine = { of, landed: Promise.resolve(false) };
      mine.landed = convex.query(api.deployRefs.recentForTeam, deployScopeArgs(workspace)).then(
        (rows: TeamDeployRow[] | null) => {
          const s = useInboxStore.getState();
          // Another account, a cleared store or a newer read: a late answer would put back what they replaced.
          if (recordReads.get(workspace) === mine && s.syncLogFloorEpoch === epoch && principalOf(s) === principal) s.syncTable("teamDeploys", withRecorded(rows), { isDelta: true });
          return true;
        },
        () => { if (recordReads.get(workspace) === mine) recordReads.delete(workspace); return false; },
      );
      recordReads.set(workspace, read = mine);
    }
    void read.landed.then((ok) => {
      if (gone) return;
      if (ok) setLanded(asker);
      else timer = setTimeout(() => setTries((n) => n + 1), RECORDS_RETRY_MS);
    });
    return () => { gone = true; clearTimeout(timer); };
  }, [convex, workspace, principal, epoch, asker, stamp, refresh, tries]);
  // An empty stamp is the server's word that this caller reads no deploys here.
  return { ready: stamp === "" || landed === asker };
}

/** Both feeds write the same rows: each keeps what the other gave a deploy and it lacks (mergeDeployRow). A feed that
 *  answers null or nothing passes through to syncTable untouched, as it did before the merge. */
function withRecorded<R extends TeamDeployRow[] | null | undefined>(rows: R): R {
  if (!Array.isArray(rows)) return rows;
  const held = (useInboxStore.getState() as { teamDeploys?: Record<string, TeamDeployRow> }).teamDeploys ?? {};
  return rows.map((r) => mergeDeployRow(held[r._id], r)) as R;
}

const devPushSig = (p: DeployTargetRow["dev_push"]) => (p ? `${p.sha}:${p.machine}:${p.by ?? ""}:${p.at}:${p.dirty}:${p.adds_count}:${p.drops_count}` : "");
const pauseSig = (p: DeployProductionRow["pause"]) => (p ? `${p.by}:${p.at}:${p.reason}:${p.lifts}:${p.rollback ?? ""}:${p.until ? `${p.until.task ?? ""}:${p.until.kind}:${p.until.migrations.join(",")}:${p.until.commits}` : ""}` : "");
const productionSig = (p: DeployProductionRow) => `${p.repository}|${p.can_pause ? 1 : 0}${p.can_lift ? 1 : 0}|${pauseSig(p.pause)}`;
const targetSig = (t: DeployTargetRow) => `${t.name}|${t.policy}|${t.can_deploy ? 1 : 0}|${t.workflow ?? ""}:${t.rollback_inputs ? 1 : 0}|${devPushSig(t.dev_push)}|${t.last_read ? `${t.last_read.sha ?? ""}:${t.last_read.at}:${t.last_read.error ?? ""}` : ""}|${t.queue?.head_sha ?? ""}|${t.queue?.after_sha ?? ""}|${t.queue?.commits ?? 0}|${t.queue?.head_ci ?? ""}|${t.queue?.groups?.length ?? 0}|${t.queue?.groups?.map((g) => `${g.key}:${g.commits.length}:${g.ci}`).join(",") ?? ""}`;
const deploySig = (d: TeamDeployRow) => `${d.status}|${d.sha ?? ""}|${d.live_at ?? 0}|${d.finished_at ?? 0}|${d.steps?.map((s) => `${s.id}:${s.status}`).join(",") ?? ""}|${d.note ?? ""}|${d.short_id}|${d.sessions?.map((x) => `${x.conversation_id}:${x.user_id ?? ""}:${x.task_short_ids?.length ?? ""}`).join(",") ?? ""}|${d.tasks?.length ?? 0}|${d.commit_rows?.map((c) => c.sha).join(",") ?? ""}|${d.pushed_via ?? ""}|${d.machine ?? ""}|${d.dirty ?? 0}|${d.adds_count ?? 0}|${d.drops_count ?? 0}`;

/** Reader: a workspace's targets, deploys and productions from the store. With a repository, only that one's are fed.
 *  Each target's queue reads as of the live deploy the store holds (readQueue): the two arrive by different feeds. */
export function useDeployTargets(workspace: StrictWorkspaceKey | null | undefined, repository?: string | null): { targets: DeployTargetRow[]; deploys: TeamDeployRow[]; productions: DeployProductionRow[]; ready: boolean; failed: boolean } {
  const { ready, failed } = useSyncDeployTargets(workspace, repository);
  const stored = useWorkspaceCollection<DeployTargetRow>("deployTargets", targetSig, workspace ?? null);
  const deploys = useWorkspaceCollection<TeamDeployRow>("teamDeploys", deploySig, workspace ?? null);
  const productions = useWorkspaceCollection<DeployProductionRow>("deployProductions", productionSig, workspace ?? null);
  const targets = useMemo(() => stored.map((t) => readQueue(t, deploys)), [stored, deploys]);
  return useMemo(() => ({ targets, deploys, productions, ready, failed }), [targets, deploys, productions, ready, failed]);
}
