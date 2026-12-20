// A priority's pushes to main and the deploys that carried them, for its page's History (web
// components/priorities/ShipLines, phone components/priorities/ShipLines). Its own query, read only by the page:
// priorities.show backs every pri-N pill and stays cheap.
//
// The sessions are the ones the priority reaches and the viewer may see: its newest SHIP_SESSIONS filed on it, and
// its linked tasks' and plans' sessions (priorityRead refReach). Their commits on main (commits.by_conversation_main)
// group by the push that landed them (main_push; a row without one, by its minute on main), one line per session and
// push. For each deploy target the push's files reach (the target's paths), the first live deploy that held it
// (contracts/deployReach deployHolds), else where it stands now (targetReach over the target's newest deploys, as
// deployReach.get reads). A push that reaches none of its repository's targets is left out; a repository with no
// target the viewer can read keeps the push, on main.

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { query } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { linkReads, readable, refReach } from "./priorityRead";
import { readerFor } from "./lib/priorityAccess";
import { workspaceGrantsAccess } from "./lib/access";
import { normalizeRepository } from "./lib/gitRefs";
import { commitBySha, targetDeploys } from "./deployTargetsState";
import { commitRowFiles, commitTouchesTarget } from "@codecast/shared/contracts/deployTargets";
import { deployHolds, targetReach, type ReachChange, type ReachDeploy } from "@codecast/shared/contracts/deployReach";
import { PRIORITY_SHIPS_MAX, type PriorityShip, type PriorityShips, type PriorityShipTarget } from "@codecast/shared/contracts/priorities";

/** The newest sessions filed on the priority whose commits are read. */
const SHIP_SESSIONS = 150;
/** A session's newest commits on main read: one that landed more has its older ones cut. */
const COMMITS_PER_SESSION = 100;
/** The most commits read in all (about 1.2 KB each): sessions past it, oldest filed last, are not read. */
const COMMITS_READ = 2_000;
/** Sessions whose commits are read at once. */
const READ_CHUNK = 20;
/** A target's newest deploys, which say where a recent push stands (deployReach REACH_DEPLOYS). */
const NEWEST_DEPLOYS = 20;
/** Deploys read from an older push's place on main to find the one that carried it, a batch at a time. */
const CARRIER_BATCH = 6;
const CARRIER_BATCHES = 3;
/** A deploy can be recorded a little before main's order stamps its own sha (deployReach EARLY_SLACK_MS). */
const EARLY_SLACK_MS = 10 * 60 * 1000;

type Landing = { key: string; session: Doc<"conversations">; repository: string; rows: Doc<"commits">[]; at: number; sha: string; files: string[] | null };

const shape = (d: Doc<"deploys">, cut: number | null = null): ReachDeploy => ({
  short_id: d.short_id,
  status: d.status,
  sha: d.sha ?? null,
  cut_at: d.cut_at ?? cut,
  created_at: d.created_at,
  live_at: d.live_at ?? null,
  finished_at: d.finished_at ?? null,
});

/** One session's commits in one push as a line: the push's head among them, its files (null when any row's are unknown). */
function landingsOf(rows: Doc<"commits">[], sessions: Map<string, Doc<"conversations">>): Landing[] {
  const by = new Map<string, Landing>();
  for (const c of rows) {
    if (!c.repository || c.main_at == null) continue;
    const session = sessions.get(String(c.conversation_id));
    if (!session) continue;
    const key = `${c.conversation_id}:${c.main_push ?? `m${Math.floor(c.main_at / 60_000)}`}`;
    const had = by.get(key);
    if (!had) {
      by.set(key, { key, session, repository: normalizeRepository(c.repository), rows: [c], at: c.main_at, sha: c.sha, files: commitRowFiles(c) });
      continue;
    }
    had.rows.push(c);
    if (c.main_at > had.at) { had.at = c.main_at; had.sha = c.sha; }
    const files = commitRowFiles(c);
    had.files = had.files && files ? [...had.files, ...files] : null;
  }
  return [...by.values()];
}

/** Each target of a repository the viewer reads, with what says where a push stands on it. */
async function targetsOf(ctx: any, viewer: any, repository: string) {
  const rows: Doc<"deploy_targets">[] = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).take(50))
    .filter((t: Doc<"deploy_targets">) => !t.retired_at);
  // A target that names no paths ships "every path" only where no target names any (deployReach reachOf).
  const someNamePaths = rows.some((t) => t.paths.length > 0);
  const out = [];
  for (const t of rows) {
    if (someNamePaths && t.paths.length === 0) continue;
    if (!(await workspaceGrantsAccess(ctx, viewer, t.workspace))) continue;
    out.push(await targetState(ctx, repository, t));
  }
  return out;
}

/** One target's reads: its newest deploys, placed on main as deployReach places them, and the batches read for older pushes. */
async function targetState(ctx: any, repository: string, t: Doc<"deploy_targets">) {
  const ours = (d: Doc<"deploys">) => !d.repository || d.repository === repository;
  const docs: Doc<"deploys">[] = (await targetDeploys(ctx, t.workspace, t.name, NEWEST_DEPLOYS)).filter(ours);
  const live = docs.find((d) => d.status === "live");
  const newest: ReachDeploy[] = [];
  for (const d of docs) {
    // An open deploy newer than the live one has no place on main stamped yet: its sha's place, so it holds what it carries.
    const unplaced = d.cut_at == null && d.sha && (!live || d.created_at >= live.created_at) && d.status !== "cancelled";
    newest.push(shape(d, unplaced ? (await commitBySha(ctx, repository, d.sha!))?.main_at ?? null : null));
  }
  const versions = new Map<string, string>();
  const note = (d: Doc<"deploys">) => d.version && versions.set(d.short_id, d.version);
  docs.forEach(note);
  const oldest = docs.length ? docs[docs.length - 1].created_at : Infinity;
  // Contiguous runs of deploys read from a push's place on main, oldest first: a nearby push finds its carrier there too.
  const batches: Array<{ from: number; docs: Doc<"deploys">[] }> = [];
  const firstHolding = (list: Doc<"deploys">[], from: number, change: ReachChange) =>
    list.find((d) => d.status === "live" && d.created_at >= from && deployHolds(shape(d), change));

  /** The first live deploy that held a push older than the newest window, reading forward from its place on main. */
  const carrierOf = async (change: ReachChange): Promise<Doc<"deploys"> | null> => {
    const from = change.main_at! - EARLY_SLACK_MS;
    for (const b of batches) {
      if (b.from > from) continue;
      const hit = firstHolding(b.docs, from, change);
      if (hit) return hit;
    }
    const batch = { from, docs: [] as Doc<"deploys">[] };
    batches.push(batch);
    let after = from;
    for (let i = 0; i < CARRIER_BATCHES; i++) {
      const read: Doc<"deploys">[] = await ctx.db
        .query("deploys")
        .withIndex("by_workspace_target_created", (q: any) => (i === 0 ? q.eq("workspace", t.workspace).eq("target", t.name).gte("created_at", after) : q.eq("workspace", t.workspace).eq("target", t.name).gt("created_at", after)))
        .take(CARRIER_BATCH);
      const mine = read.filter(ours);
      mine.forEach(note);
      batch.docs.push(...mine);
      const hit = firstHolding(mine, from, change);
      if (hit) return hit;
      if (read.length < CARRIER_BATCH) break;
      after = read[read.length - 1].created_at;
    }
    return null;
  };

  /** Where a push stands on this target. */
  const reach = async (change: ReachChange): Promise<PriorityShipTarget> => {
    const ref = (r: { short_id: string; at: number } | null) => (r ? { short_id: r.short_id, at: r.at, ...(versions.has(r.short_id) ? { version: versions.get(r.short_id)! } : {}) } : null);
    if (change.main_at! < oldest - EARLY_SLACK_MS) {
      const carrier = await carrierOf(change);
      if (carrier) return { target: t.name, state: "live", deploy: ref({ short_id: carrier.short_id, at: carrier.live_at ?? carrier.finished_at ?? carrier.created_at }) };
    }
    const r = targetReach(t.name, newest, change);
    return { target: t.name, state: r.state, deploy: ref(r.deploy) };
  };
  return { target: t, reach };
}

export async function shipsFor(ctx: any, viewer: any, shortId: string): Promise<PriorityShips | null> {
  const r = await readerFor(ctx, viewer);
  const p = await readable(ctx, r, shortId);
  if ("error" in p) return null;
  const reads = linkReads(ctx, r);
  const sessions = new Map<string, Doc<"conversations">>();
  const take = async (c: Doc<"conversations"> | null) => {
    if (c && (await reads.listed(c))) sessions.set(String(c._id), c);
  };
  await Promise.all((await r.sessionsOf(p, SHIP_SESSIONS)).map(take));
  await refReach(reads, p, await r.refsFor(p), async (id) => take(await reads.conv(id)));

  let cut = false;
  // A session read to its cap holds older commits than were read: only pushes after the newest such edge are whole.
  let edge = 0;
  const rows: Doc<"commits">[] = [];
  const list = [...sessions.values()];
  for (let i = 0; i < list.length; i += READ_CHUNK) {
    if (rows.length >= COMMITS_READ) { cut = true; break; }
    const read = await Promise.all(list.slice(i, i + READ_CHUNK).map((c) =>
      ctx.db.query("commits").withIndex("by_conversation_main", (q: any) => q.eq("conversation_id", c._id).gt("main_at", 0)).order("desc").take(COMMITS_PER_SESSION) as Promise<Doc<"commits">[]>));
    for (const mine of read) {
      rows.push(...mine);
      if (mine.length === COMMITS_PER_SESSION) { cut = true; edge = Math.max(edge, mine[mine.length - 1].main_at!); }
    }
  }
  // The push holding the edge commit may have older commits unread: it goes with the rest past the edge.
  const landings = landingsOf(rows, sessions).filter((l) => l.rows.every((c) => c.main_at! > edge)).sort((a, b) => b.at - a.at);
  if (landings.length > PRIORITY_SHIPS_MAX) cut = true;

  const targets = new Map<string, Promise<Awaited<ReturnType<typeof targetsOf>>>>();
  const ships: PriorityShip[] = [];
  for (const l of landings) {
    if (ships.length >= PRIORITY_SHIPS_MAX) break;
    if (!targets.has(l.repository)) targets.set(l.repository, targetsOf(ctx, viewer, l.repository));
    const repoTargets = await targets.get(l.repository)!;
    const touched = repoTargets.filter((t) => commitTouchesTarget(t.target, l.files));
    // A push its repository's targets do not ship (docs, tests) went nowhere a person sees.
    if (repoTargets.length && !touched.length) continue;
    const change: ReachChange = { sha: l.sha, main_at: l.at, merged_at: l.at };
    const first = [...l.rows].sort((a, b) => a.main_at! - b.main_at!)[0];
    ships.push({
      key: l.key,
      session: { id: String(l.session._id), short_id: l.session.short_id ?? String(l.session._id), title: l.session.title ?? "" },
      at: l.at,
      subject: first.message.split("\n")[0].trim(),
      commits: l.rows.length,
      repository: l.repository,
      targets: await Promise.all(touched.map((t) => t.reach(change))),
    });
  }
  return { _id: String(p._id), short_id: p.short_id, ships, cut };
}

/** A priority's pushes and where they went live, newest first: its page's History. Null when the viewer cannot read it. */
export const forPriority = query({
  args: { short_id: v.string() },
  handler: async (ctx, { short_id }): Promise<PriorityShips | null> => {
    const viewer = await getAuthUserId(ctx);
    if (!viewer) return null;
    return shipsFor(ctx, viewer, short_id);
  },
});
