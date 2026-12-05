// Who may read a priority, and what of it (priorities.ts reads through this).
//
// A priority is readable by its owner, and by a teammate holding its
// `workspace` key only while the owner lists their sessions to that team
// (lib/prioritySessionVisibility, the one predicate the pass uses too), and
// not while it needs a rewrite (prioritiesSchema needs_rewrite): its title and
// summary may tell of a session gone from the team.

import { accessStampFor, accessStampFromDoc, authorizedFor, heldKeysFor, parseWorkspaceKey } from "./accessKeys";
import { teamHasFeature, workspaceHasFeature } from "./teamFeatureGuard";
import { sessionVisibility, type SessionVisibility } from "./prioritySessionVisibility";
import { teamOwnershipJudge } from "../sessionOwners";
import type { PriorityRef, PriorityStep } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "../_generated/dataModel";
import { findConversationByAnyRefWhere } from "../conversationSessionLookup";
import { canReadCall } from "../callReads";

export const FEATURE = "priorities" as const;
/**
 * A teammate's priority: the newest sessions read to decide whether they may
 * read it (none of these listed to the team: hidden, failing closed) and the
 * ones its row counts ("4+" past that).
 */
export const TEAMMATE_SESSIONS = 4;
/** The viewer's co-owned sessions read in one go (Reader.owns); past it, one read per session judged. */
const VIEWER_OWNED_READ = 500;
/**
 * The newest sessions mapped to a priority its access reads to find the
 * owner's newest TEAMMATE_SESSIONS among them: teammates' sessions started on
 * it (lib/priorityLinks linkFromStart) never count, so this many leaves room
 * for them; past it, hidden (failing closed). The same as a list's links read
 * (priorityRead LINK_MAPPED_READ), so one scan serves both: a smaller window
 * would make the links read the same sessions again.
 */
export const ACCESS_SESSIONS_READ = 10;
/** The widest window access reads, ACCESS_SESSIONS_READ more at a time, while teammates' Starts leave fewer than TEAMMATE_SESSIONS of the owner's among the newest; past it, hidden. */
export const ACCESS_SESSIONS_WIDE = 50;
/**
 * The most sessions one call's judgments read past each priority's newest
 * ACCESS_SESSIONS_READ. Teammates' Starts stacked on every priority would otherwise make
 * each judgment page to ACCESS_SESSIONS_WIDE and take a list past Convex's
 * read cap; once it is spent, a priority that needs to look further back is
 * hidden (failing closed), and every other verdict is as without it.
 */
export const ACCESS_WIDEN_BUDGET = 800;
/**
 * The most milestone refs (sessions, tasks, pull requests) a list judges for
 * teammates' priorities (Reader.stepsFor), each costing a read or two.
 * Teammates' milestones each naming many sessions took a list past Convex's
 * read cap (19k calls on a Union-shaped list); once it is spent a ref counts
 * as not shown (failing closed), so a milestone known only from sessions is
 * hidden, and its row says so (milestones_cut). listFor judges
 * in rank order (every #1, then each #2), so the budget runs out on the
 * lowest-ranked. Only a list sets it: one priority's page, its header and a
 * Start judge every ref.
 */
export const REF_JUDGE_BUDGET = 400;
/** The windows a judgment reads in turn, `first` before them (each goes on from the last: Reader.sessionsOf). */
const accessWindows = (first: number): number[] => {
  const out = [first];
  for (let n = ACCESS_SESSIONS_READ; n <= ACCESS_SESSIONS_WIDE; n += ACCESS_SESSIONS_READ) if (n > first) out.push(n);
  return out;
};

type Ctx = { db: any };
type Priority = Doc<"priorities">;

/** Is the feature on for the workspace a key names? Unknown keys are off. Memoized per call. */
export function featureCheck(ctx: Ctx): (key: string) => Promise<boolean> {
  const seen = new Map<string, Promise<boolean>>();
  return (key) => {
    if (!seen.has(key)) {
      const ws = parseWorkspaceKey(key);
      seen.set(key, !ws ? Promise.resolve(false)
        : ws.type === "team" ? teamHasFeature(ctx, ws.teamId, FEATURE)
        : workspaceHasFeature(ctx, { user_id: ws.userId }, FEATURE));
    }
    return seen.get(key)!;
  };
}

/**
 * Everything one call decides about who sees what, read once per call. Team
 * questions all go through lib/prioritySessionVisibility (`vis`), the one
 * predicate the pass uses too.
 */
export type Reader = {
  viewer: Id<"users">;
  held: Set<string>;
  vis: SessionVisibility;
  /** The newest `n` sessions mapped to a priority (by_priority), each read once per call: a wider read goes on from the last. Anyone but its owner reads past the owner's filed from another workspace. */
  sessionsOf: (p: Priority, n: number) => Promise<Doc<"conversations">[]>;
  /**
   * Whether a session is listed to the viewer (its title, its chip, a count):
   * their own, one they co-own, or one listed to a team of theirs. Nothing
   * here opens a transcript, so nothing needs the content level.
   */
  listed: (c: Doc<"conversations">) => Promise<boolean>;
  /** The viewer's own session: theirs, one they co-own, or one a team of theirs owns. Once a call per session. */
  owns: (c: Doc<"conversations">) => Promise<boolean>;
  /**
   * Who may read a priority (the feature check is the caller's): its owner;
   * else someone holding its workspace key, while it needs no rewrite, who
   * can read the call it was pulled from (`from_call`: the people in the
   * meeting saw it made) while it is still as created there (`pass_at` 0: no
   * pass has written it, so its title, summary and milestones hold nothing
   * from the owner's sessions), or, in a team, sees at least one of the
   * owner's own newest TEAMMATE_SESSIONS sessions on it listed to that team
   * (a teammate's session on it never counts). Judged once a call per priority, looking further back within the call's ACCESS_WIDEN_BUDGET.
   * `narrow` reads TEAMMATE_SESSIONS + 1 sessions first instead of
   * ACCESS_SESSIONS_READ, for a rank judging a whole group (lib/priorityGroup
   * positionOf) whose sessions nothing else reads; the verdict is the same.
   */
  canRead: (p: Priority, narrow?: boolean) => Promise<boolean>;
  /** The priority's steps as the viewer may see them (stepsFor). */
  stepsFor: (p: Priority) => Promise<PriorityStep[]>;
  /** A step's session ref as the priority owner's own conversation, resolved once a call for stepsFor and links alike. */
  ownedConv: (ref: string, owner: string) => Promise<Doc<"conversations"> | null>;
  /** A ref budget (readerFor `refBudget`) ran out on this priority's steps, so some of its milestones went unjudged. */
  stepsCut: (p: Priority) => boolean;
};

export async function readerFor(ctx: Ctx, viewer: Id<"users">, opts: { refBudget?: number } = {}): Promise<Reader> {
  const held = await heldKeysFor(ctx, viewer);
  const vis = sessionVisibility(ctx);
  const reads = new Map<string, { n: number; rows: Promise<Doc<"conversations">[]> }>();
  const sessionsOf = async (p: Priority, n: number) => {
    const key = String(p._id);
    const had = reads.get(key);
    if (had && had.n >= n) return (await had.rows).slice(0, n);
    // A wider read of a priority already read goes on from the oldest it holds, rather than reading those again.
    const rows: Promise<Doc<"conversations">[]> = (async () => {
      const before = had ? await had.rows : [];
      if (had && before.length < had.n) return before;
      const last = before.at(-1);
      const query = ctx.db.query("conversations")
        .withIndex("by_priority", (q: any) => (last ? q.eq("priority_id", p._id).lt("_creationTime", last._creationTime) : q.eq("priority_id", p._id)))
        .order("desc");
      // Anyone but the owner reads past the owner's sessions filed here from another workspace (placedAcrossWorkspaces):
      // never listed to the priority's team, they would crowd the newest out of its access and count, and no pass lets
      // them go. Filtered in the scan, so `take` still returns as many as it is asked for.
      const more: Doc<"conversations">[] = await (String(p.user_id) === String(viewer) ? query : query.filter((q: any) => q.neq(q.field("priority_across"), true)))
        .take(n - before.length);
      return [...before, ...more];
    })();
    reads.set(key, { n, rows });
    return rows;
  };
  // The sessions the viewer co-owns as a person, in one read when they are few, so a teammate's session costs no
  // person-row read; past VIEWER_OWNED_READ, one read per session. Team ownership comes from `held` (teamOwnershipJudge).
  let ownedRows: Promise<Set<string> | null> | undefined;
  const ownedIds = () => (ownedRows ??= ctx.db.query("session_owners").withIndex("by_user", (q: any) => q.eq("user_id", viewer)).take(VIEWER_OWNED_READ + 1)
    .then((rows: Doc<"session_owners">[]) => (rows.length > VIEWER_OWNED_READ ? null : new Set(rows.map((o) => String(o.conversation_id))))));
  const teamOwns = teamOwnershipJudge(ctx, viewer, held);
  const ownsJudged = new Map<string, Promise<boolean>>();
  const owns = (c: Doc<"conversations">) => {
    const key = String(c._id);
    if (!ownsJudged.has(key)) ownsJudged.set(key, (async () => {
      if (String(c.user_id) === String(viewer) || String(c.owner_user_id ?? "") === String(viewer)) return true;
      const ids = await ownedIds();
      const person = ids ? ids.has(key)
        : !!(await ctx.db.query("session_owners").withIndex("by_conversation_user", (q: any) => q.eq("conversation_id", c._id).eq("user_id", viewer)).first());
      if (person) return true;
      return teamOwns(c);
    })());
    return ownsJudged.get(key)!;
  };
  const listed = async (c: Doc<"conversations">) => {
    if (String(c.user_id) === String(viewer) || String(c.owner_user_id ?? "") === String(viewer)) return true;
    if (c.team_id && held.has(`team:${c.team_id}`) && (await vis.listedTo(c, c.team_id))) return true;
    return owns(c);
  };
  const judged = new Map<string, Promise<boolean>>();
  let widenLeft = ACCESS_WIDEN_BUDGET;
  const judge = async (p: Priority, first: number) => {
    if (String(p.user_id) === String(viewer)) return true;
    if (p.needs_rewrite || !authorizedFor(accessStampFromDoc("priorities", p), String(viewer), held)) return false;
    if (p.from_call && p.pass_at === 0) {
      const call: Doc<"transcripts"> | null = await ctx.db.get(p.from_call);
      if (call && (await canReadCall(ctx, viewer, call))) return true;
    }
    const ws = parseWorkspaceKey(p.workspace);
    if (ws?.type !== "team") return false;
    // Teammates' Starts crowd the newest: while they leave fewer than TEAMMATE_SESSIONS of the owner's in a full window, look ten further back.
    let owners: Doc<"conversations">[] = [];
    let wide = ACCESS_SESSIONS_READ;
    for (const n of accessWindows(first)) {
      // Past the first ACCESS_SESSIONS_READ each step spends the call's widening budget; with too little left, hidden.
      if (n > wide) {
        if (widenLeft < n - wide) return false;
        widenLeft -= n - wide;
        wide = n;
      }
      const window = await sessionsOf(p, n);
      owners = window.filter((c) => String(c.user_id) === String(p.user_id));
      if (owners.length >= TEAMMATE_SESSIONS || window.length < n) break;
    }
    for (const c of owners.slice(0, TEAMMATE_SESSIONS)) if (await vis.listedTo(c, ws.teamId)) return true;
    return false;
  };
  const canRead = (p: Priority, narrow = false) => {
    const key = String(p._id);
    if (!judged.has(key)) judged.set(key, judge(p, narrow ? TEAMMATE_SESSIONS + 1 : ACCESS_SESSIONS_READ));
    return judged.get(key)!;
  };

  // A step ref shown to a teammate: a session listed to them, a task they can read, a pull request or commit in a repository of the team's.
  // The ref was stored unshared then (storedSessionId), so oldest first.
  const ownedConvs = new Map<string, Promise<Doc<"conversations"> | null>>();
  const ownedConv = (ref: string, owner: string) => {
    const key = `${owner} ${ref}`;
    if (!ownedConvs.has(key)) ownedConvs.set(key, findConversationByAnyRefWhere(ctx, ref, (c) => String(c.user_id) === owner, (c) => c._creationTime));
    return ownedConvs.get(key)!;
  };
  const shown = new Map<string, Promise<boolean>>();
  const repositories = new Map<string, Promise<boolean>>();
  let refsLeft = opts.refBudget ?? Infinity;
  let refused = 0;
  const cutIds = new Set<string>();
  const repoOf = (ref: PriorityRef) => ref.id.split(ref.kind === "pr" ? "#" : "@")[0];
  const refShown = (ref: PriorityRef, teamId: string | null, owner: string) => {
    const key = `${ref.kind}:${ref.id}:${owner}`;
    if (!shown.has(key)) {
      // A pull request or commit in a repository already answered reads nothing, so it spends nothing.
      const free = (ref.kind === "pr" || ref.kind === "commit") && repositories.has(`${teamId}|${repoOf(ref)}`);
      if (!free) {
        if (refsLeft <= 0) {
          refused++;
          return Promise.resolve(false);
        }
        refsLeft--;
      }
      shown.set(key, (async () => {
        if (ref.kind === "session") {
          const conv = await ownedConv(ref.id, owner);
          return !!conv && (await listed(conv));
        }
        if (ref.kind === "task") {
          const task = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref.id)).first();
          return !!task && authorizedFor(await accessStampFor(ctx, "tasks", task), String(viewer), held);
        }
        const repository = repoOf(ref);
        if (!teamId || !repository) return false;
        // One answer per repository: a milestone's pull requests and commits mostly share one.
        const repoKey = `${teamId}|${repository}`;
        if (!repositories.has(repoKey)) {
          repositories.set(repoKey, (async () => {
            for (const table of ["pull_requests", "commits"]) {
              if (await ctx.db.query(table).withIndex("by_team_repository", (q: any) => q.eq("team_id", teamId).eq("repository", repository)).first()) return true;
            }
            return false;
          })());
        }
        return await repositories.get(repoKey)!;
      })());
    }
    return shown.get(key)!;
  };
  /**
   * No one sees a step the person dropped (a tombstone only the pass reads).
   * The owner sees every other step whole. A teammate sees each step's refs
   * they may read, and not at all a step whose refs were all sessions none of
   * which is listed to them (its title came from work they cannot see).
   */
  const stepsFor = async (p: Priority): Promise<PriorityStep[]> => {
    if (String(p.user_id) === String(viewer)) return p.steps.filter((s) => !s.dropped);
    const ws = parseWorkspaceKey(p.workspace);
    const teamId = ws?.type === "team" ? String(ws.teamId) : null;
    const out: PriorityStep[] = [];
    const refusedBefore = refused;
    for (const step of p.steps) {
      if (step.dropped) continue;
      const refs: PriorityRef[] = [];
      for (const ref of step.refs) if (await refShown(ref, teamId, String(p.user_id))) refs.push(ref);
      if (!refs.length && step.refs.length && step.refs.every((ref) => ref.kind === "session")) continue;
      out.push({ ...step, refs });
    }
    if (refused > refusedBefore) cutIds.add(String(p._id));
    return out;
  };
  return { viewer, held, vis, sessionsOf, listed, owns, canRead, stepsFor, ownedConv, stepsCut: (p) => cutIds.has(String(p._id)) };
}
