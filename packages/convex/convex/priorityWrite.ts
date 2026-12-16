// The person's own changes to their priorities, behind priorities.ts's
// mutations: each marks its field set by the person, so the pass never
// overrides it. No Convex functions here.

import { heldSetBy, isOpenPriority, lastPriorityKey, placePriority } from "@codecast/shared/contracts/priorities";
import { readerFor } from "./lib/priorityAccess";
import { moveCorrections } from "./priorityPassRun";
import { moveMergedSessionsNow, sessionMover } from "./priorityPassSessions";
import { activeGroup, positionsOf } from "./lib/priorityGroup";
import { passActivity, passOn } from "./lib/priorityPassSchedule";
import { addRefs, linkWork, pathsOf, refsOf, settleStatus, unlinkWork, workRef } from "./lib/priorityLinks";
import type { PriorDone, PriorityCorrection, PriorityRow } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "./_generated/dataModel";
import { type Ctx, OWN_SCAN_READ, type Priority, type Result, correctionOut, echo, owned } from "./priorityRead";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { appendCallItems } from "./lib/priorityCallItems";
import { cancelNextLooks, mergeSessions, wakeOnRestore } from "./prioritySessions";
import { followPriorityRename } from "./lib/prioritySessionTitle";
import { prioritySessionsOn } from "./lib/prioritySessionGate";
import { restampParkedWake } from "./lib/parkedWake";
import { internal } from "./_generated/api";

/** Where the person moves a priority: a position (1 = first), or one up or down from where it shows. */
type MoveTo = number | "up" | "down";

/**
 * The person places one of their active priorities at a position among their
 * active ones in its workspace (shared/contracts/priorities placePriority):
 * its person_pos goes between its new neighbours', so every other priority
 * keeps its place, and the pass never moves it after.
 */
export async function doMove(ctx: Ctx, viewer: Id<"users">, shortId: string, to: MoveTo): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status !== "active") return { error: `${p.short_id} is ${p.status.replace("_", " ")}; only active priorities are ranked (restore it first)` };
  if (typeof to === "number" && (!Number.isInteger(to) || to < 1)) return { error: "a rank is a whole number from 1" };
  // Every status, so a renumber keeps a quiet or done priority's place for when it comes back.
  // The active group every rank read orders (lib/priorityGroup), and the others that hold a place.
  const read = async (): Promise<Priority[]> => {
    const others: Priority[] = (await ctx.db
      .query("priorities")
      .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", viewer).eq("workspace", p.workspace))
      .order("desc")
      .take(OWN_SCAN_READ)).filter((r: Priority) => r.status !== "merged" && r.status !== "active");
    return [...(await activeGroup(ctx, viewer, p.workspace)), ...others];
  };
  const rows = await read();
  const row = rows.find((r) => String(r._id) === String(p._id))!;
  const at = positionsOf(rows).get(String(p._id))!;
  const now = Date.now();
  for (const w of placePriority(rows, row, to === "up" ? at - 1 : to === "down" ? at + 1 : to)) {
    await ctx.db.patch(w.row._id, { ...(w.person_pos !== undefined ? { person_pos: w.person_pos } : { ai_rank: w.ai_rank }), updated_at: now });
  }
  return echo(ctx, viewer, p._id);
}

const MAX_TITLE = 200;

/**
 * The person renames a priority: the title is theirs, the pass never writes it
 * again, and never merges it away. A later rewrite still clears needs_rewrite and
 * shows teammates this title, which is accepted: the person wrote it.
 */
export async function doRetitle(ctx: Ctx, viewer: Id<"users">, shortId: string, raw: string): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  const title = raw.trim();
  if (!title || title.length > MAX_TITLE) return { error: `a priority title is 1 to ${MAX_TITLE} characters` };
  if (title !== p.title || p.title_set_by !== "person") await ctx.db.patch(p._id, { title, title_set_by: "person", updated_at: Date.now() });
  await followPriorityRename(ctx as any, p, p.title, title);
  return echo(ctx, viewer, p._id);
}

/** Leaving the ranking ends both places, the person's and the pass's; it ends evaluating too, and with it the next check. */
const UNRANKED = { person_pos: undefined, ai_rank: undefined, check_at: undefined };

/**
 * Stash (set aside) leaves the ranking. Restore brings a stashed, quiet,
 * sleeping or closed priority back: a sleeping or quiet one in the place it
 * holds; any other active, last, as the pass's (lastPriorityKey). Undoing the
 * person's own done hands the status back to the pass; reopening one the pass
 * marked done or quiet is the person's call, which the pass then keeps.
 */
export async function doSetAside(ctx: Ctx, viewer: Id<"users">, shortId: string, aside: boolean): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  const now = Date.now();
  if (aside) {
    if (p.status !== "set_aside" || p.snoozed_until != null) await ctx.db.patch(p._id, { status: "set_aside", status_set_by: undefined, snoozed_until: undefined, ...UNRANKED, updated_at: now });
    await cancelNextLooks(ctx, p);
    return echo(ctx, viewer, p._id);
  }
  if (isOpenPriority(p)) {
    if (p.snoozed_until == null) return { error: `${p.short_id} is already ${p.status}` };
    await ctx.db.patch(p._id, { snoozed_until: undefined, updated_at: now });
    // A snooze that already ran out woke it then.
    if (p.snoozed_until > now) await wakeOnRestore(ctx, p._id, "woke from its snooze");
    return echo(ctx, viewer, p._id);
  }
  if (p.status === "merged") return { error: `${p.short_id} is merged; only a stashed, quiet, sleeping or done priority is restored` };
  // A quiet one never left the ranking: it comes back to the place it holds, still the path's (quiet is not done), so its tasks finish it.
  if (p.status === "quiet") {
    await ctx.db.patch(p._id, { status: "active", status_set_by: undefined, last_active_at: Math.max(p.last_active_at, now), updated_at: now });
    await settleStatus(ctx, p._id);
    await wakeOnRestore(ctx, p._id, "restored");
    return echo(ctx, viewer, p._id);
  }
  // A done one back is the person's reopening: its work path as it stands now is the baseline, and only work that
  // finishes after it, once its work stops again (shared pathStatus), makes it done again. A set-aside one back is resumed: the path's again,
  // so its tasks finish it, settled at once (they may have while it was set aside).
  const reopen = p.status === "done";
  const path = reopen ? (await pathsOf(ctx, p, now)).work : null;
  await ctx.db.patch(p._id, {
    status: "active", done_at: undefined, abandoned: undefined, archived: undefined, snoozed_until: undefined,
    ...(path ? { status_set_by: "person" as const, finished: path.finished, in_flight: path.in_flight, reopened_total: path.finished } : { status_set_by: undefined, reopened_total: undefined }),
    // A restore is the person's touch: the quiet clock starts again, so the next pass does not quiet it at once.
    last_active_at: Math.max(p.last_active_at, now),
    person_pos: undefined, ai_rank: lastPriorityKey(await activeGroup(ctx, viewer, p.workspace)), updated_at: now,
  });
  if (!reopen) await settleStatus(ctx, p._id);
  await wakeOnRestore(ctx, p._id, "restored");
  return echo(ctx, viewer, p._id);
}

/**
 * The person marks a priority done, or closes it unfinished (`abandon`): it
 * leaves the ranking and the pass keeps it done; a closed one shows an ✕ in
 * the Completed timeline.
 */
export async function doPriorityDone(ctx: Ctx, viewer: Id<"users">, shortId: string, abandon = false, opts: { at?: number; by?: "person" | "session" } = {}): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  // Marked by its priority session (`cast priorities done --at`): held as the person's is, with the date the evidence gives.
  const by = opts.by ?? "person";
  if (p.status !== "done" || p.status_set_by !== by || !!p.abandoned !== abandon || (opts.at != null && opts.at !== p.done_at)) {
    const now = Date.now();
    await ctx.db.patch(p._id, {
      status: "done", status_set_by: by, done_at: opts.at ?? (p.status === "done" ? p.done_at ?? now : now),
      abandoned: abandon || undefined, snoozed_until: undefined, ...UNRANKED, updated_at: now,
    });
  }
  return echo(ctx, viewer, p._id);
}

/**
 * Its session sets when it next checks an evaluating priority's done condition
 * (`cast priorities check <id> --at <when>`): `check_at` holds the time, and
 * the check's wake is scheduled then (prioritySessions wakeForCheck). Setting
 * it again replaces the time, which turns an earlier scheduled wake into a
 * no-op, as leaving evaluating (done, back to active) does.
 */
export async function doCheck(ctx: Ctx & { scheduler: any }, viewer: Id<"users">, shortId: string, at: number): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status !== "evaluating") return { error: `${p.short_id} is ${p.status.replace("_", " ")}; only an evaluating priority has a check to set` };
  if (!Number.isFinite(at) || at <= Date.now()) return { error: "a check is set for a time in the future" };
  await ctx.db.patch(p._id, { check_at: at, updated_at: Date.now() });
  await ctx.scheduler.runAt(at, internal.prioritySessions.wakeForCheck, { priority_id: p._id, check_at: at });
  // The check is its session's wake: a dormant pin on it files under Sleeping (lib/parkedWake).
  await restampParkedWake(ctx, p.session_id);
  return echo(ctx, viewer, p._id);
}

/**
 * Snooze an active priority until `until` (it keeps its rank and sleeps until
 * then); null wakes it now. A snooze puts its session's next looks to sleep,
 * so for an owner in the rollout the snooze's end is scheduled as its wake
 * (prioritySessions wakeFromSnooze), which starts a session when it has none,
 * as an early wake does; a re-snooze or an earlier wake turns it into a no-op.
 */
export async function doSnooze(ctx: Ctx & { scheduler: any }, viewer: Id<"users">, shortId: string, until: number | null): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status !== "active") return { error: `${p.short_id} is ${p.status.replace("_", " ")}; only an active priority sleeps` };
  if (until != null && until <= Date.now()) return { error: "a snooze ends in the future" };
  await ctx.db.patch(p._id, { snoozed_until: until ?? undefined, updated_at: Date.now() });
  if (until != null) {
    await cancelNextLooks(ctx, p);
    if (await prioritySessionsOn(ctx, p)) await ctx.scheduler.runAt(until, internal.prioritySessions.wakeFromSnooze, { priority_id: p._id, snoozed_until: until });
  } else if (p.snoozed_until != null && p.snoozed_until > Date.now()) await wakeOnRestore(ctx, p._id, "woke from its snooze");
  return echo(ctx, viewer, p._id);
}

/** Hide a done or closed priority from the Completed timeline, or show it again. */
export async function doArchive(ctx: Ctx, viewer: Id<"users">, shortId: string, archived: boolean): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status !== "done") return { error: `${p.short_id} is ${p.status.replace("_", " ")}; only a done priority is hidden from the timeline` };
  await ctx.db.patch(p._id, { archived: archived || undefined, updated_at: Date.now() });
  return echo(ctx, viewer, p._id);
}

/**
 * The undo of the person's own done, moments after it: the priority goes back
 * to the status and place it had (`prior`, read when it was pressed), so it
 * keeps its rank and a sleeping one its snooze, and a status the pass held is the pass's again. Refused once
 * it is no longer the person's done.
 */
export async function doUndoPriorityDone(ctx: Ctx, viewer: Id<"users">, shortId: string, prior: PriorDone): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status !== "done" || p.status_set_by !== "person") return { error: `${p.short_id} is no longer marked done by you` };
  await ctx.db.patch(p._id, {
    status: prior.status,
    status_set_by: heldSetBy(prior.status_set_by) ? prior.status_set_by : undefined,
    done_at: undefined,
    abandoned: undefined,
    person_pos: prior.person_pos,
    ai_rank: prior.ai_rank,
    snoozed_until: prior.snoozed_until,
    updated_at: Date.now(),
  });
  // The status it goes back to may be the pass's: its tasks then decide it again.
  await settleStatus(ctx, p._id);
  return echo(ctx, viewer, p._id);
}

/**
 * The person merges one priority into another of theirs in the same
 * workspace: its tasks and plans join the survivor's links, its sessions and
 * corrections follow, and it is marked merged by the person.
 */
export async function doMerge(ctx: Ctx & { scheduler: any }, viewer: Id<"users">, shortId: string, intoId: string): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  const into = await owned(ctx, viewer, intoId);
  if ("error" in into) return into;
  if (String(p._id) === String(into._id)) return { error: "a priority cannot be merged into itself" };
  if (p.workspace !== into.workspace) return { error: `${p.short_id} and ${into.short_id} are in different workspaces` };
  // Its links join the survivor's (an open critical task carried onto a finished survivor reopens it).
  await addRefs(ctx, into._id, refsOf(p));
  await ctx.db.patch(p._id, { status: "merged", merged_into: into._id, status_set_by: "person", ...UNRANKED, updated_at: Date.now() });
  // Every session of it, however many: a page now, the rest by scheduled runs.
  await moveMergedSessionsNow(ctx, p._id, into._id);
  await moveCorrections(ctx, p._id, into._id);
  await appendCallItems(ctx, into._id, p.call_items ?? []);
  // Its session: the plan body to the survivor's session, its own killed with its workers (prioritySessions).
  await mergeSessions(ctx, p, into);
  return echo(ctx, viewer, into._id);
}

/** One of the viewer's own sessions, by short id or id, or the plain reason it is not. */
async function ownSession(ctx: Ctx, viewer: Id<"users">, ref: string): Promise<Result<Doc<"conversations">>> {
  const conv: Doc<"conversations"> | null = await findConversationByAnyRefWhere(ctx, ref, (c) => String(c.user_id) === String(viewer));
  if (!conv) return { error: `no session ${ref} of yours` };
  return conv;
}

/** The person puts one of their sessions on a priority: the pass never moves it. */
export async function doSessionMove(ctx: Ctx, viewer: Id<"users">, sessionRef: string, shortId: string): Promise<Result<PriorityRow>> {
  const conv = await ownSession(ctx, viewer, sessionRef);
  if ("error" in conv) return conv;
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  // Any of the person's sessions, from whichever workspace, onto their priority in a workspace they still work in (placedAcrossWorkspaces).
  if (!(await passOn(ctx, viewer, p.workspace))) return { error: `${p.short_id} is in a workspace you no longer work in` };
  const { move, recount } = sessionMover(ctx);
  await move(conv, p._id, "person", (await (await readerFor(ctx, viewer)).vis.workspaceOf(conv)) !== p.workspace);
  const not = (conv.priority_not ?? []).filter((id) => String(id) !== String(p._id));
  if (not.length !== (conv.priority_not ?? []).length) await ctx.db.patch(conv._id, { priority_not: not.length ? not : undefined });
  await recount();
  return echo(ctx, viewer, p._id);
}

/**
 * The person puts a task of the priority's workspace on that priority of
 * theirs: linked as theirs, and taken off every other priority of theirs that
 * links it by itself, so the pass never links it elsewhere again
 * (heldElsewhere). A task those reach through its plan stays there.
 */
export async function doTaskMove(ctx: Ctx, viewer: Id<"users">, taskRef: string, shortId: string): Promise<Result<PriorityRow>> {
  const ref = workRef(taskRef);
  if (ref?.kind !== "task") return { error: `"${taskRef}" is not a task (ct-N)` };
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  const linked = await linkWork(ctx, p, ref.id);
  if ("error" in linked) return linked;
  // Already linked by the pass: the person's now, so the pass never takes it off.
  if (!linked.linked) {
    const row = (await ctx.db.get(p._id)) as Priority;
    if ((row.refs ?? []).some((r) => r.kind === "task" && r.id === ref.id && r.by !== "person")) {
      await ctx.db.patch(p._id, { refs: (row.refs ?? []).map((r) => (r.kind === "task" && r.id === ref.id ? { ...r, by: "person" as const } : r)), updated_at: Date.now() });
    }
  }
  const others: Priority[] = await ctx.db
    .query("priorities")
    .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", viewer).eq("workspace", p.workspace))
    .take(OWN_SCAN_READ);
  for (const o of others) {
    if (String(o._id) !== String(p._id) && (o.refs ?? []).some((r) => r.kind === "task" && r.id === ref.id)) await unlinkWork(ctx, o, ref.id);
  }
  return echo(ctx, viewer, p._id);
}

/**
 * Someone says a session is not part of the priority it is on, and it leaves.
 * The session's owner may say it of a priority of theirs or of a teammate's
 * they can read (a Start), and then nothing maps it there again. The
 * priority's owner may say it of a teammate's session on theirs, which only
 * unlinks it: what the session may map to stays its owner's to say.
 */
export async function doSessionNotThis(ctx: Ctx, viewer: Id<"users">, sessionRef: string): Promise<Result<PriorityRow | { short_id: string }>> {
  const isViewer = (id: Id<"users"> | undefined) => String(id ?? "") === String(viewer);
  const conv: Doc<"conversations"> | null = await findConversationByAnyRefWhere(ctx, sessionRef, async (c) =>
    isViewer(c.user_id) || (!!c.priority_id && isViewer(((await ctx.db.get(c.priority_id)) as Priority | null)?.user_id)));
  if (!conv) return { error: `no session ${sessionRef} of yours` };
  const held: Priority | null = conv.priority_id ? await ctx.db.get(conv.priority_id) : null;
  if (!held) return { error: `${sessionRef} is not on any priority` };
  if (isViewer(held.user_id)) {
    const p = await owned(ctx, viewer, held.short_id);
    if ("error" in p) return p;
  }
  // Otherwise the session is the viewer's own (the lookup above): they may always take it off, even a priority they can no
  // longer read, and then learn nothing of it but the id their session was linked to.
  const readable = isViewer(held.user_id) || (held.status !== "merged" && (await (await readerFor(ctx, viewer)).canRead(held)));
  const { move, recount } = sessionMover(ctx);
  await move(conv, undefined);
  const not = conv.priority_not ?? [];
  if (isViewer(conv.user_id) && !not.some((id) => String(id) === String(held._id))) await ctx.db.patch(conv._id, { priority_not: [...not, held._id] });
  await recount();
  return readable ? echo(ctx, viewer, held._id) : { short_id: held.short_id };
}

const MAX_CORRECTION = 2_000;

/**
 * The person tells the pass what it got wrong about a priority; every later pass reads it until deleted, and the next one is
 * asked for now. `clientKey`: the writer's own key, so a retried write (the
 * web outbox re-drives it until acknowledged) answers with the correction it
 * already stored.
 */
export async function doCorrect(ctx: Ctx & { scheduler: any }, viewer: Id<"users">, shortId: string, text: string, clientKey?: string): Promise<Result<PriorityCorrection>> {
  const client_key = clientKey?.trim().slice(0, 100) || undefined;
  if (client_key) {
    const stored: Doc<"priority_corrections"> | null = await ctx.db
      .query("priority_corrections")
      .withIndex("by_user_client_key", (q: any) => q.eq("user_id", viewer).eq("client_key", client_key))
      .first();
    if (stored) return correctionOut(stored);
  }
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  const body = text.trim();
  if (!body || body.length > MAX_CORRECTION) return { error: `a correction is 1 to ${MAX_CORRECTION} characters` };
  const row = {
    user_id: viewer, workspace: p.workspace, priority_id: p._id, text: body, status: "pending" as const, created_at: Date.now(),
    // Frozen as the person saw it: with the text, the eval case (exportCases).
    snapshot: { short_id: p.short_id, title: p.title, summary: p.summary, status: p.status, refs: refsOf(p) },
    ...(client_key ? { client_key } : {}),
  };
  const id = await ctx.db.insert("priority_corrections", row);
  // A person in the priority-sessions rollout has no pass to ask: the listener replaces it.
  if (!(await prioritySessionsOn(ctx, p))) await passActivity(ctx, viewer, p.workspace);
  return correctionOut({ _id: id, _creationTime: 0, ...row });
}

/** A web correction's id before the server acknowledged it: the writer's own client key behind this prefix (web prioritiesSlice correctPriority). */
const LOCAL_CORRECTION = "local-correction-";

/**
 * Deletes one of the viewer's corrections, by id or, for one the web painted
 * before the server acknowledged it, by `local-correction-<clientKey>`: the
 * outbox sends the create first, so the delete finds it and wins.
 */
export async function doCorrectionDelete(ctx: Ctx, viewer: Id<"users">, ref: string): Promise<Result<{ deleted: string }>> {
  const r = ref.trim();
  const id = ctx.db.normalizeId("priority_corrections", r);
  const clientKey = r.startsWith(LOCAL_CORRECTION) ? r.slice(LOCAL_CORRECTION.length).slice(0, 100) : null;
  const c: Doc<"priority_corrections"> | null = id
    ? await ctx.db.get(id)
    : clientKey
      ? await ctx.db.query("priority_corrections").withIndex("by_user_client_key", (q: any) => q.eq("user_id", viewer).eq("client_key", clientKey)).first()
      : null;
  if (!c || String(c.user_id) !== String(viewer)) return { error: `no correction ${ref} of yours` };
  // Marked, not erased: every reader, the eval export included, skips it.
  if (!c.deleted_at) await ctx.db.patch(c._id, { deleted_at: Date.now() });
  return { deleted: c._id };
}
