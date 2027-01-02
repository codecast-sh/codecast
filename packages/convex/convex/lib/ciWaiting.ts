// What waits for a CI pool host on one lane, and which of it one answer shows (ciLeases.ts pending, demand). Every read
// goes by the workspace first, so rows another team left under the same repository name can hide nothing.
import type { Doc } from "../_generated/dataModel";
import { LEASE_TTL_MS, queueHeads } from "@codecast/shared/contracts/ciQueue";

type Lease = Doc<"ci_leases">;
type Line = { workspace: string; repository: string; lane: Lease["lane"] };

/** The queued rows of one kind a read takes, unless a longer list was asked for: every pool host polls, so past this a count says "at least". */
export const WAITING_READ = 500;

/** Whether a running lease's holder is gone. */
export const leaseExpired = (row: Pick<Lease, "status" | "heartbeat_at">, now: number) => row.status === "running" && (row.heartbeat_at ?? 0) < now - LEASE_TTL_MS;

/** Since when any free host may claim a waiting lease: its queueing, or when its last host died or gave it back. */
export const claimableSince = (r: Lease) => (r.status === "running" ? (r.heartbeat_at ?? r.queued_at) + LEASE_TTL_MS : r.attempts ? r.updated_at : r.queued_at);

const line = (ctx: any, o: Line, status: Lease["status"], event?: Lease["event"]) => ctx.db.query("ci_leases").withIndex("by_workspace_repository_lane_status_event", (q: any) => {
  const at = q.eq("workspace", o.workspace).eq("repository", o.repository).eq("lane", o.lane).eq("status", status);
  return event ? at.eq("event", event) : at;
});

/** The oldest queued landings, and whether there are more than were read. With `since`, only those a host could claim from then on (claimableSince), however many older ones wait. */
export async function queuedLandings(ctx: any, o: Line, most = WAITING_READ, since?: number): Promise<{ rows: Lease[]; more: boolean }> {
  const all = line(ctx, o, "queued", "pull_request");
  const rows: Lease[] = await (since === undefined ? all : all.filter((q: any) => q.or(
    q.and(q.eq(q.field("attempts"), 0), q.gte(q.field("queued_at"), since)),
    q.and(q.gt(q.field("attempts"), 0), q.gte(q.field("updated_at"), since)),
  ))).take(most + 1);
  return { rows: rows.slice(0, most), more: rows.length > most };
}

export type Waiting = {
  landings: Lease[];
  /** Main's, oldest first: the commits a host should run (queueHeads), and runs whose host died. */
  pushes: Lease[];
  live: Lease[];
  more: { landing: boolean; main: boolean };
};

/**
 * Everything waiting on the lane: queued, or running with a dead holder. Main's queue is read newest first, so its
 * newest commit is always among what was read, and so is whatever stands in for a commit that was.
 */
export async function waitingOn(ctx: any, o: Line, now: number, most = WAITING_READ): Promise<Waiting> {
  const running: Lease[] = await line(ctx, o, "running").take(200);
  const live = running.filter((r) => !leaseExpired(r, now));
  const dead = running.filter((r) => leaseExpired(r, now));
  const landings = await queuedLandings(ctx, o, most);
  const main: Lease[] = await line(ctx, o, "queued", "push").order("desc").take(most + 1);
  const heads = queueHeads(main.slice(0, most).reverse(), live);
  return {
    landings: [...landings.rows, ...dead.filter((r) => r.event === "pull_request")],
    pushes: oldest([...heads, ...dead.filter((r) => r.event === "push")]),
    live,
    more: { landing: landings.more, main: main.length > most },
  };
}

/** Sorted in place, by when each was asked for. */
export const oldest = (rows: Lease[]) => rows.sort((a, b) => a.queued_at - b.queued_at);

/**
 * The first `limit` of the lease holder's landings, then main's, then the other landings. When main's newest commit is
 * past the cut it takes the last place: main's commits that name none before them each need a run of their own, and many
 * of those would hide it. Newest is by when the pool first heard of the commit, since asking for an old one again queues
 * it anew. An answer of one keeps the first row.
 */
export function shownOf(held: Lease[], pushes: Lease[], others: Lease[], limit: number): Lease[] {
  const shown = [...held, ...pushes, ...others].slice(0, limit);
  const newest = pushes.reduce<Lease | null>((a, b) => (a && a._creationTime > b._creationTime ? a : b), null);
  if (newest && limit > 1 && !shown.includes(newest)) shown[shown.length - 1] = newest;
  return shown;
}
