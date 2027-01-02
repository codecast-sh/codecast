// Main read back from GitHub when a commit is missing from it as codecast has it. A push that was never recorded (its
// delivery lost, or given up) leaves a hole: a target whose live commit is in it has no known queue, so no automatic
// deploy went out of that repository again until someone read main back by hand (2026-12-31). The automatic check asks
// here instead (missingFromMain): the hole is read from GitHub's own list of the default branch, each commit goes
// between the ones on record around it, and the check runs again. One read of a repository every ten minutes at most,
// and none for a commit GitHub does not list, until hours later.
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { commitBySha, commitTeamsOf, targetDeploys, upsertMainCommits } from "./deployTargetsState";
import { resolveTeamForRepository } from "./lib/repoTeam";
import { getInstallationToken } from "./lib/githubAppToken";
import { filesOf, gh, gitOrder, indexOfSha, mainCommitOf, mainSliceArgs, slicesOf, type MainCommit } from "./lib/mainHistory";

/** The least time between two reads of one repository. */
export const READ_EVERY_MS = 10 * 60_000;
/** How long a read that could not find its commit stands. */
export const CANNOT_MS = 6 * 3600_000;
/** How long a push may take to be recorded before main counts as missing part of it. */
export const PUSH_GRACE_MS = 5 * 60_000;
/** How far back a deploy still has main read back for it. */
export const PAST_MS = 7 * 86_400_000;
/** Pages of 100 commits one read lists. */
const PAGES_MAX = 10;
/** Missing commits whose files are asked for, newest first: one call each. The rest count as touching every target. */
const FILES_MAX = 300;
const FILES_AT_ONCE = 8;

/**
 * Why a target's queue cannot be trusted, or null: its live commit is not on main as codecast has it, or main's newest
 * push is recorded only in part (it names a head that is not there). Asks for main to be read back when that can help.
 */
export async function missingFromMain(ctx: any, t: Pick<Doc<"deploy_targets">, "workspace" | "repository">, queue: { known: boolean; after_sha: string | null; head_sha: string | null }): Promise<string | null> {
  if (!queue.known) {
    const sha = queue.after_sha!;
    return `the live commit ${sha.slice(0, 7)} is not on main as codecast knows it: ${(await readBack(ctx, t, sha)).why}`;
  }
  const newest = queue.head_sha ? await commitBySha(ctx, t.workspace, t.repository, queue.head_sha) : null;
  if (!newest?.main_push || newest.main_push === newest.sha || (await commitBySha(ctx, t.workspace, t.repository, newest.main_push))?.main_at != null) return null;
  const what = `main's newest push, to ${newest.main_push.slice(0, 7)}, is recorded only in part`;
  if (Date.now() - newest.main_at! < PUSH_GRACE_MS) return `${what}: its commits are still coming in`;
  const read = await readBack(ctx, t, newest.main_push);
  // What is on record of main is in order, so it goes out when no more of it can be had.
  return read.cannot ? null : `${what}: ${read.why}`;
}

/**
 * Ask for main to be read back where an earlier deploy went live at a commit missing from it. The next deploy of a
 * commit on record makes the queue known again, and the hole under it would stay: its commits in no deploy, its tasks
 * never marked live. Holds nothing back, since what waits now is known.
 */
export async function fillPastHoles(ctx: any, t: Doc<"deploy_targets">): Promise<void> {
  const since = Date.now() - PAST_MS;
  for (const d of await targetDeploys(ctx, t.workspace, t.name)) {
    // A deploy that knows its commits had its place on main when it went live.
    if (d.repository !== t.repository || d.status !== "live" || !d.sha || d.commits?.length || (d.live_at ?? 0) < since) continue;
    if ((await commitBySha(ctx, t.workspace, t.repository, d.sha))?.main_at != null) continue;
    if (!(await readBack(ctx, t, d.sha)).cannot) return;
  }
}

const NOT_ITS_TEAM = "no GitHub installation of the team reads this repository";

/**
 * Ask for a missing commit to be read back, unless that was just tried or cannot help. What is read goes on the rows of
 * the team GitHub routes the repository to, so it helps no other workspace, and none may use up that team's reads.
 */
async function readBack(ctx: any, { workspace, repository }: Pick<Doc<"deploy_targets">, "workspace" | "repository">, sha: string): Promise<{ why: string; cannot?: boolean }> {
  const routed = await resolveTeamForRepository(ctx, repository);
  if (!routed || !(await commitTeamsOf(ctx, workspace)).has(String(routed))) return { why: NOT_ITS_TEAM, cannot: true };
  const now = Date.now();
  const rows: Doc<"main_readbacks">[] = await ctx.db.query("main_readbacks").withIndex("by_repository", (q: any) => q.eq("repository", repository)).collect();
  const mine = rows.find((r) => r.sha === sha);
  if (mine?.cannot && now - mine.asked_at < CANNOT_MS) return { why: mine.cannot, cannot: true };
  const why = mine?.error ? `reading main back from GitHub failed (${mine.error}), it is tried again` : "main is being read back from GitHub";
  if (rows.some((r) => now - r.asked_at < READ_EVERY_MS)) return { why };
  // A row that has had its time is used again, so a repository keeps only a few.
  const old = rows.find((r) => now - r.asked_at >= CANNOT_MS);
  if (mine) await ctx.db.patch(mine._id, { asked_at: now, cannot: undefined });
  else if (old) await ctx.db.patch(old._id, { sha, asked_at: now, cannot: undefined, error: undefined });
  else await ctx.db.insert("main_readbacks", { repository, sha, asked_at: now });
  await ctx.scheduler.runAfter(0, internal.mainReadback.read, { repository, sha });
  return { why };
}

/** Which of these commits the team has on record in main's order. A few at a time: a commit's row can hold its patches. */
export const placed = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string(), shas: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> => {
    const out: string[] = [];
    for (const sha of args.shas) if ((await commitBySha(ctx, `team:${args.team_id}`, args.repository, sha))?.main_at != null) out.push(sha);
    return out;
  },
});

export async function placedOf(ctx: { runQuery: any }, team_id: Id<"teams">, repository: string, shas: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < shas.length; i += 20) for (const sha of await ctx.runQuery(internal.mainReadback.placed, { team_id, repository, shas: shas.slice(i, i + 20) })) out.add(sha);
  return out;
}

/** The newest commit the team has on record in main's order. */
export const newestPlaced = internalQuery({
  args: { team_id: v.id("teams"), repository: v.string() },
  handler: async (ctx, args): Promise<string | null> =>
    (await ctx.db.query("commits").withIndex("by_team_repository_main", (q) => q.eq("team_id", args.team_id).eq("repository", args.repository).gt("main_at", 0)).order("desc").first())?.sha ?? null,
});

/** Write one slice of the hole, and give its commits to the deploys that went live without them. */
export const fill = internalMutation({
  args: { repository: v.string(), team_id: v.id("teams"), branch: v.string(), ...mainSliceArgs },
  handler: async (ctx, args): Promise<number> => {
    const { placed } = await upsertMainCommits(ctx, { source: "github", ...args });
    if (placed.length) await ctx.scheduler.runAfter(0, internal.deploysBackfill.takeLateCommits, { repository: args.repository, commits: placed });
    return placed.length;
  },
});

export const ended = internalMutation({
  args: { repository: v.string(), sha: v.string(), cannot: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args): Promise<null> => {
    const row = (await ctx.db.query("main_readbacks").withIndex("by_repository", (q) => q.eq("repository", args.repository)).collect()).find((r) => r.sha === args.sha);
    if (row) await ctx.db.patch(row._id, { cannot: args.cannot, error: args.error });
    return null;
  },
});

/** Read main back from its head to the newest commit on record under `sha`, fill what is missing, and run the automatic check. */
export const read = internalAction({
  args: { repository: v.string(), sha: v.string() },
  handler: async (ctx, { repository, sha }): Promise<{ filled: number; cannot?: string; error?: string }> => {
    let result: { filled: number; cannot?: string; error?: string };
    try {
      result = await fillMain(ctx, repository, sha);
    } catch (err) {
      result = { filled: 0, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
    }
    await ctx.runMutation(internal.mainReadback.ended, { repository, sha, cannot: result.cannot, error: result.error });
    await ctx.runMutation(internal.deployTargets.autoDeployTargets, { repository });
    return result;
  },
});

async function fillMain(ctx: { runQuery: any; runMutation: any; runAction: any }, repository: string, sha: string): Promise<{ filled: number; cannot?: string }> {
  const target: { team_id: Id<"teams"> } | null = await ctx.runQuery(internal.deployTargets.backfillTarget, { repository });
  const installation: Doc<"github_app_installations"> | null = target ? await ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository, team_id: target.team_id }) : null;
  if (!target || !installation?.installation_id) return { filled: 0, cannot: NOT_ITS_TEAM };
  const { token } = await getInstallationToken(ctx as any, { installation_id: installation.installation_id });
  const asked = async (path: string) => {
    const body = await gh(token, `/repos/${repository}${path}`);
    if (!body) throw new Error("GitHub did not answer");
    return body;
  };
  // Only the default branch as GitHub names it, never a guess: what is read here counts as being on main.
  const branch: string | undefined = (await asked("")).default_branch;
  if (!branch) throw new Error("GitHub named no default branch");
  const listed: any[] = [];
  const known = new Set<string>();
  // Down to the first commit on record under the missing one: every hole above it is filled too.
  const reached = () => { const at = indexOfSha(listed, sha); return at >= 0 && listed.slice(at + 1).some((c) => known.has(c.sha)); };
  let whole = false;
  for (let page = 1; page <= PAGES_MAX && !whole && !reached(); page++) {
    // Every page from one head: main can move between two of them.
    const batch: any[] = await asked(`/commits?sha=${encodeURIComponent(listed[0]?.sha ?? branch)}&per_page=100&page=${page}`);
    listed.push(...batch);
    for (const s of await placedOf(ctx, target.team_id, repository, batch.map((c) => c.sha))) known.add(s);
    whole = batch.length < 100;
  }
  if (indexOfSha(listed, sha) < 0) return { filled: 0, cannot: `GitHub does not list it among main's last ${listed.length} commits` };
  let ordered = gitOrder(listed);
  // Where the oldest listed go is known only by a commit on record before them. With none listed on record, all of them
  // are newer than what is. With some, those older than the first are left out, unless main begins there.
  const first = ordered.findIndex((c) => known.has(c.sha));
  if (first > 0 && !whole) ordered = ordered.slice(first);
  const before: string | null = first < 0 && !whole ? await ctx.runQuery(internal.mainReadback.newestPlaced, { team_id: target.team_id, repository }) : null;
  if (indexOfSha(ordered, sha) < 0) return { filled: 0, cannot: `it is older than all codecast has on record of main's last ${listed.length} commits` };
  const missing = ordered.filter((c) => !known.has(c.sha));
  const files = new Map<string, string[] | undefined>();
  const ask = missing.slice(-FILES_MAX);
  for (let i = 0; i < ask.length; i += FILES_AT_ONCE) await Promise.all(ask.slice(i, i + FILES_AT_ONCE).map(async (c) => files.set(c.sha, await filesOf(token, repository, c.sha))));
  const commits: MainCommit[] = ordered.map((c) => mainCommitOf(c, files.get(c.sha)));
  let filled = 0;
  for (const slice of slicesOf(commits, known)) {
    if (slice.commits.every((c) => known.has(c.sha))) continue;
    filled += await ctx.runMutation(internal.mainReadback.fill, { repository, team_id: target.team_id, branch, ...(before ? { prev: before } : {}), ...slice });
  }
  return { filled };
}
