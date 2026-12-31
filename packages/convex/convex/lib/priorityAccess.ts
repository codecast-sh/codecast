// Who may read a priority, and what of it (priorities.ts reads through this).
//
// A priority is readable by its owner, and by a teammate holding its
// `workspace` key only while the owner lists their sessions to that team
// (lib/prioritySessionVisibility, the one predicate the pass uses too), or,
// for one its priority session runs, while it links team work they may read, and
// not while it needs a rewrite (prioritiesSchema needs_rewrite): its title and
// summary may tell of a session gone from the team.

import { accessStampFor, accessStampFromDoc, authorizedFor, heldKeysFor, parseWorkspaceKey } from "./accessKeys";
import { teamHasFeature, workspaceHasFeature } from "./teamFeatureGuard";
import { sessionVisibility, type SessionVisibility } from "./prioritySessionVisibility";
import { teamOwnershipJudge } from "../sessionOwners";
import type { PriorityLinkRef } from "@codecast/shared/contracts/priorities";
import { refsOf } from "./priorityRefs";
import { orchestratorLeftAsleep } from "./prioritySessionGate";
import type { Doc, Id } from "../_generated/dataModel";
import { canReadCall } from "./callReadAccess";

export const FEATURE = "priorities" as const;

/** When the pass or its priority session last wrote its words (`written_at`, on older rows `pass_at`); 0 while neither has, undefined on a row that never kept either. */
export const priorityWrittenAt = (p: Pick<Priority, "written_at" | "pass_at">): number | undefined => p.written_at ?? p.pass_at;
/**
 * A teammate's priority: the newest sessions read to decide whether they may
 * read it (none of these listed to the team: hidden, failing closed) and the
 * ones its row counts ("4+" past that).
 */
export const TEAMMATE_SESSIONS = 4;
/** A priority its session runs: the most of its links a teammate's judgment reads for team work it may see (judge). */
export const TEAMMATE_REFS = 4;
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
 * The most links (tasks and plans) a list judges for teammates' priorities
 * (Reader.refsFor), each costing a read or two, so many teammates' links
 * cannot take a list past Convex's read cap; once it is spent a link counts
 * as not shown (failing closed), and its row says so (items_cut). listFor
 * judges in rank order (every #1, then each #2), so the budget runs out on
 * the lowest-ranked. Only a list sets it: one priority's page and a Start
 * judge every link.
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
   * meeting saw it made) while it is still as created there (priorityWrittenAt
   * 0: neither a pass nor its session has written it, so its title and summary hold nothing
   * from the owner's sessions), or, in a team, sees at least one of the
   * owner's own newest TEAMMATE_SESSIONS sessions on it listed to that team
   * (a teammate's session on it never counts), or, for one with an
   * orchestrator, one of its first TEAMMATE_REFS links is a task
   * or plan in its team's workspace that they may read. Judged once a call per priority, looking further back within the call's ACCESS_WIDEN_BUDGET.
   * `narrow` reads TEAMMATE_SESSIONS + 1 sessions first instead of
   * ACCESS_SESSIONS_READ, for a rank judging a whole group (lib/priorityGroup
   * positionOf) whose sessions nothing else reads; the verdict is the same.
   */
  canRead: (p: Priority, narrow?: boolean) => Promise<boolean>;
  /**
   * Starts the first read each of these priorities' judgments (canRead) will
   * make, all at once, so judging them in turn waits on none of them. The
   * widening past that first window spends a shared budget, so it still
   * happens in the order canRead is asked for.
   */
  prefetch: (ps: Priority[]) => void;
  /** A linked task or plan's row by short id, unjudged, read once a call (refsFor's judgment and the items share it). */
  linkRow: (kind: PriorityLinkRef["kind"], shortId: string) => Promise<Doc<"tasks"> | Doc<"plans"> | null>;
  /**
   * The priority's links as the viewer may see them. Every ref budget
   * decision is taken before the first read, so calls started in turn (rank
   * order) spend the budget in that order however their reads interleave.
   */
  refsFor: (p: Priority) => Promise<PriorityLinkRef[]>;
  /** A ref budget (readerFor `refBudget`) ran out on this priority's links, so some went unjudged. */
  refsCut: (p: Priority) => boolean;
};

/** `leftOut`: a session an agent is not told of (sessionLeftOut, lib/searchSelf), which `listed` then answers no for: its title, its chip and its count are the three things that name it. */
export async function readerFor(ctx: Ctx, viewer: Id<"users">, opts: { refBudget?: number; leftOut?: (c: Doc<"conversations">) => boolean } = {}): Promise<Reader> {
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
    if (p.from_call && priorityWrittenAt(p) === 0) {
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
    // A priority with an orchestrator, a closed one included and one left asleep not, is listed by its work too: its transcripts stay private, so
    // a task or plan it links in its team's workspace, which the viewer may read, is the evidence.
    if (!p.session_id || (await orchestratorLeftAsleep(ctx, p))) return false;
    for (const ref of refsOf(p).slice(0, TEAMMATE_REFS)) if (await refShown(ref, p.workspace)) return true;
    return false;
  };
  // The judgments that reach the session read (judge, below): a teammate's, in a team, authorized, not awaiting a call's check first.
  const prefetch = (ps: Priority[]) => {
    for (const p of ps) {
      if (String(p.user_id) === String(viewer) || p.needs_rewrite || (p.from_call && priorityWrittenAt(p) === 0)) continue;
      if (parseWorkspaceKey(p.workspace)?.type !== "team" || !authorizedFor(accessStampFromDoc("priorities", p), String(viewer), held)) continue;
      // Its result is awaited by canRead; a failure surfaces there.
      sessionsOf(p, ACCESS_SESSIONS_READ).catch(() => {});
    }
  };
  const canRead = (p: Priority, narrow = false) => {
    const key = String(p._id);
    if (!judged.has(key)) judged.set(key, judge(p, narrow ? TEAMMATE_SESSIONS + 1 : ACCESS_SESSIONS_READ));
    return judged.get(key)!;
  };

  const rows = new Map<string, Promise<any>>();
  const linkRow = (kind: PriorityLinkRef["kind"], shortId: string) => {
    const key = `${kind}:${shortId}`;
    if (!rows.has(key)) rows.set(key, ctx.db.query(kind === "task" ? "tasks" : "plans").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first());
    return rows.get(key)!;
  };
  // A link shown to a teammate: a task or a plan they can read.
  const shown = new Map<string, Promise<boolean>>();
  let refsLeft = opts.refBudget ?? Infinity;
  let refused = 0;
  const cutIds = new Set<string>();
  /** `workspace`: shown only when the task or plan is filed in that workspace (a priority's team work, judge). */
  const refShown = (ref: PriorityLinkRef, workspace?: string) => {
    const key = `${ref.kind}:${ref.id}:${workspace ?? ""}`;
    if (!shown.has(key)) {
      if (refsLeft <= 0) {
        refused++;
        return Promise.resolve(false);
      }
      refsLeft--;
      shown.set(key, (async () => {
        const row = await linkRow(ref.kind, ref.id);
        return !!row && (workspace === undefined || row.workspace === workspace) && authorizedFor(await accessStampFor(ctx, ref.kind === "task" ? "tasks" : "plans", row), String(viewer), held);
      })());
    }
    return shown.get(key)!;
  };
  /** The owner sees every link. A teammate sees each task and plan they may read. */
  const refsFor = (p: Priority): Promise<PriorityLinkRef[]> => {
    const refs = refsOf(p);
    if (String(p.user_id) === String(viewer)) return Promise.resolve(refs);
    const refusedBefore = refused;
    const verdicts = refs.map((ref) => refShown(ref));
    if (refused > refusedBefore) cutIds.add(String(p._id));
    return Promise.all(verdicts).then((ok) => refs.filter((_, i) => ok[i]));
  };
  const hidden = opts.leftOut;
  return { viewer, held, vis, sessionsOf, listed: hidden ? async (c) => !hidden(c) && (await listed(c)) : listed, owns, canRead, prefetch, linkRow, refsFor, refsCut: (p) => cutIds.has(String(p._id)) };
}
