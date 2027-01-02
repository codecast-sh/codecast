// Deploy backfill (docs/architecture/deploys.md DP6): the run.sh tools that
// record deploy markers already in external_events as deploys, and recompute
// the carries of deploys recorded from markers.

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./functions";
import { normalizeRepository } from "./lib/gitRefs";
import { normalizeDeployTarget } from "@codecast/shared/contracts/deploys";
import { recordDeployMarker } from "./deploys";
import type { DeployMarker } from "./lib/deployMarker";
import { closeSuperseded, supersededNote, urlFields } from "./lib/deployRows";
import { holdsCarried } from "./lib/carriedWork";
import { carriesForMarker, lineDeployTargets, sameSha, workspaceMergeWindow } from "./deployCarries";
import { fillDeployRange } from "./deployTargets";
import { awaitsPlace, commitTeamsOf, liveDeploysSince, mainAtOf } from "./deployTargetsState";

/**
 * Record every deploy marker already in external_events as a deploy object,
 * oldest first so each one's carries read the deploys before it. Idempotent:
 * a marker whose meta.deploy is set is skipped. One source or repository per
 * call; `dry` counts without writing.
 */
export const backfill = internalMutation({
  args: {
    source_id: v.optional(v.id("event_sources")),
    repository: v.optional(v.string()),
    // Resume after this created_at (the last call's `next`).
    since: v.optional(v.number()),
    dry: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const PAGE = 3000;
    const since = args.since ?? 0;
    let events: any[] = [];
    if (args.source_id) {
      events = await ctx.db.query("external_events").withIndex("by_source_created", (q: any) => q.eq("source_id", args.source_id).gt("created_at", since)).order("asc").take(PAGE);
    } else if (args.repository) {
      events = await ctx.db.query("external_events").withIndex("by_repository_created", (q: any) => q.eq("repository", normalizeRepository(args.repository!)).gt("created_at", since)).order("asc").take(PAGE);
    } else throw new Error("pass source_id or repository");
    let next: number | null = events.length === PAGE ? events[events.length - 1].created_at : null;
    const markers = events.filter((e) => e.kind === "deploy");
    // Each recorded marker reads the workspace's merges and deploys: a few per call keeps a call well under its read limit.
    const PER_CALL = 10;
    let recorded = 0, skipped = 0, notLive = 0;
    for (const e of markers) {
      if (e.meta?.deploy) { skipped++; continue; }
      if (recorded >= PER_CALL) { next = e.created_at - 1; break; }
      const marker = await markerOfEvent(ctx, e);
      if (!marker) { notLive++; continue; }
      if (args.dry) { recorded++; continue; }
      const id = await recordDeployMarker(ctx, marker);
      if (id) recorded++; else notLive++;
    }
    return { markers: markers.length, recorded, skipped, not_live: notLive, dry: !!args.dry, next };
  },
});

/** The marker a stored deploy event describes, in the shape recordDeployMarker takes. */
export async function markerOfEvent(ctx: any, e: any): Promise<DeployMarker | null> {
  const target = normalizeDeployTarget(e.meta?.surface ?? e.data?.environment ?? null) ?? "deploy";
  let workspace: string | null = e.workspace ?? null;
  if (e.source_id) {
    const source = await ctx.db.get(e.source_id);
    workspace = workspace ?? source?.workspace ?? null;
  }
  if (!workspace && e.team_id) workspace = `team:${e.team_id}`;
  if (!workspace) return null;
  const actor = e.actor_user_id ? await ctx.db.get(e.actor_user_id) : null;
  return {
    workspace,
    ...(e.team_id ? { team_id: e.team_id } : {}),
    target,
    ...(e.sha ? { sha: e.sha } : {}),
    ...(e.meta?.version ?? e.data?.release ? { version: e.meta?.version ?? e.data?.release } : {}),
    ...(e.repository ? { repository: e.repository } : {}),
    source: e.data?.source_name ?? (e.source === "codecast" ? "cast ship mark" : e.source),
    ...(e.source_id ? { source_id: e.source_id } : {}),
    event_id: e._id,
    ...(actor ? { started_by: { kind: "person" as const, name: actor.name ?? actor.github_username ?? "someone", user_id: actor._id } } : e.source_id ? { started_by: { kind: "source" as const, name: e.data?.source_name ?? "source" } } : {}),
    at: e.created_at,
  };
}

/** The sources and repositories the backfill walks (deploys.md DP6): run.sh deploysBackfill:backfillTargets. */
export const backfillTargets = internalQuery({
  args: {},
  handler: async (ctx) => {
    const sources = await ctx.db.query("event_sources").take(500);
    const repos = new Set<string>();
    for (const r of await ctx.db.query("repo_sources").take(2000)) repos.add(normalizeRepository(r.repository));
    return { sources: sources.map((s: any) => ({ _id: String(s._id), name: s.name })), repositories: [...repos].sort() };
  },
});

/**
 * Recompute the carries of deploys recorded from markers (trigger outside),
 * oldest first, after the merges the rule reads changed (landed fixes joined
 * them, cut_at came to hold merges against main's order). Each deploy's
 * cut_at is stamped first. A deploy the line sent keeps what it sent. A deploy
 * older than the merges the rule reads are complete from is left alone, since
 * its merges are not all read. Ten per call; pass the returned `next` as
 * `since` until it is null. `dry` reports what would change and writes nothing; `show` lists the carries computed for
 * the deploys it names (dp-N).
 */
export const recarry = internalMutation({
  args: { workspace: v.string(), since: v.optional(v.number()), dry: v.optional(v.boolean()), show: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => {
    const PER_CALL = 10;
    const rows = await ctx.db
      .query("deploys")
      .withIndex("by_workspace_created", (q: any) => q.eq("workspace", args.workspace).gt("created_at", args.since ?? 0))
      .order("asc")
      .take(PER_CALL);
    const now = Date.now();
    const window = await workspaceMergeWindow(ctx, args.workspace, now);
    const read = { merges: window.merges, targets: await lineDeployTargets(ctx, args.workspace) };
    // A dry run writes no cut_at, so every live deploy's place on main is read here instead.
    const cuts = new Map<string, number>();
    if (args.dry) {
      const live = await ctx.db.query("deploys").withIndex("by_workspace_created", (q: any) => q.eq("workspace", args.workspace)).order("desc").take(300);
      for (const d of live) {
        if (d.status !== "live" || !d.sha || d.cut_at != null) continue;
        const cut = await mainAtOf(ctx, d.workspace, d.repository, d.sha);
        if (cut != null) cuts.set(String(d._id), cut);
      }
    }
    const namedOf = async (c: Doc<"deploys">["carries"][number]): Promise<string> => {
      const id = c.task_id ?? c.change_id;
      return id ? ((await ctx.db.get(id)) as { short_id?: string } | null)?.short_id ?? String(id) : "-";
    };
    let changed = 0, skipped = 0;
    const deploys = [];
    const shown: Array<{ deploy: string; carries: string[] }> = [];
    for (const row of rows) {
      if (row.trigger !== "outside" || row.status !== "live") continue;
      if ((row.live_at ?? row.created_at) < window.from || row.carries.some((c) => (c.merged_at ?? now) < window.from)) { skipped++; continue; }
      // Its sha's place on main first (cut_at), which the rule holds merges against; oldest first, so every earlier
      // deploy is already placed when this one's carries are read.
      if (row.cut_at == null && !args.dry) await fillDeployRange(ctx, row._id);
      const d = (await ctx.db.get(row._id))!;
      // A marker's deploy names no project (it ships the code); one recorded before that rule lets go of its project.
      const wide = d.project_id ? { ...d, project_id: undefined } : d;
      const carries = await carriesForMarker(ctx, wide, now, cuts, read);
      if (args.show?.includes(d.short_id)) shown.push({ deploy: d.short_id, carries: await Promise.all(carries.map(async (c) => `${await namedOf(c)} ${c.merge_sha?.slice(0, 10) ?? "-"}`)) });
      // Stored objects come back with their keys in another order, so compare what each carry says, not its JSON.
      const said = (cs: Doc<"deploys">["carries"]) => cs.map((c) => [c.change_id, c.task_id, c.run_id, c.decision_id, c.merge_sha, c.merged_at, c.pr_url, c.how].join("|")).sort().join("\n");
      if (!d.project_id && said(carries) === said(d.carries)) continue;
      changed++;
      const dropped = await Promise.all(d.carries.filter((c) => !holdsCarried(carries, c)).map(namedOf));
      const added = await Promise.all(carries.filter((c) => !holdsCarried(d.carries, c)).map(namedOf));
      if (dropped.length || added.length) deploys.push({ deploy: d.short_id, sha: d.sha ?? null, target: d.target, dropped, added });
      if (!args.dry) await ctx.db.patch(d._id, { carries, project_id: undefined, updated_at: now });
    }
    return { dry: !!args.dry, read: rows.length, changed, skipped, merges_from: window.from, deploys, ...(args.show ? { shown } : {}), next: rows.length === PER_CALL ? rows[rows.length - 1].created_at : null };
  },
});

/**
 * Commits heard after a deploy that is live may have taken them out (deployTargetsCi.stampMainOrder): it wrote what it
 * carried when it went live, without them. A deploy made at one of them gets its place on main first, and one made
 * after it, whose range began at a commit not yet placed, its range. Then, on each target, the first live deploy at or
 * past a commit gets it in its commits and carries, completes the runs that waited for it, and has its session judged,
 * as if the push had been heard in time. A rerun adds nothing.
 */
export const takeLateCommits = internalMutation({
  args: { repository: v.string(), commits: v.array(v.id("commits")) },
  handler: async (ctx, args): Promise<{ deploys: string[] }> => {
    const now = Date.now();
    const late = (await Promise.all(args.commits.map((id) => ctx.db.get(id)))).filter((c): c is Doc<"commits"> => c?.main_at != null);
    if (!late.length) return { deploys: [] };
    const from = Math.min(...late.map((c) => c.main_at!));
    // A deploy takes out only its own workspace's commits: another team's deploy of a repository by that name holds none.
    const teams = new Map<string, Set<string>>();
    const lateIn = async (workspace: string) => {
      if (!teams.has(workspace)) teams.set(workspace, await commitTeamsOf(ctx, workspace));
      return late.filter((c) => c.team_id && teams.get(workspace)!.has(String(c.team_id)));
    };
    // Each deploy with the commits it was found to hold, or "all" when it knew nothing of its range until now.
    const took = new Map<Id<"deploys">, string[] | "all">();
    for (const d of await liveDeploysSince(ctx, args.repository, from)) {
      const shas = (await lateIn(d.workspace)).map((c) => c.sha);
      const rangeUnknown = !d.commits?.length && !!d.previous_sha && shas.some((s) => sameSha(s, d.previous_sha));
      if (!awaitsPlace(d, shas) && !rangeUnknown) continue;
      await fillDeployRange(ctx, d._id);
      took.set(d._id, "all");
    }
    const live = (await liveDeploysSince(ctx, args.repository, from)).filter((d) => d.cut_at != null);
    for (const c of late) {
      const targets = new Set<string>();
      for (const d of live) {
        const target = `${d.workspace} ${d.target}`;
        if (d.cut_at! < c.main_at! || targets.has(target) || !(await lateIn(d.workspace)).includes(c)) continue;
        targets.add(target);
        const held = took.get(d._id) ?? [];
        if (held !== "all") took.set(d._id, [...held, c.sha]);
      }
    }
    for (const [id, which] of took) {
      await fillDeployRange(ctx, id, true);
      const d = (await ctx.db.get(id))!;
      // A deploy the line sent keeps what it sent, as in recarry.
      if (d.trigger === "outside") {
        const carries = (await carriesForMarker(ctx, d, now)).filter((c) => (which === "all" || (c.merge_sha && which.includes(c.merge_sha))) && !holdsCarried(d.carries, c));
        if (carries.length) await ctx.db.patch(id, { carries: [...d.carries, ...carries], updated_at: now });
      }
      await ctx.scheduler.runAfter(0, internal.deployCarries.completeRunsOnLive, { deploy: id });
      await ctx.scheduler.runAfter(0, internal.retireOnLive.retireSessionsOnLive, { deploy: id, ...(which === "all" ? {} : { shas: which }) });
    }
    return { deploys: [...took.keys()].map(String) };
  },
});

/**
 * Stamp `workflow_run` on deploys recorded before it existed, from their url, so a run's link in an old message finds
 * its deploy. A page per call, resumed from `cursor`; a rerun writes nothing.
 */
export const stampRunKeys = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("deploys").paginate({ cursor: args.cursor ?? null, numItems: 500 });
    let stamped = 0;
    for (const d of page.page) {
      if (d.workflow_run || !d.url) continue;
      const fields = urlFields(d.url);
      if (!fields.workflow_run) continue;
      stamped++;
      if (!args.dry) await ctx.db.patch(d._id, { workflow_run: fields.workflow_run });
    }
    return { stamped, next: page.isDone ? null : page.continueCursor };
  },
});

/**
 * Close every deploy left open after a newer one of its target went live (closeSuperseded), once, for deploys
 * recorded before the close ran on every live. `dry` lists them without writing. Paged by created_at.
 */
export const closeSupersededDeploys = internalMutation({
  args: { dry: v.boolean(), since: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const PAGE = 2000;
    const page: Doc<"deploys">[] = await ctx.db.query("deploys").withIndex("by_creation_time", (q: any) => q.gt("_creationTime", args.since ?? 0)).order("asc").take(PAGE);
    const lives = page.filter((d) => d.status === "live");
    const seen = new Set<string>();
    const closed: Array<{ short_id: string; workspace: string; repository: string | null; target: string; status: string; created_at: number; superseded_by: string }> = [];
    // The newest live of each target closes everything open before it, so one per target is enough.
    const newest = new Map<string, Doc<"deploys">>();
    for (const d of lives) {
      const key = `${d.workspace}|${d.target}|${d.repository ?? ""}`;
      const was = newest.get(key);
      if (!was || was.created_at < d.created_at) newest.set(key, d);
    }
    for (const live of newest.values()) {
      for (const d of await closeSuperseded(ctx, live, { dry: args.dry })) {
        if (seen.has(d.short_id)) continue;
        seen.add(d.short_id);
        // Named by the first live after it, the one that superseded it.
        const by = lives.filter((l) => l.workspace === d.workspace && l.target === d.target && l.created_at > d.created_at).sort((a, b) => a.created_at - b.created_at)[0] ?? live;
        if (!args.dry && by._id !== live._id) await ctx.db.patch(d._id, { superseded_by: by.short_id, note: [supersededNote(by.short_id), d.note].filter(Boolean).join("\n") });
        closed.push({ short_id: d.short_id, workspace: d.workspace, repository: d.repository ?? null, target: d.target, status: d.status, created_at: d.created_at, superseded_by: by.short_id });
      }
    }
    return { dry: args.dry, closed, next: page.length === PAGE ? page[page.length - 1]._creationTime : null };
  },
});
