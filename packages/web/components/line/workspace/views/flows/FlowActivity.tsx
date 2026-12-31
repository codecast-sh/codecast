"use client";
// The Flows stage's activity rail (FlowsStage): what the live flows' runs just
// did, newest first. A run reads as where it stands (at a station, waiting on
// a person there, stalled there, failed, finished) with its problem and how
// long ago it moved. The filters narrow to what needs a look (on a person,
// stalled, failed) and show only when any run is in that state. The live ones
// (in flight, running, on a person, stalled) list exactly the runs the flow
// map counted (flowMapRuns), narrowed to a flow (`lane`) and a station (`at`),
// so every count on the page that opens this list opens the runs it counts. A
// row opens the run.
import { useMemo, useState } from "react";
import Link from "next/link";
import { X } from "lucide-react";
import { STALLED_MS, flowMapRuns, type FlowMap, type FlowMapStand } from "@codecast/shared/contracts/flowMap";
import type { FlowRun } from "../../../../../hooks/useFlowLibrary";
import { segmentTopOf } from "@codecast/shared/contracts/flowPool";
import { useSyncRunsByIds } from "../../../../../hooks/useSyncRuns";
import { ageShort } from "../../../../../lib/lineFlow";
import { RunSubjectId } from "../../../../ship/RunSubject";
import type { LineViewProps } from "../types";

/** The rows the rail draws before "Show more". */
const SHOWN = 40;
const NO_RUNS: FlowRun[] = [];

export type RunState = "live" | "you" | "stalled" | "failed" | "done";
const FILTERS: Array<{ key: ActivityFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "flight", label: "In flight" },
  { key: "running", label: "Running" },
  { key: "you", label: "On a person" },
  { key: "stalled", label: "Stalled" },
  { key: "failed", label: "Failed" },
  { key: "check", label: "At a check" },
  { key: "land", label: "Landing" },
];

/** The filters the flow map counts, and the stand each lists. */
const MAP_FILTERS = { flight: "live", running: "running", you: "waiting", stalled: "stalled" } as const;
type MapFilter = keyof typeof MAP_FILTERS;
const isMapFilter = (f: string): f is MapFilter => f in MAP_FILTERS;
const STATE_OF: Record<FlowMapStand, RunState> = { moving: "live", stalled: "stalled", waiting: "you" };

/** Where a run stands now: a paused run waits on a person, a running one unchanged for STALLED_MS is stalled. */
function runState(r: FlowRun, now: number): RunState {
  if (r.status === "paused") return "you";
  if (r.status === "failed") return "failed";
  if (r.status === "completed") return "done";
  return now - r.updated_at >= STALLED_MS ? "stalled" : "live";
}

function runWords(r: FlowRun, st: RunState): string {
  const at = r.current_node_label ?? r.current_node_id ?? null;
  switch (st) {
    case "you": return at ? `Waits at ${at}` : "Waits on a person";
    case "stalled": return at ? `Stalled at ${at}` : "Stalled";
    case "failed": return at ? `Failed at ${at}` : "Failed";
    // A run that reached an end node reads as finished; one that stopped mid-flow names where.
    case "done": return at && !/^(exit|end|done|finish(ed)?)$/i.test(at) ? `Ended at ${at}` : "Finished";
    default: return r.status === "pending" ? "Starting" : at ? `At ${at}` : "Running";
  }
}

export type ActivityFilter = RunState | "all" | "check" | "flight" | "running" | "land";
/** What the Build stage counts as in flight: running, waiting on a person, or stalled. */
const IN_FLIGHT: ReadonlySet<RunState> = new Set(["live", "you", "stalled"]);

const rowsOf = (runs: FlowRun[], now: number) => runs.map((r) => ({ r, st: runState(r, now) })).sort((a, b) => b.r.updated_at - a.r.updated_at);

/** `filter`/`onFilter`: which runs it lists, held in the address so a count that opens it can narrow it. `lane`, `at`:
 *  the flow and station the address narrows the live filters to. `map`: the flow map whose counts the live filters
 *  list. `runs`: the family's runs, for All, Failed and finished. `byId`: every run the store holds, for the rows the
 *  map names. `atCheck`, `landing`: the runs of any flow at a check, and waiting to land. */
/** `narrowed`: the flow and station the list is narrowed to, in words, and `onWiden` drops them. `people`: the live runs
 *  of a person's session; lane `people` lists them and lane `checks` the runs at a check, `at` naming one, so the
 *  Loop's counts over those runs open exactly them. */
export function FlowActivity({ runs, byId, map, lane = null, at = null, narrowed = null, onWiden, atCheck, landing, people = NO_RUNS, flowLabel, now, href, filter, onFilter: setFilter }: { runs: FlowRun[]; byId: ReadonlyMap<string, FlowRun>; map: FlowMap | null; lane?: string | null; at?: string | null; narrowed?: string | null; onWiden?: () => void; atCheck: FlowRun[]; landing: FlowRun[]; people?: FlowRun[]; flowLabel: (r: FlowRun) => string | null; now: number; href: LineViewProps["href"]; filter: ActivityFilter; onFilter: (f: ActivityFilter) => void }) {
  const [more, setMore] = useState(false);
  const atStation = (rs: FlowRun[]) => (at ? rs.filter((r) => segmentTopOf(r.current_node_id ?? "") === at) : rs);
  const pool = lane === "people" ? people : lane === "checks" ? atCheck : null;
  // Every filter reads the narrowed runs (`runs` arrives narrowed to the address's flow), so All, Failed and finished
  // list under the chip what the chip says.
  const rows = useMemo(() => rowsOf(atStation(pool ?? runs), now), [pool, runs, at, now]);
  // A check's own count (the Loop's "here") narrows At a check to that check.
  const checkRows = useMemo(() => rowsOf(atStation(atCheck), now), [atCheck, at, now]);
  const landRows = useMemo(() => rowsOf(landing, now), [landing, now]);
  // What the flow map counted under each live filter, by id; null from a server that names no runs.
  const named = useMemo(() => {
    const out = {} as Record<MapFilter, ReturnType<typeof flowMapRuns>>;
    for (const k of Object.keys(MAP_FILTERS) as MapFilter[]) out[k] = pool ? null : flowMapRuns(map, { lane, at, stand: MAP_FILTERS[k] });
    return out;
  }, [map, lane, at, pool]);
  const missing = useMemo(() => (isMapFilter(filter) ? (named[filter] ?? []).map((n) => n.id).filter((id) => !byId.has(id)) : []), [filter, named, byId]);
  useSyncRunsByIds(missing);
  const counts = useMemo(() => {
    const c: Record<string, number> = { check: checkRows.length, land: landRows.length };
    for (const x of rows) {
      c[x.st] = (c[x.st] ?? 0) + 1;
      if (IN_FLIGHT.has(x.st)) c.flight = (c.flight ?? 0) + 1;
      if (x.st === "live" || x.st === "stalled") c.running = (c.running ?? 0) + 1;
    }
    for (const k of Object.keys(MAP_FILTERS) as MapFilter[]) if (named[k]) c[k] = named[k]!.length;
    return c;
  }, [rows, checkRows, landRows, named]);
  // A filter the address names stays picked whatever it holds, so a count that opens it never lands on another list.
  const shownFilters = FILTERS.filter((f) => f.key === "all" || f.key === filter || counts[f.key]);
  const picked = filter;
  const list = picked === "all" ? rows
    : picked === "check" ? checkRows
    : picked === "land" ? landRows
    : isMapFilter(picked) && named[picked] ? named[picked]!.flatMap((n) => { const r = byId.get(n.id); return r ? [{ r, st: STATE_OF[n.stand] }] : []; }).sort((a, b) => b.r.updated_at - a.r.updated_at)
    : picked === "flight" ? rows.filter((x) => IN_FLIGHT.has(x.st))
    : picked === "running" ? rows.filter((x) => x.st === "live" || x.st === "stalled")
    : rows.filter((x) => x.st === picked);
  const shown = more ? list : list.slice(0, SHOWN);
  const waiting = isMapFilter(picked) && named[picked] ? named[picked]!.length - list.length : 0;
  return (
    <aside className="fs-rail" aria-label="Activity" data-flow-activity={rows.length} data-flow-activity-list={picked} data-flow-activity-n={list.length + waiting}>
      <h2 className="fs-col-h">Activity{narrowed ? <button type="button" className="lw-chip fs-rail-narrow" onClick={onWiden} title="Every flow" data-flow-activity-narrowed={narrowed}>{narrowed}<X className="w-3 h-3" aria-label="Every flow" /></button> : null}</h2>
      {shownFilters.length > 1 ? (
        <div className="fs-rail-f" role="tablist" aria-label="Show">
          {shownFilters.map((f) => (
            <button key={f.key} type="button" role="tab" aria-selected={picked === f.key} data-tone={f.key} onClick={() => setFilter(f.key)} data-flow-activity-filter={f.key}>
              {f.label}
            </button>
          ))}
        </div>
      ) : null}
      {list.length === 0 && !waiting ? <p className="fs-none">No runs yet</p> : (
        <ol className="fs-acts">
          {shown.map(({ r, st }) => {
            const flow = flowLabel(r);
            return (
              <li key={r._id}>
                {/* The whole row opens the run; the change it names opens the change. */}
                <div className="fs-act" data-state={st}>
                  <i className="fs-act-dot" data-state={st} aria-hidden />
                  <Link className="fs-act-what fs-act-open" href={href({ view: "problems", run: r._id, case: r.task_short_id ?? r.task_id ?? null })} data-state={st} data-flow-activity-run={r._id}>{runWords(r, st)}</Link>
                  <span className="fs-act-age lw-num">{ageShort(Math.max(0, now - r.updated_at))}</span>
                  <span className="fs-act-task">
                    {r.change_short_id ? <RunSubjectId run={r} className="fs-act-ref" /> : r.task_short_id ? <span className="fs-act-ref">{r.task_short_id}</span> : null}
                    {r.change_title ?? r.task_title ?? (r.change_short_id || r.task_short_id ? "" : "no task")}
                  </span>
                  {flow ? <span className="fs-act-flow">{flow}</span> : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {waiting > 0 ? <p className="fs-none" aria-busy data-flow-activity-loading={waiting}>Loading {waiting}</p> : null}
      {list.length > SHOWN ? <button type="button" className="fs-more" onClick={() => setMore(!more)}>{more ? "Show fewer" : `Show all ${list.length}`}</button> : null}
    </aside>
  );
}
