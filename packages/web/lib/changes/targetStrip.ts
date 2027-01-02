// Where the workspace's code runs, as the changes page says it (docs/architecture/changes.md CH13): one tile for each
// deploy target, or for each project in a personal workspace, saying how old what runs there is, what is going out, what
// waits and what holds it. Read from the same rows its own page reads (lib/deploys/targets), so the two agree. Pure.
import { splitQueue } from "@codecast/shared/contracts/deployTargets";
import { queueCommits } from "../deploys/board";
import { deployTimes, left, type Span } from "../deploys/forecast";
import type { Project } from "../deploys/projects";
import { foldLead, isGoing, productionOf, splitInternal, targetName, targetNow, type DeployProductionRow, type DeployTargetRow, type TeamDeployRow } from "../deploys/targets";
import { targetsOf } from "./stand";
import type { RepoChange } from "../../hooks/useChangesOf";

export type TargetTile = {
  /** How the address names it (`target=`). */
  key: string;
  name: string;
  /** What goes live there, in one short line. */
  about?: string;
  /** The team's own plumbing as one tile, `name` being the one of it that speaks for the rest. */
  internal?: true;
  /** Said beside the name, where tiles are of more than one repository. */
  repository: string | null;
  tone: "going" | "asked" | "failed" | "paused" | "waiting" | "live" | "unknown";
  /** When what runs there went live. */
  live_at: number | null;
  /** Commits in the deploy going out; null when one goes out that names none. Absent when none goes out. */
  going?: number | null;
  /** Commits on main it does not run yet, past those going out. Null where nothing keeps count of them, or the count is not read. */
  waiting: number | null;
  /** Why `waiting` is null where something does keep count: its answer is on its way, or it cannot be read. */
  unread?: "reading" | "failed";
  /** How long until the one going out is live. */
  eta: Span | null;
  paused_by: string | null;
  /** Its own page, where it is rolled back, paused and sent. */
  href: string;
  covers: (c: RepoChange) => boolean;
};

/** How the address names the tile of the internal targets. */
export const INTERNAL = "internal";

const short = (repository: string) => repository.split("/").pop() || repository;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** One tile per target, by repository then name, and the internal ones as one at the end: a tile keeps its place whatever
 *  its target does. */
export function targetTiles(o: { targets: ReadonlyArray<DeployTargetRow>; deploys: ReadonlyArray<TeamDeployRow>; productions: ReadonlyArray<DeployProductionRow>; now: number }): TargetTile[] {
  const several = new Set(o.targets.map((t) => t.repository.toLowerCase())).size > 1;
  const { main, internal } = splitInternal([...o.targets].sort((a, b) => a.repository.localeCompare(b.repository) || targetName(a).localeCompare(targetName(b))));
  const tileOf = (t: DeployTargetRow): TargetTile => {
    const n = targetNow(t, o.deploys);
    const known = !t.record_only && t.queue.known && !t.queue.reading;
    const { sending, next } = known ? splitQueue(queueCommits(t.queue.groups), n.history, t.queue.head_sha) : { sending: [], next: [] };
    const out = n.open && isGoing(n.open) ? n.open : null;
    const pause = productionOf(o.productions, t)?.pause ?? null;
    const waiting = known ? next.length + Math.max(0, t.queue.commits - t.queue.shown) : null;
    return {
      key: several ? `${t.repository}#${t.name}` : t.name,
      name: targetName(t),
      ...(t.about ? { about: t.about } : {}),
      repository: several ? short(t.repository) : null,
      tone: pause ? "paused" : out ? "going" : n.open ? "asked" : n.failed ? "failed" : waiting ? "waiting" : n.live ? "live" : "unknown",
      live_at: n.live ? n.live.live_at ?? n.live.created_at : null,
      ...(out ? { going: sending.length || out.commits || null } : {}),
      waiting,
      ...(!known && !t.record_only && n.live ? { unread: t.queue.reading ? "reading" : "failed" } as const : {}),
      eta: out ? left(deployTimes(n.history), o.now - out.created_at) : null,
      paused_by: pause?.by ?? null,
      href: `/deploys?${new URLSearchParams({ target: t.name, ...(several ? { repo: t.repository } : {}) })}`,
      covers: (c) => {
        if (!same(c.repository, t.repository)) return false;
        const to = targetsOf(c);
        return !!to && (to.owed.includes(t.name) || to.live.includes(t.name));
      },
    };
  };
  const tiles = main.map(tileOf);
  const lead = foldLead(internal, o.deploys);
  if (!lead) return tiles;
  const inside = internal.map(tileOf);
  return [...tiles, { ...tileOf(lead), key: INTERNAL, internal: true, about: internal.map(targetName).join(", "), repository: null, covers: (c) => inside.some((x) => x.covers(c)) }];
}

/** A personal workspace's tiles: one per project, whose deploys name no queue. */
export function projectTiles(projects: ReadonlyArray<Project>, deploys: ReadonlyArray<TeamDeployRow>, now: number): TargetTile[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name)).map((p) => {
    const nows = p.targets.map((t) => targetNow(t, deploys));
    const out = nows.find((n) => n.open && isGoing(n.open));
    const lives = nows.flatMap((n) => (n.live ? [n.live.live_at ?? n.live.created_at] : []));
    return {
      key: p.key, name: p.name, repository: null,
      tone: out ? "going" : nows.some((n) => n.open) ? "asked" : p.tone === "failed" ? "failed" : lives.length ? "live" : "unknown",
      live_at: lives.length ? Math.max(...lives) : null,
      ...(out ? { going: out.open!.commits || null } : {}),
      waiting: null,
      eta: out ? left(deployTimes(out.history), now - out.open!.created_at) : null,
      paused_by: null,
      href: `/deploys?${new URLSearchParams({ projects: p.key })}`,
      covers: (c) => same(c.repository, p.repository),
    };
  });
}

/** Whether a change goes to the picked target, or runs there. With none picked, every change does. */
export const inTarget = (c: RepoChange, tile: TargetTile | null): boolean => !tile || tile.covers(c);

