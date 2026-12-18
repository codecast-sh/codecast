"use client";
// The pipelines in the flows app (docs/architecture/pipeline.md PL6). /flows
// lands on the team's pipelines, each repo a compact live strip that opens
// its page; /flows/pipeline?repo=<owner/repo> is one pipeline whole, with
// what is live per target, what waits on main and what is in flight, and a
// panel on each station.
import { memo, type ReactNode } from "react";
import Link from "next/link";
import { usePipelineModels } from "../../../hooks/usePipelines";
import { usePipeline, useSyncPipelines } from "../../../hooks/useSyncPipelines";
import { useCheckouts, useSyncCheckouts } from "../../../hooks/useSyncCheckouts";
import { teamWorkspaceKey } from "../../../lib/workspaceScope";
import { useInboxStore } from "../../../store/inboxStore";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { pipelineHref, targetsIn, type PipelineModel, type PipelinePlace } from "../../../lib/line/pipelineModel";
import { stuckCheckouts } from "../../../lib/line/checkoutsModel";
import { PipelineDiagram } from "./PipelineDiagram";

const teamOf = (workspace: string | null) => (workspace?.startsWith("team:") ? workspace.slice(5) : null);

/** A pipeline's state in figures: changes in flight, commits waiting on main, deploys going out, what is stuck or
 *  failed. Each opens the pipeline's page at the list it counts; a figure with nothing to count is left out. */
export function Figures({ model, stuckCheckouts: stuckN }: { model: PipelineModel; stuckCheckouts: number }) {
  const going = targetsIn(model, "going").length;
  const stuck = targetsIn(model, "stuck").length;
  const failed = targetsIn(model, "failed").length;
  const fig = (n: number | string, words: string, place: PipelinePlace, key: string, bad = false) => (
    <Link className="rpl-fig" href={pipelineHref(model.repository, place)} data-on={!bad && n ? "" : undefined} data-tone={bad ? "bad" : undefined} data-rpl-fig={key}><b className="lw-num">{n}</b> {words}</Link>
  );
  const waiting = model.main.reading && !model.main.waiting ? "…" : model.main.waiting;
  return (
    <span className="rpl-figs">
      {model.change.inFlight ? fig(model.change.inFlight, "in flight", { open: "flight" }, "flight") : null}
      {waiting ? fig(waiting, "waiting on main", { open: "main" }, "main") : null}
      {going ? fig(going, "going out", { open: "targets", targets: "going" }, "going") : null}
      {stuck ? fig(stuck, stuck === 1 ? "deploy stuck" : "deploys stuck", { open: "targets", targets: "stuck" }, "stuck", true) : null}
      {failed ? fig(failed, "failed", { open: "targets", targets: "failed" }, "failed", true) : null}
      {stuckN ? fig(stuckN, stuckN === 1 ? "checkout stuck" : "checkouts stuck", { checkouts: "stuck" }, "checkouts", true) : null}
    </span>
  );
}

/** /flows: every pipeline of the team, each a strip that opens its page. */
/** `strip`: the Flows figures under the page's title (FlowsStrip). */
export const PipelinesStage = memo(function PipelinesStage({ workspace, strip = null }: { workspace: string | null; strip?: ReactNode }) {
  const { models, pipelines, ready, failed } = usePipelineModels(workspace);
  // Each card counts its repo's stuck checkouts: the team's checkouts feed once here.
  useSyncCheckouts(teamWorkspaceKey(teamOf(workspace)));
  const checkouts = useCheckouts(teamWorkspaceKey(teamOf(workspace)));
  const stuckIn = (repo: string) => stuckCheckouts(checkouts.filter((c) => c.repository === repo.toLowerCase())).length;
  // The strip stands under the title whatever the list holds.
  if (!ready && !models.length) return <div className="rpl-landing">{strip}<div className="lw-skeleton" aria-busy><i style={{ width: "70%" }} /><i style={{ width: "54%" }} /></div></div>;
  if (!models.length) return <div className="rpl-landing">{strip}<div className="rpl-empty"><b>{failed ? `Pipelines ${failed}` : workspace?.startsWith("team:") ? "No pipelines published" : "Pipelines belong to a team"}</b></div></div>;
  return (
    <div className="rpl-landing">
    {strip}
    <div className="rpl-list" data-pipelines>
      {models.map((m, i) => (
        <article key={m.repository} className="rpl-card" data-pipeline-repo={m.repository}>
          <header className="rpl-card-head">
            <Link href={pipelineHref(m.repository)} className="rpl-card-name">{m.name}</Link>
            <span className="rpl-card-repo">{m.repository}</span>
            <Figures model={m} stuckCheckouts={stuckIn(m.repository)} />
          </header>
          {/* Each station's pill opens the pipeline at that station; the card's name opens it whole. */}
          <div className="rpl-card-body">
            <PipelineDiagram model={m} pipeline={pipelines[i]} teamId={teamOf(workspace)} compact />
          </div>
        </article>
      ))}
    </div>
    </div>
  );
});

/** /flows/pipeline?repo=: one pipeline, whole. */
/** `pickSpace`: read another workspace (the flows app's switcher), for an address whose repository lives there. */
export const RepoPipelineStage = memo(function RepoPipelineStage({ workspace, repository, pickSpace, strip = null }: { workspace: string | null; repository: string; pickSpace?: (key: string) => void; strip?: ReactNode }) {
  const { models, pipelines, ready, failed } = usePipelineModels(workspace);
  const i = models.findIndex((m) => m.repository === repository.toLowerCase());
  const model = models[i] ?? null;
  if (!model) {
    // The address names the repository: when another of the viewer's teams holds its pipeline, the page reads that one.
    const finder = pickSpace ? <PipelineFinder repository={repository} except={teamOf(workspace)} onFound={(team) => pickSpace(`team:${team}`)} /> : null;
    if (!ready) return <>{finder}<div className="lw-skeleton" aria-busy><i style={{ width: "70%" }} /></div></>;
    return <>{finder}<div className="rpl-empty"><b>{failed ? `Pipelines ${failed}` : `No pipeline for ${repository} in any of your teams`}</b><Link href="/flows" className="lw-chip">Every pipeline</Link></div></>;
  }
  // The overview carries the page's header (name, Edit pipeline, Share), its lanes, its drawer and its checkouts.
  return (
    <div className="rpl-page" data-pipeline-page={model.repository}>
      <PipelineDiagram model={model} pipeline={pipelines[i]} teamId={teamOf(workspace)} strip={strip} />
    </div>
  );
});

/** Looks for a repository's pipeline in each of the viewer's other teams, and names the first team that has it. */
function PipelineFinder({ repository, except, onFound }: { repository: string; except: string | null; onFound: (team: string) => void }) {
  const teams = useInboxStore((s) => (Array.isArray(s.teams) ? s.teams : Object.values((s.teams ?? {}) as Record<string, { _id?: string }>)).map((t: { _id?: string }) => t._id).filter((id): id is string => !!id && id !== except).join(","));
  return <>{teams ? teams.split(",").map((t) => <TeamPipelineProbe key={t} team={t} repository={repository} onFound={onFound} />) : null}</>;
}

function TeamPipelineProbe({ team, repository, onFound }: { team: string; repository: string; onFound: (team: string) => void }) {
  useSyncPipelines(team);
  const found = !!usePipeline(team, repository);
  useWatchEffect(() => { if (found) onFound(team); }, [found, team, onFound]);
  return null;
}
