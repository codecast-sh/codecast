// The whole loop a change moves through (the Flows page's Loop view, ct-87142):
// the rules people set over each stage, the two ways in (a person's session
// shipping through a flow, the line starting problems from signals), the
// checks both share, ship and watch, and what production sends back as the
// next signal. Each stage carries the counts the store holds now. Pure: the
// Loop view draws it from the flow map, the runs, the deploys and the flows
// the roles own.
import { deployPillState } from "../deploys/deployPill";
import type { FlowMap } from "@codecast/shared/contracts/flowMap";
import { segmentTopOf } from "@codecast/shared/contracts/flowPool";
import { flowOfRun, flowRunSlug, type AppFlow } from "./flowPool";
import type { OwnedFlow } from "./ownedFlows";
import { signalCounts } from "./pipeline";

type Run = { _id: string; status: string; workflow_slug?: string; repository?: string | null; current_node_id?: string | null };
type Deploy = { status: string; live_at?: number | null; created_at: number; workspace?: string };

/** The deploys a Loop figure counts and its list shows: going out now, live in the last day, failed in the last day. */
export const DEPLOY_SHOWS = ["going", "live", "failed"] as const;
export type DeployShow = (typeof DEPLOY_SHOWS)[number];
export const isDeployShow = (v: string | null | undefined): v is DeployShow => (DEPLOY_SHOWS as readonly string[]).includes(v ?? "");
export function deploysIn<D extends Deploy>(deploys: ReadonlyArray<D>, show: DeployShow, now: number): D[] {
  // Going out is what the Deploys page's pill calls going out (a running deploy), never one cancelled or still asked for.
  if (show === "going") return deploys.filter((d) => deployPillState(d) === "going_out");
  if (show === "live") return deploys.filter((d) => d.status === "live" && (d.live_at ?? d.created_at) > now - LOOP_DAY_MS);
  return deploys.filter((d) => d.status === "failed" && d.created_at > now - LOOP_DAY_MS);
}

export const LOOP_DAY_MS = 86_400_000;
const LIVE = new Set(["pending", "running", "paused"]);

/** A check every change passes (a library segment that judges the change), and who answers it. */
export type LoopCheck = { slug: string; label: string; person: boolean; at: number; waiting: number };

export type FlowLoop = {
  rules: {
    sources: { feeds: number; silent: number; unfiled: number };
    owners: { roles: number; projects: number };
    skills: { prompts: number };
    gates: { checks: number; people: number };
    autonomy: { merging: number; roles: number };
  };
  signals: { today: number; top: Array<{ key: string; label: string; today: number; state: string }> };
  problems: { open: number; queued: number };
  /** A person's session shipping its change through a flow: runs going now, and those waiting on a person. */
  person: { running: number; waiting: number };
  /** The line taking problems from signals: runs working, waiting on a person, stalled. */
  line: { running: number; waiting: number; stalled: number };
  checks: LoopCheck[];
  ship: { landing: number; going: number; liveToday: number; failedToday: number; watching: number };
  back: { regressed: number; reopened: number };
  /** Blocking decisions on the team's runs: the viewer's, and everyone else's. */
  decisions: { you: number; team: number };
};

/** Segments that judge a change: checks a command or agent runs, and the gates where a person decides. */
const CHECK_SEGMENTS = ["check", "review", "eval", "decide"];
/** Segments that take a change out rather than judge it. */
const SHIPPING = /^(ship|land|deploy)/;
/** Stations where a change waits to go in: landing and merging. */
const LANDING = /^(ship|land|merge|push|ready_to_land|rebase)$/;

/** The checks: the segments the Change flow runs before it lands (a new judge joins on its own), else the usual four. */
function checkSlugs(library: ReadonlyArray<AppFlow>): string[] {
  // By the names the runs' stations have: a repository's own flow and the stock one beside it are one name there.
  const uses = library.filter((f) => flowRunSlug(f) === "change").flatMap((f) => (f.uses ?? []).map((u) => runNameOf(library, u))).filter((u) => !SHIPPING.test(u));
  return (uses.length ? [...new Set(uses)] : CHECK_SEGMENTS).filter((slug) => segmentNamed(library, slug));
}
const runNameOf = (library: ReadonlyArray<AppFlow>, slug: string) => { const f = library.find((x) => x.slug === slug); return f ? flowRunSlug(f) : slug; };
const segmentNamed = (library: ReadonlyArray<AppFlow>, name: string) => library.find((f) => f.slug === name) ?? library.find((f) => flowRunSlug(f) === name);

/** The live runs standing where a change waits to go in: what the Loop's Land counts and its run list (`land`) lists. */
export function runsLanding<R extends Run>(runs: ReadonlyArray<R>): R[] {
  return runs.filter((r) => LIVE.has(r.status) && LANDING.test(segmentTopOf(r.current_node_id ?? "")));
}

/** The live runs standing at one of the checks: what the Loop's Checks count counts and its run list lists. */
export function runsAtChecks<R extends Run>(runs: ReadonlyArray<R>, library: ReadonlyArray<AppFlow>): R[] {
  const slugs = new Set(checkSlugs(library));
  return runs.filter((r) => LIVE.has(r.status) && slugs.has(segmentTopOf(r.current_node_id ?? "")));
}

/** The live runs of a person's session shipping through a flow (one that takes a branch, outside the line's lanes): what
 *  the Loop's "A person's session" counts and its run list (lane `people`) lists. */
export function runsOfPeople<R extends Run>(runs: ReadonlyArray<R>, library: ReadonlyArray<AppFlow>, map: FlowMap | null): R[] {
  const lineSlugs = new Set((map?.lanes ?? []).map((l) => l.key));
  return runs.filter((r) => LIVE.has(r.status) && !!r.workflow_slug && !lineSlugs.has(r.workflow_slug) && !!(flowOfRun(library, r) ?? flowOfRun(library, { ...r, repository: null }))?.takes.includes("branch"));
}

/** Every run of a flow's name, for a lane, which holds the runs of that name in every repository: a repository's own copy,
 *  the one beside it and one the library does not list are `<name>@…` (useFlowLibrary runsOf). */
export function runsNamed<R>(byFlow: ReadonlyMap<string, R[]>, name: string): R[] {
  return [...byFlow].flatMap(([key, runs]) => (key === name || key.startsWith(`${name}@`) ? runs : []));
}

/** The run list's runs narrowed to the flow the address names (`lane`): one flow's own, the live family's for "live" or
 *  none named, every other library flow's for "off". The people and checks lanes pool their own, so they get the family. */
export function runsOfLane<R extends { _id: string }>(lane: string | null, family: R[], byFlow: ReadonlyMap<string, R[]>, all: R[]): R[] {
  if (!lane || lane === "live" || lane === "people" || lane === "checks") return family;
  if (lane !== "off") return runsNamed(byFlow, lane);
  const inFamily = new Set(family.map((r) => r._id));
  return all.filter((r) => !inFamily.has(r._id));
}

export function flowLoop(o: {
  map: FlowMap | null;
  runs: ReadonlyArray<Run>;
  library: ReadonlyArray<AppFlow>;
  owned: ReadonlyArray<OwnedFlow>;
  deploys: ReadonlyArray<Deploy>;
  /** The live flow's queue, as its head counts it: problems waiting for the line to take them. */
  queued: number;
  now: number;
}): FlowLoop {
  const { map, now } = o;
  const bySlug = new Map(o.library.map((f) => [f.slug, f]));
  const live = o.runs.filter((r) => LIVE.has(r.status));
  // A person's change rides a flow that takes a branch or a session's edits; the line's runs ride its lanes.
  const mine = runsOfPeople(o.runs, o.library, map);
  const stationOf = (r: Run) => segmentTopOf(r.current_node_id ?? "");

  const checks: LoopCheck[] = checkSlugs(o.library).flatMap((slug) => {
    const seg = segmentNamed(o.library, slug)!;
    const person = seg.stations.some((s) => s.kind === "person");
    const here = live.filter((r) => stationOf(r) === slug);
    return [{ slug, label: seg.label, person, at: here.length, waiting: here.filter((r) => r.status === "paused").length }];
  });

  const lanes = map?.lanes ?? [];
  const laneSum = (k: "running" | "waiting" | "stalled") => lanes.reduce((n, l) => n + l.steps.reduce((m, s) => m + s[k], 0), 0);
  const sources = map?.sources ?? [];
  const owned = o.owned;
  const liveFlows = lanes.map((l) => o.library.find((f) => f.workflowId && flowRunSlug(f) === l.key) ?? bySlug.get(l.key)).filter((f): f is AppFlow => !!f);
  const shipped = map?.shipped ?? [];

  return {
    rules: {
      sources: (({ total, silent, unfiled }) => ({ feeds: total, silent, unfiled }))(signalCounts(sources)),
      owners: { roles: owned.length, projects: owned.reduce((n, f) => n + f.projects.length, 0) },
      skills: { prompts: liveFlows.reduce((n, f) => n + f.stations.filter((s) => s.kind === "agent").length, 0) },
      gates: { checks: checks.filter((c) => !c.person).length, people: checks.filter((c) => c.person).length },
      autonomy: { merging: owned.filter((f) => f.merge).length, roles: owned.length },
    },
    signals: {
      today: sources.reduce((n, s) => n + s.today, 0),
      top: [...sources].sort((a, b) => b.today - a.today).slice(0, 6).map((s) => ({ key: s.key, label: s.label, today: s.today, state: s.state })),
    },
    problems: { open: map?.header.problemsOpen ?? 0, queued: o.queued },
    person: { running: mine.filter((r) => r.status !== "paused").length, waiting: mine.filter((r) => r.status === "paused").length },
    line: { running: laneSum("running"), waiting: laneSum("waiting"), stalled: laneSum("stalled") },
    checks,
    ship: {
      landing: runsLanding(o.runs).length,
      going: deploysIn(o.deploys, "going", now).length,
      liveToday: deploysIn(o.deploys, "live", now).length,
      failedToday: deploysIn(o.deploys, "failed", now).length,
      watching: map?.header.watching ?? 0,
    },
    back: { regressed: map?.header.regressed ?? 0, reopened: shipped.filter((s) => !!s.reopenedBy).length },
    decisions: { you: map?.header.decisionsForYou ?? 0, team: map?.header.decisionsForTeam ?? 0 },
  };
}
