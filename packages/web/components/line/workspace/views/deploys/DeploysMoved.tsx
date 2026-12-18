"use client";
// The Line app's Deploys address (`view=deploys`). With `show=` (going, live,
// failed) it is the list a Loop figure counts: the workspace's deploys in that
// state (deploysIn, the one reading the figure and the list share), newest
// first, each opening its deploy. Without it, deploys have one home, the
// Deploys page, which opens at the named deploy on its own team; the address is
// replaced, so Back skips this hop.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { useWatchEffect } from "../../../../../hooks/useWatchEffect";
import { useTeamDeploys } from "../../../../../hooks/useFlowLoop";
import { deploysIn, isDeployShow, DEPLOY_SHOWS, type DeployShow } from "../../../../../lib/line/flowLoop";
import { ageShort } from "../../../../../lib/lineFlow";
import type { TeamDeployRow } from "../../../../../lib/deploys/targets";
import { entityRoute } from "@codecast/shared/entities";
import type { LineViewProps } from "../types";
import "./deployList.css";

const SHOW_WORDS: Record<DeployShow, string> = { going: "Going out", live: "Live today", failed: "Failed today" };

export function DeploysMoved(props: LineViewProps) {
  return isDeployShow(props.selection.show) ? <DeployList {...props} show={props.selection.show} /> : <ToDeploys {...props} />;
}

function ToDeploys({ selection }: LineViewProps) {
  const router = useRouter();
  const to = (selection.deploy ? entityRoute("deploy", selection.deploy) : null) ?? "/deploys";
  useWatchEffect(() => { router.replace(to); }, [to]);
  return null;
}

function DeployList({ space, workspace, href, select, show }: LineViewProps & { show: DeployShow }) {
  const deploys = useTeamDeploys<TeamDeployRow & { live_at?: number | null; created_at: number }>(space);
  const now = workspace.now;
  const counts = useMemo(() => Object.fromEntries(DEPLOY_SHOWS.map((k) => [k, deploysIn(deploys, k, now).length])) as Record<DeployShow, number>, [deploys, now]);
  const rows = useMemo(() => deploysIn(deploys, show, now).sort((a, b) => b.created_at - a.created_at), [deploys, show, now]);
  return (
    <section className="lw-deploys" aria-label="Deploys" data-deploy-list={show} data-deploy-list-n={rows.length}>
      <div className="lw-deploys-head">
      <div className="lw-seg" role="tablist" aria-label="Show">
        {DEPLOY_SHOWS.map((k) => (
          <a key={k} role="tab" aria-selected={k === show} href={href({ show: k })} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.button !== 0) return; e.preventDefault(); select({ show: k }); }} data-deploy-show={k}>
            {SHOW_WORDS[k]} <b className="lw-num">{counts[k]}</b>
          </a>
        ))}
      </div>
      <Link className="lw-chip" href="/deploys">Deploys page</Link>
      </div>
      {rows.length === 0 ? <p className="lw-empty">None</p> : (
        <ul className="lw-deploys-rows">
          {rows.map((d) => (
            <li key={d._id}>
              <Link href={entityRoute("deploy", d.short_id) ?? "/deploys"} className="lw-deploys-row" data-status={d.status} data-deploy-row={d.short_id}>
                <span className="lw-deploys-ref lw-num">{d.short_id}</span>
                <span className="lw-deploys-target">{d.target}</span>
                <span className="lw-deploys-repo">{d.repository}</span>
                <span className="lw-deploys-status" data-status={d.status}>{d.status}</span>
                <span className="lw-num lw-deploys-age">{ageShort(Math.max(0, now - (d.live_at ?? d.created_at)))}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
