// What the runs of a workspace's changes say beyond their facts: signs of life, the merge queues and the time left
// (lib/changes/stand). Asked for once a minute, and only while something runs. Every surface that lists changes reads them here.
import { useCallback, useMemo } from "react";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import { onTheirWay, type OnItsWay } from "../lib/deploys/commits";
import { deployTimes, left, tripsOf } from "../lib/deploys/forecast";
import { changeStatus, pulseNow, type ChangeStatus } from "../lib/deploys/status";
import type { Asked } from "../lib/changes/stand";
import { canAnswer } from "../lib/ship/journey";
import type { TeamDeployRow } from "../lib/deploys/targets";
import { blockedWaitOf, runAskOf, type AskRow } from "../lib/ship/sessionAsk";
import type { StrictWorkspaceKey } from "../lib/workspaceScope";
import { useInboxStore } from "../store/inboxStore";
import type { ChangeShipping, RepoChange } from "./useChangesOf";
import { useCoarseNow } from "./useCoarseNow";
import { useMergeQueues } from "./useMergeQueues";
import { useShipPulse } from "./useShipPulse";

const NO_REPOSITORIES: string[] = [];

/** Whom a change waiting on a person waits on: the decision's row where this window holds it, else the names its run gives. */
function askedOf({ kind, owner }: ChangeStatus, decisions: ReadonlyMap<string, AskRow>, me: string | null): Asked | null {
  if (kind !== "person" || !owner) return null;
  if (owner.kind === "name") return { decision: null, who: owner.name, mine: false };
  if (owner.kind !== "decision") return null;
  const row = decisions.get(owner.id);
  return { decision: owner.id, who: owner.people.join(", ") || null, mine: canAnswer(row, me), over: !!row && row.status !== "pending" && row.status !== "checking" };
}

/** What each change's run says of it, by the change's key. */
export function useStands(workspace: StrictWorkspaceKey | null, changes: ReadonlyArray<RepoChange>, shipping: ChangeShipping | null | undefined, deploys: ReadonlyArray<TeamDeployRow>): ReadonlyMap<string, OnItsWay & { asked: Asked | null }> {
  const sent = useMemo(() => changes.flatMap((c) => (c.ship ? [{ key: c.key, repository: c.repository, run: c.ship }] : [])), [changes]);
  const running = useMemo(() => sent.filter((x) => x.run.status === "running"), [sent]);
  const { pulse, asking: pulseAsked } = useShipPulse(running.length ? workspace : null);
  const repositories = useMemo(() => (running.length ? [...new Set(running.map((x) => x.repository).filter(Boolean))] : NO_REPOSITORIES), [running]);
  const { queues, asking: queueAsked } = useMergeQueues(repositories);
  const asks = useMemo(() => sent.some(({ run }) => blockedWaitOf(run) || run.ask || run.gate_decision_short_id || run.holds?.[0]?.kind === "decision"), [sent]);
  const decisions = useInboxStore((s) => (asks ? (s.sessionDecisions as Record<string, AskRow>) : null));
  const me = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const askOf = useCallback((run: ShippingRun) => (decisions ? runAskOf(run, decisions, me) : null), [decisions, me]);
  const byShort = useMemo(() => new Map(Object.values(decisions ?? {}).flatMap((d) => (d?.short_id ? [[d.short_id, d] as const] : []))), [decisions]);
  const now = useCoarseNow(60_000);
  const trips = useMemo(() => tripsOf(shipping?.shippers ?? []), [shipping]);
  return useMemo(() => {
    const keys = new Map(sent.map((x) => [x.run._id, x.key]));
    const stands = sent.map(({ run, repository }) => ({ run, repository, status: changeStatus(run, { now, pulse, ask: askOf(run), queue: queues.get(normalizeRepository(repository)) ?? null, asking: { pulse: pulseAsked, queue: queueAsked } }) }));
    // With no reading of them at all, signs of life say nothing of any run, and each keeps what its facts say.
    if (!pulseNow(pulse, now)) for (const x of stands) if (x.status.kind === "unknown") x.status = { ...x.status, kind: "reading" };
    // Each repository has a merge line and deploys of its own.
    const lines = [...new Set(stands.map((x) => normalizeRepository(x.repository)))].map((r) => ({
      line: stands.filter((x) => normalizeRepository(x.repository) === r), deploy: left(deployTimes(deploys.filter((d) => normalizeRepository(d.repository) === r)), 0),
    }));
    return new Map(lines.flatMap(({ line, deploy }) => onTheirWay(line, { trips, deploy, now })).map((x) => [keys.get(x.run._id)!, { ...x, asked: askedOf(x.status, byShort, me) }]));
  }, [sent, now, pulse, askOf, queues, pulseAsked, queueAsked, trips, deploys, byShort, me]);
}
