// A person passes one of their priorities to a teammate in its team: the
// priority becomes the teammate's (last in their order), and what the passer
// held under it goes with it. Each of the passer's sessions on it is owned by
// the teammate in their place (the ownership menu's own reparent, keeping each
// row's triage), and each open task assigned to the passer is assigned to the
// teammate. A teammate's own Start on it, a role's session, a session the
// teammate cannot read (a private one) and a task someone else holds stay
// where they are. Its orchestrator runs as its owner, so it
// ends (prioritySessions endSessionForPass), and the teammate starts one of
// their own if they want it, told by a note (notePassed); its corrections and notes go with it. The teammate is told
// once, not once per session and task, by a notice that opens the priority.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { lastPriorityKey } from "@codecast/shared/contracts/priorities";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { activeGroup } from "./lib/priorityGroup";
import { linkedTasks } from "./lib/priorityLinks";
import { teamRoster } from "./lib/mentionResolve";
import { personNamer } from "./lib/personNaming";
import { emitNotification } from "./notificationRouter";
import { listSessionOwnerIds, listSessionTeamOwnerIds } from "./sessionOwners";
import { performReparentSession } from "./sessionOwnership";
import { checkConversationAccess } from "./privacy";
import { handTask, resolveAssigneeToUserId } from "./tasks";
import { endSessionForPass, notePassed } from "./prioritySessions";
import { type Ctx, type Priority, type Result, echo, owned } from "./priorityRead";

const self = (internal as any).priorityHandoff;

/** Sessions one transaction re-owns: each is a full reparent (owner rows, audit, a line into the session). */
export const PASS_SESSION_PAGE = 25;
/** The most of a priority's linked tasks a pass hands over. */
const PASS_TASKS = 200;
/** Corrections and notes moved per read. */
const NOTES_PAGE = 100;

/** The teammate `to` names in the priority's team, or the plain reason they cannot take it. */
async function takerFor(ctx: Ctx, viewer: Id<"users">, p: Priority, to: string): Promise<Result<Doc<"users">>> {
  const ws = parseWorkspaceKey(p.workspace);
  if (ws?.type !== "team") return { error: `${p.short_id} is in your personal workspace; only a team's priority can go to a teammate` };
  const id = ctx.db.normalizeId("users", to);
  const user: Doc<"users"> | null = id ? await ctx.db.get(id) : null;
  const namer = personNamer(ctx, viewer);
  if (!user) return { error: "nobody to pass it to" };
  if (String(user._id) === String(viewer)) return { error: `${p.short_id} is already yours` };
  if (user.is_bot) return { error: `${await namer.name(user)} is an agent account; a priority goes to a person` };
  const member = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", user._id).eq("team_id", ws.teamId)).first();
  if (!member) return { error: `${await namer.name(user)} is not on ${p.short_id}'s team` };
  return user;
}

export type PriorityTakers = { _id: string; people: Array<{ _id: string; name: string; image: string | null }> };

/** Whom the owner of `shortId` may pass it to: its team's people but them, never an agent account. Null to anyone else. */
export async function takersOf(ctx: Ctx, viewer: Id<"users">, shortId: string): Promise<PriorityTakers | null> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return null;
  const ws = parseWorkspaceKey(p.workspace);
  if (ws?.type !== "team") return { _id: p.short_id, people: [] };
  const namer = personNamer(ctx, viewer);
  const people = (await Promise.all((await teamRoster(ctx, ws.teamId))
    .filter((u) => !u.is_bot && String(u._id) !== String(viewer))
    .map(async (u) => ({ _id: String(u._id), name: await namer.name(u), image: u.image ?? u.github_avatar_url ?? null }))))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { _id: p.short_id, people };
}

/** Every row of a table one priority holds, each given what `patch` says (nothing when it says null), a page at a time. */
async function moveAll(ctx: Ctx, table: "priority_corrections" | "priority_notes" | "priority_progress", p: Priority, patch: (row: any) => Promise<Record<string, unknown> | null>): Promise<void> {
  let after = 0;
  for (;;) {
    const page: any[] = await ctx.db.query(table).withIndex("by_priority_created", (q: any) => q.eq("priority_id", p._id).gt("created_at", after)).take(NOTES_PAGE);
    for (const row of page) {
      const fields = await patch(row);
      if (fields) await ctx.db.patch(row._id, fields);
    }
    if (page.length < NOTES_PAGE) return;
    after = page[page.length - 1].created_at;
  }
}

/** A note's quoted line stays behind when it came from a session the new owner cannot read. */
async function quotable(ctx: Ctx, note: Doc<"priority_notes">, to: Id<"users">): Promise<boolean> {
  if (!note.source_line || !note.source_conversation_id) return true;
  const conv = await ctx.db.get(note.source_conversation_id);
  return !!conv && (await checkConversationAccess(ctx, to, conv)) !== "denied";
}

/**
 * The person passes their priority `shortId` to teammate `to` (a user id).
 * The priority changes hands now; its sessions and tasks follow in scheduled
 * runs, so the press answers at once however much it holds.
 */
export async function doPass(ctx: Ctx & { scheduler: any }, viewer: Id<"users">, shortId: string, to: string): Promise<Result<PriorityRow>> {
  const p = await owned(ctx, viewer, shortId);
  if ("error" in p) return p;
  if (p.status === "merged") return { error: `${p.short_id} was merged into another priority; pass that one` };
  const taker = await takerFor(ctx, viewer, p, to);
  if ("error" in taker) return taker;
  const now = Date.now();
  const from = await personNamer(ctx, taker._id).name(await ctx.db.get(viewer)); // the one who reads it is the taker

  await endSessionForPass(ctx, p);
  // Last in their order; a place the passer gave it means nothing on their scale.
  await ctx.db.patch(p._id, {
    user_id: taker._id,
    person_pos: undefined,
    ai_rank: lastPriorityKey(await activeGroup(ctx, taker._id, p.workspace)),
    session_id: undefined,
    notes_seen_at: undefined,
    updated_at: now,
  });
  // What was said to the pass and to its session is about the priority, and goes with it.
  await moveAll(ctx, "priority_corrections", p, async (c) => (String(c.user_id) === String(viewer) ? { user_id: taker._id } : null));
  await moveAll(ctx, "priority_notes", p, async (n) => ({ owner: taker._id, ...((await quotable(ctx, n, taker._id)) ? {} : { source_line: undefined }) }));
  await moveAll(ctx, "priority_progress", p, async () => ({ owner: taker._id }));
  await notePassed(ctx, p._id, from);

  await ctx.scheduler.runAfter(0, self.passTasks, {
    priority_id: p._id, from: viewer, to: taker._id,
    ...(p.session_id ? { ended: p.session_id } : {}),
  });
  return echo(ctx, viewer, p._id);
}

/**
 * Whether the session moves: `from` holds it as a person (an owner row, or its
 * runner when no person, team or role owns it), and `to` can already read it
 * (a teammate's or a co-owner's), so a pass never opens a private session to them.
 */
async function moves(ctx: Ctx, conv: Doc<"conversations">, from: Id<"users">, to: Id<"users">, owners: Id<"users">[]): Promise<boolean> {
  if (conv.standing_role_id || conv.anchor_id) return false;
  if ((await listSessionTeamOwnerIds(ctx, conv._id)).length > 0) return false;
  const held = owners.some((id) => String(id) === String(from)) || (owners.length === 0 && !conv.org_role_id && String(conv.user_id) === String(from));
  if (!held) return false;
  const access = await checkConversationAccess(ctx, to, conv);
  return access === "team" || access === "owner";
}

const passArgs = {
  priority_id: v.id("priorities"),
  from: v.id("users"),
  to: v.id("users"),
  /** The passer's priority session, ended by the pass: it does not move. */
  ended: v.optional(v.id("conversations")),
};

/**
 * One page of a pass's sessions, oldest first: each the passer holds is owned
 * by the teammate in their place, filed under the priority as the person's,
 * so neither one's pass maps it elsewhere. The last page tells the teammate
 * once, whatever moved: the notice opens the priority.
 */
export const passSessions = internalMutation({
  args: { ...passArgs, after: v.number(), tasks: v.number(), moved: v.optional(v.number()) },
  handler: async (ctx, args): Promise<void> => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    // Passed on again (or back) since: the newer pass carries what is left.
    if (!p || String(p.user_id) !== String(args.to)) return;
    const page: Doc<"conversations">[] = await ctx.db
      .query("conversations")
      .withIndex("by_priority", (q: any) => q.eq("priority_id", p._id).gt("_creationTime", args.after))
      .take(PASS_SESSION_PAGE);
    let moved = args.moved ?? 0;
    for (const conv of page) {
      if (String(conv._id) === String(args.ended ?? "")) continue;
      const owners = await listSessionOwnerIds(ctx, conv._id);
      if (!(await moves(ctx, conv, args.from, args.to, owners))) continue;
      const keep = owners.filter((id) => String(id) !== String(args.from) && String(id) !== String(args.to)).map(String);
      try {
        await performReparentSession(ctx, args.from, {
          session_id: String(conv._id),
          target: { kind: "user", owners: [...keep, String(args.to)], mode: "set" },
          via: "app:priority_pass",
          keep_triage: true,
        });
      } catch (e) {
        // One session the ownership rules refuse stays the passer's; the rest still move.
        console.warn(`priority pass ${p.short_id}: ${conv.short_id ?? conv._id} stays: ${(e as Error).message}`);
        continue;
      }
      if (conv.priority_set_by !== "person") await ctx.db.patch(conv._id, { priority_set_by: "person" });
      moved++;
    }
    if (page.length === PASS_SESSION_PAGE) {
      await ctx.scheduler.runAfter(0, self.passSessions, { ...args, after: page[page.length - 1]._creationTime, moved });
      return;
    }
    const what = [moved && `${moved} session${moved === 1 ? "" : "s"}`, args.tasks && `${args.tasks} open task${args.tasks === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    await emitNotification(ctx, {
      event_type: "priority_passed", actor_user_id: args.from, entity_type: "priority", entity_id: p.short_id, recipient_ids: [args.to],
      message: `passed you ${p.short_id} "${p.title}"${what ? `, with ${what}` : ""}`,
    });
  },
});

/** The open tasks a pass's priority links that the passer holds go to the teammate, quietly: the sessions' last page tells them once. */
export const passTasks = internalMutation({
  args: passArgs,
  handler: async (ctx, args): Promise<number> => {
    const p: Priority | null = await ctx.db.get(args.priority_id);
    if (!p || String(p.user_id) !== String(args.to)) return 0;
    const from = await personNamer(ctx, args.to).name(await ctx.db.get(args.from)); // the one who reads it is the taker
    const now = Date.now();
    let handed = 0;
    for (const task of (await linkedTasks(ctx, p)).slice(0, PASS_TASKS)) {
      if (task.status === "done" || task.status === "dropped" || !task.assignee) continue;
      if (String(await resolveAssigneeToUserId(ctx, task.assignee, task.team_id)) !== String(args.from)) continue;
      await handTask(ctx, task, String(args.to), args.from, from, now, { quiet: true });
      handed++;
    }
    await ctx.scheduler.runAfter(0, self.passSessions, { ...args, after: 0, tasks: handed });
    return handed;
  },
});
