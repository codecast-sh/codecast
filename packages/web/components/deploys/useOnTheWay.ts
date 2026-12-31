// What the Deploys page's views over every change read (deploys.md DP22, DP23): the changes on main, and each change on
// its way with where it stands and how long is left. One hook, so the list and the track never tell a change apart.
import { useMemo } from "react";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { ShippingRun, ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import type { MergeQueues } from "../../hooks/useMergeQueues";
import { useCodeChanges, useSyncCodeChanges } from "../../hooks/useCodeChanges";
import { codeChangeEndedAt } from "../../lib/changes/record";
import { strictWorkspaceKey } from "../../lib/workspaceScope";
import { blockedWaitOf, runAskOf, type AskRow } from "../../lib/ship/sessionAsk";
import { repositoryOfRun, runOwner, shippingRuns, type DeployLine } from "../../lib/deploys/board";
import { commitsOnMain, liveIn, onTheirWay } from "../../lib/deploys/commits";
import { deployTimes, left, tripsOf } from "../../lib/deploys/forecast";
import { oneRunPerChange } from "../../lib/deploys/shippingChanges";
import { changeStatus, type Asking } from "../../lib/deploys/status";
import type { DeployProductionRow, DeployTargetRow, TeamDeployRow } from "../../lib/deploys/targets";
import { useInboxStore } from "../../store/inboxStore";

export type EveryChangeProps = {
  targets: ReadonlyArray<DeployTargetRow>;
  deploys: ReadonlyArray<TeamDeployRow>;
  productions: ReadonlyArray<DeployProductionRow>;
  /** Null while it is read. */
  shipping: { runs: ReadonlyArray<ShippingRun>; shippers: ReadonlyArray<ShippingShipper> } | null;
  shippingError?: boolean;
  pulse?: ShipPulse | null;
  queues?: MergeQueues | null;
  asking?: Asking;
  checkouts: ReadonlyArray<Pick<CheckoutRow, "path" | "repository" | "branch" | "upstream">>;
  linesByDeploy?: ReadonlyMap<string, ReadonlyArray<DeployLine>>;
  onLinesWanted?: (deployIds: string[]) => void;
  me: string | null;
  now: number;
};

export function useOnTheWay(p: EveryChangeProps) {
  const { now, me } = p;
  const shippers = p.shipping?.shippers;
  const main = useMemo(() => commitsOnMain({ targets: p.targets, deploys: p.deploys, productions: p.productions, shippers: shippers ?? [], lines: p.linesByDeploy, now }), [p.targets, p.deploys, p.productions, shippers, p.linesByDeploy, now]);
  const repositories = useMemo(() => [...new Set(p.targets.map((x) => x.repository))], [p.targets]);
  const tagIn = repositories.length > 1 ? p.targets[0]?.workspace ?? null : null;

  // A change shipped twice is its newest run, and one already on main or closed is none.
  const space = strictWorkspaceKey(p.targets[0]?.workspace ?? null);
  useSyncCodeChanges(space);
  const records = useCodeChanges(space);
  const sent = p.shipping?.runs;
  const { moving, dropped } = useMemo(() => {
    const ended = new Set(records.filter((c) => codeChangeEndedAt(c)).map((c) => c._id));
    const runs = oneRunPerChange(sent ?? [], (id) => ended.has(id));
    // Every repository's runs not on main: a pull request merged by hand is on main already.
    const each = repositories.map((repository) => {
      const landedPrs = new Set([...main.next, ...main.live].flatMap((c) => (c.pr && c.repository === repository ? [c.pr] : [])));
      return shippingRuns(runs, { repository, checkouts: p.checkouts, now, landedPrs });
    });
    return { moving: each.flatMap((x) => x.moving), dropped: each.flatMap((x) => x.dropped) };
  }, [sent, records, repositories, main, p.checkouts, now]);
  const asks = moving.some((r) => blockedWaitOf(r)) || dropped.some((r) => blockedWaitOf(r));
  const decisions = useInboxStore((s) => (asks ? (s.sessionDecisions as Record<string, AskRow>) : null));
  const repoOf = (r: ShippingRun) => (repositories.length === 1 ? repositories[0] : repositoryOfRun(r, p.checkouts) ?? repositories[0]);
  const askOf = (r: ShippingRun) => (decisions ? runAskOf(r, decisions, me) : null);
  const queueOf = (r: ShippingRun) => p.queues?.get(normalizeRepository(repoOf(r))) ?? null;
  const ownerOf = (r: ShippingRun) => runOwner(r, shippers ?? []);
  const stand = (run: ShippingRun) => ({ run, status: changeStatus(run, { now, pulse: p.pulse, ask: askOf(run), queue: queueOf(run), asking: p.asking }) });
  const forecast = useMemo(() => ({ trips: tripsOf(shippers ?? []), deploy: left(deployTimes(p.deploys), 0) }), [shippers, p.deploys]);
  const way = onTheirWay(moving.map(stand), { ...forecast, now });
  const stopped = onTheirWay(dropped.map(stand), { ...forecast, now }).sort((a, b) => b.run.updated_at - a.run.updated_at);
  // What a target nobody could read still owes is not in the count.
  const owed = main.next.length + main.unlisted;
  const nextCount = main.unread.length ? (owed ? `${owed}+` : "–") : owed;
  const nextTimes = main.next.map(liveIn);
  const nextAt = nextTimes.length && nextTimes.every(Boolean) ? Math.max(...nextTimes.map((x) => x!.mid)) : null;
  const paused = p.productions.find((x) => x.pause && repositories.includes(x.repository))?.pause ?? null;
  return { main, owed, nextCount, repositories, space, records, tagIn, way, stopped, nextAt, paused, repoOf, askOf, queueOf, ownerOf };
}
