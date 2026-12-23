"use client";
// What a Shipping card says under its track (deploys.md DP21): who acts next and what happens then, and behind Details,
// the stations it went through with how long each took and the signs of life it was judged by. And where a change on main
// has got to on each service it touches, each with the deploy that proves it.
import { createContext, useContext, useId, useState } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { DeployReach, ReachState, TargetReach } from "@codecast/shared/contracts/deployReach";
import type { ShipPulseRun } from "@codecast/shared/contracts/shipStatus";
import { ago } from "../../lib/deploys/board";
import { holdWords, stationTimes, type ChangeStatus, type Owner, type ProofState, type ServiceProof } from "../../lib/deploys/status";
import { ageShort } from "../../lib/lineFlow";
import { useDeployReachRead } from "../../hooks/useDeployReach";
import { EntityIdPill } from "../EntityIdPill";
import "./deploys.css";

function OwnerRef({ owner }: { owner: Owner }) {
  switch (owner.kind) {
    case "session": return <EntityIdPill type="session" id={owner.id} wide />;
    case "task": return <EntityIdPill type="task" id={owner.id} wide />;
    case "decision": return <>{owner.people.length ? <span>{owner.people.join(", ")}</span> : null}<EntityIdPill type="decision" id={owner.id} compact /></>;
    case "name": return <span>{owner.name}</span>;
  }
}

/** Who acts next and what happens then. A change that waits its turn has no owner to name, so it only says what is next. */
export function ChangeFacts({ status, evidence = [] }: { status: ChangeStatus; evidence?: string[] }) {
  return (
    <dl className="dpp-facts">
      {status.owner ? <><dt>With</dt><dd data-change-owner={status.owner.kind}><OwnerRef owner={status.owner} /></dd></> : null}
      <dt>Next</dt><dd data-change-next>{status.next}</dd>
      {evidence.length ? <><dt>Proof</dt><dd data-change-proof>{evidence.join(". ")}</dd></> : null}
    </dl>
  );
}

/** "5m ago", or "just now" inside the first minute. */
const since = (now: number, at: number) => (now - at < 60_000 ? "just now" : `${ago(now, at)} ago`);
const dur = (ms: number) => (ms < 60_000 ? "under 1m" : ageShort(ms));

/** The stations a run went through and what its last signs of life were, behind one press. */
export function RunDetails({ run, life, now }: { run: ShippingRun; life: ShipPulseRun | null; now: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="dpp-drill">
      <button type="button" className="dpp-drill-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} data-change-details={run._id}>
        <ChevronRight className="dpp-chev" aria-hidden />Details<span className="sr-only"> of {run.task_title ?? run.task_short_id ?? "this change"}</span>
      </button>
      {open ? <div id={id} className="dpp-drill-body"><RunDetailsBody run={run} life={life} now={now} /></div> : null}
    </div>
  );
}

function RunDetailsBody({ run, life, now }: { run: ShippingRun; life: ShipPulseRun | null; now: number }) {
  const stations = stationTimes(run, now);
  const line = life?.line;
  return (
    <>
      {stations.length ? (
        <ol className="dpp-stations" aria-label="Stations, last visit to each">
          {stations.map((s) => (
            <li key={s.id} data-status={s.status}>
              <span>{s.label}</span>
              <span className="dpp-station-word">{s.status === "running" ? "now" : s.status === "failed" ? "failed" : "done"}</span>
              <time title={s.started_at ? `Entered ${new Date(s.started_at).toLocaleString()}` : undefined}>{s.ms == null ? "no time recorded" : dur(s.ms)}</time>
            </li>
          ))}
        </ol>
      ) : <p className="dpp-none">No station has started</p>}
      <dl className="dpp-facts">
        <dt>Started</dt><dd>{since(now, run.created_at)}</dd>
        {(run.holds ?? []).map((h, i) => <FactHold key={i} words={holdWords(h, now).why} />)}
        {life?.session ? <><dt>Session</dt><dd>{life.session.running ? "running" : "not running"}, last wrote {since(now, life.session.last_active_at)}</dd></> : null}
        {life?.session?.note ? <><dt>Its own note</dt><dd data-change-note>“{life.session.note.text}” written {since(now, life.session.note.at)}, not checked</dd></> : null}
        {life?.machine ? <><dt>Machine</dt><dd>{life.machine.name}, {life.machine.online ? "online" : `offline, last seen ${since(now, life.machine.last_seen)}`}</dd></> : null}
        {line?.state === "waits" ? <><dt>Merge line</dt><dd>last asked for its turn {since(now, line.asked_at)}</dd></> : null}
        {run.status === "running" && !life ? <><dt>Activity</dt><dd>Could not be read</dd></> : null}
      </dl>
      <Link href={`/workflows/runs/${run._id}`} className="dpp-log">Open the run</Link>
    </>
  );
}

const FactHold = ({ words }: { words: string }) => <><dt>On hold</dt><dd>{words}</dd></>;

/* ───────────── A change on main, service by service ───────────── */

const REACH: Record<ReachState, { word: string; tone: string }> = {
  live: { word: "Live", tone: "green" },
  going_out: { word: "Going out", tone: "yellow" },
  queued: { word: "Asked for", tone: "muted" },
  failed: { word: "Deploy failed", tone: "red" },
  rolled_back: { word: "Rolled back", tone: "orange" },
  waiting: { word: "Not live yet", tone: "muted" },
};

/** What proves each service's version, by `repository#target` (lib/deploys/status serviceProof): the page has the targets,
 *  the rows below only their names. */
export const ServiceProofs = createContext<ReadonlyMap<string, ServiceProof>>(new Map());

/** A deploy that went live says "Live" only where the service answered with its version. */
const DEPLOYED: Record<ProofState, { word: string; tone: string; note: string }> = {
  confirmed: { word: "Live", tone: "green", note: "one process confirmed, others not checked" },
  differs: { word: "Deployed", tone: "orange", note: "but it answers another version" },
  unread: { word: "Deployed", tone: "muted", note: "the service could not be read" },
  recorded: { word: "Deployed", tone: "muted", note: "from its record; nothing reads the service" },
  unknown: { word: "Deployed", tone: "muted", note: "from its record; nothing reads the service" },
};

/** One service's word on a change, with the deploy that says so. */
function ServiceRow({ t, repository, now }: { t: TargetReach; repository: string | null; now: number }) {
  const proofs = useContext(ServiceProofs);
  const proved = t.state === "live" ? DEPLOYED[proofs.get(`${repository}#${t.target}`)?.state ?? "unknown"] : null;
  const w = proved ?? REACH[t.state];
  return (
    <li data-tone={w.tone} data-reach-target={t.target} data-reach-state={t.state}>
      <b>{t.target}</b>
      <span className="dpp-reach-word">{w.word}</span>
      <span className="dpp-reach-proof">
        {t.deploy ? <><EntityIdPill type="deploy" id={t.deploy.short_id} compact /><time title={new Date(t.deploy.at).toLocaleString()}>{ago(now, t.deploy.at)}</time></>
          : t.now ? <>runs {(t.now.sha ?? "").slice(0, 7) || "an earlier version"}</> : "no deploy recorded"}
        {proved ? <span>{proved.note}</span> : null}
        {t.dormant ? <span>rarely deployed</span> : null}
      </span>
    </li>
  );
}

export function ReachList({ reach, repository, now }: { reach: Pick<DeployReach, "targets">; repository: string | null; now: number }) {
  return <ul className="dpp-reach" aria-label="Where it is live">{reach.targets.map((t) => <ServiceRow key={t.target} t={t} repository={repository} now={now} />)}</ul>;
}

/** A row's "Where": read only once opened, so a page of commits asks nothing until someone wants one. */
export function CommitReach({ repository, sha, now }: { repository: string; sha: string; now: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="dpp-where">
      <button type="button" className="dpp-drill-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} data-commit-where={sha.slice(0, 7)}>
        <ChevronRight className="dpp-chev" aria-hidden />Services<span className="sr-only"> running {sha.slice(0, 7)}</span>
      </button>
      {open ? <div id={id} className="dpp-where-body"><CommitReachRead repository={repository} sha={sha} now={now} /></div> : null}
    </div>
  );
}

function CommitReachRead({ repository, sha, now }: { repository: string; sha: string; now: number }) {
  const { reach, ready, failed } = useDeployReachRead(`${repository}@${sha}`);
  if (reach) return <ReachList reach={reach} repository={repository} now={now} />;
  return <span className="dpp-dim" role="status">{failed ? "Could not be read" : ready ? "No service is recorded as carrying it" : "Reading…"}</span>;
}
