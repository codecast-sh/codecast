// An open pull request's way to production, on its own page, as its card on the Deploys page draws it: the five-stage
// track of the change that holds it (DeployChange RecordTrack), named by its title. A pull request no record holds
// keeps the PR · CI · Review · Merge stepper (ShipTrack), read from its Ship run, else from what GitHub says. Beside it the press it calls for (Ship when no run carries it, the decision a waiting run
// asks for), where it goes once merged, its shepherd, and the way to its card on the Deploys page, always there for a
// reader on the team. A merged pull request has the Production band instead (PRDeploy).
import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { normalizeRepository } from "@codecast/shared/contracts";
import { onPrHead } from "@codecast/shared/contracts/deployTargets";
import { entityRoute } from "@codecast/shared/entities";
import type { PrDeployModel } from "../../hooks/usePrDeploy";
import { useShipping } from "../../hooks/useSyncShipping";
import { CHANGE_STEPS, isMerged, prState, prStepper, runState, runWordTarget, stepper, trackFor } from "../../lib/deploys/board";
import { teamWorkspaceKey } from "../../lib/workspaceScope";
import { deploysFocusHref } from "../../lib/deploys/focus";
import { ShipTrack } from "../deploys/ShipTrack";
import { RecordTrack } from "../deploys/DeployChange";
import { RunWord } from "../deploys/ShippingColumn";
import { useSessionAsk } from "../../hooks/useJourneyViewer";
import { useCodeChange } from "../../hooks/useCodeChanges";
import { usePullLifecycle } from "../../hooks/usePullLifecycle";
import { useRunChange } from "../../hooks/useRunChange";
import { EntityIdPill } from "../EntityIdPill";
import { ShipControl } from "../ShipControl";
import { PRShipsTo } from "./PRDeploy";

export function PRShipStrip({ pr, model, shepherd, authed, runVerdict, change: held = null }: {
  pr: any;
  model: PrDeployModel;
  /** The verdict a run's reviewer gave on the PR's head (the header's Review figure), which GitHub never holds. */
  runVerdict?: string | null;
  /** The shepherd control: the session that owns the pull request until it merges. */
  shepherd: ReactNode;
  authed: boolean;
  /** `chg-N` of the change that holds the pull request. */
  change?: string | null;
}) {
  const { shipping, live, failed } = useShipping(model.open ? teamWorkspaceKey(model.teamId) : null);
  const repo = normalizeRepository(model.repository);
  // The newest run carrying this pull request (the server keeps only runs still on their way to main): by its number,
  // else by a task it names when the run recorded no PR, as the Deploys page reads it (board openPrs).
  const tasks = new Set<string>((pr.task_ids ?? []).map(String));
  const carrier = (shipping?.runs ?? [])
    .filter((r) => !isMerged(r))
    .filter((r) => (r.pr ? r.pr.number === model.number && normalizeRepository(r.pr.repository || model.repository) === repo : !!r.task_id && tasks.has(String(r.task_id))))
    .sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
  // Judged on the head GitHub has the PR on, as the header's Review figure is: a push the run has not recorded yet
  // (Resolve conflict's force-push) leaves its verdicts on the head before.
  const run = carrier ? onPrHead(carrier, pr.head_sha) : null;
  const change = held ?? run?.change_short_id ?? null;
  const ask = useSessionAsk(run);
  // The change's own read, kept live here: this page is about the one pull request it holds.
  const { change: record } = useCodeChange(model.open ? change : null);
  const own = run?.change_short_id === change;
  const ofRun = useRunChange(own ? run : null, ask);
  const ofPull = usePullLifecycle(own ? null : change, pr, !!shipping || failed);
  const lifecycle = own ? ofRun : ofPull;
  if (!model.open) return null;
  const title = record?.title ?? (own ? run?.change_title : null);
  const state = run ? runState(run, ask) : prState(pr, runVerdict);
  const steps = run ? stepper(run) : prStepper(pr, runVerdict);
  const to = run ? runWordTarget(run, ask) : null;
  const decide = to ? <RunWord to={to} word={state.word} /> : undefined;
  const deploysHref = model.teamId ? deploysFocusHref({ team: model.teamId, repository: model.repository, target: model.shipsTo?.[0]?.target.name ?? null, focus: { kind: "pr", pr: model.number } }) : null;
  const goesTo = model.declares && model.shipsTo?.length ? <PRShipsTo model={model} /> : null;
  return (
    <section className="pr-rise pr-ship mt-3" style={{ ["--d" as string]: "240ms" }} data-pr-ship={run ? "run" : "pr"} aria-label="Shipping">
      <span className="pr-ship-label text-mark uppercase tracking-wider text-sol-text-dim">Shipping</span>
      <div className="pr-ship-body">
        <div className="pr-ship-line">
          {lifecycle
            ? <RecordTrack lifecycle={lifecycle} href={own && to ? ("decision" in to ? `/decisions/${to.decision}` : `/conversation/${to.session}`) : null} />
            : <ShipTrack track={run ? trackFor(run) : CHANGE_STEPS} steps={steps} state={state} word={decide} />}
          <span className="pr-ship-act">
            {/* Only once this window has read the runs itself: a press on a cached answer could start a second run. */}
            {authed && !run && (live || failed || !model.teamId) ? <ShipControl target={{ kind: "pull_request", id: String(pr._id) }} size="compact" /> : null}
            {deploysHref ? (
              <Link href={deploysHref} className="pr-ship-deploys" data-pr-ship-deploys>
                Open on Deploys<ArrowUpRight className="w-3.5 h-3.5" aria-hidden />
              </Link>
            ) : null}
          </span>
        </div>
        <div className="pr-ship-meta">
          {change ? (
            <Link className="pr-ship-change" href={entityRoute("change", change)!} data-pr-change={change}>
              {title ? <span className="pr-ship-title">{title}</span> : null}<span className="pr-ship-id">{change}</span>
            </Link>
          ) : run?.task_short_id ? <span className="pr-ship-run">Ship run for <EntityIdPill type="task" shortId={run.task_short_id} /></span> : null}
          {goesTo ? <span className="pr-ship-goes"><span className="text-sol-text-dim">Goes to</span>{goesTo}</span> : null}
          {shepherd}
        </div>
      </div>
    </section>
  );
}
