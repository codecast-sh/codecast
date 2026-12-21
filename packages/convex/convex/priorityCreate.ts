// A priority that a person names rather than the pass infers, and a task they
// file under one: `cast priorities create` and `cast task create --under
// pri-N`. A member of a workspace may create one there for themselves or a
// teammate (Scribe files a call's themes for whoever owns them); one pulled
// from a call is readable by whoever can read the call (lib/priorityAccess
// canRead), and a task goes only under a priority the writer can read. No
// Convex functions here.

import { lastPriorityKey } from "@codecast/shared/contracts/priorities";
import { matchHandle } from "@codecast/shared/chat";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { FEATURE, featureCheck, readerFor } from "./lib/priorityAccess";
import { activeGroup } from "./lib/priorityGroup";
import { askRerun } from "./lib/priorityClassifierHook";
import { addRefs } from "./lib/priorityLinks";
import { insertPriority } from "./lib/priorityInsert";
import { teamRoster } from "./lib/mentionResolve";
import { teamFeatureOffMessage } from "./lib/teamFeatureGuard";
import { resolveFromCall } from "./callReads";
import type { Doc, Id } from "./_generated/dataModel";
import { type Result, OWN_SCAN_READ, echo, readable } from "./priorityRead";
import { doTaskMove } from "./priorityWrite";
import { heldKeysFor } from "./lib/accessKeys";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { ensurePrioritySession } from "./prioritySessions";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { actingPersonOf } from "./lib/userSend";
import { latestLineFrom } from "./lib/priorityNotes";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";

type Ctx = { db: any; scheduler?: any };
const MAX_TITLE = 200;

/** The workspace member `owner` names (`@handle`, or none or "me" for the caller). */
async function ownerFor(ctx: Ctx, viewer: Id<"users">, workspace: string, owner: string | undefined): Promise<Result<Id<"users">>> {
  const handle = owner?.trim().replace(/^@/, "");
  if (!handle || handle === "me") return viewer;
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return { error: "a personal priority is your own; name a team to file one for someone else" };
  const match = matchHandle(await teamRoster(ctx, ws.teamId), handle);
  if (!match || match.is_bot) return { error: `nobody in this team answers to @${handle}` };
  return match._id;
}

/**
 * A new active priority in `workspace` (one createWorkContext resolved, so
 * the caller is a member), owned by the caller or a teammate
 * there, last in its owner's order (as a restore places one). Status and rank
 * stay the pass's to change, as for one it created. For an owner in the
 * priority-sessions rollout its session starts at once; one the listener
 * starts from a call passes the call's `passages`, which its brief's short
 * first turn reads; one a person typed passes their words as `origin`
 * (typedOrigin). One a teammate files for its owner says so, and only that
 * (never the teammate's typed line), which gives it the same short first
 * turn: the owner decides whether it is theirs.
 */
export async function doCreate(
  ctx: Ctx,
  viewer: Id<"users">,
  args: { workspace: string; title: string; summary?: string; owner?: string; from_call?: string; passages?: string; origin?: string; call_item?: string; client_key?: string },
): Promise<Result<{ short_id: string; title: string; owner_id: Id<"users"> }>> {
  const title = args.title.trim();
  if (!title) return { error: "a priority needs a title" };
  if (title.length > MAX_TITLE) return { error: `a title is at most ${MAX_TITLE} characters` };
  if (!(await featureCheck(ctx)(args.workspace))) return { error: teamFeatureOffMessage(FEATURE) };
  const owner = await ownerFor(ctx, viewer, args.workspace, args.owner);
  if (typeof owner === "object") return owner;
  const from_call = (await resolveFromCall(ctx, viewer, args.from_call)) ?? undefined;
  const now = Date.now();
  const { id, short_id } = await insertPriority(ctx, {
    user_id: owner,
    workspace: args.workspace,
    title,
    summary: args.summary?.trim() ?? "",
    status: "active",
    ai_rank: lastPriorityKey(await activeGroup(ctx, owner, args.workspace)),
    refs: [],
    first_seen_at: now,
    last_active_at: now,
    written_at: 0,
    from_call,
    // The call's action item it was made from: the calls page reads it as this priority taking that ask up.
    ...(from_call && args.call_item?.trim() ? { call_items: [{ call: from_call, item: args.call_item.trim(), at: now }] } : {}),
    ...(args.client_key ? { client_key: args.client_key } : {}),
  }, now);
  await askRerun(ctx, owner, args.workspace);
  const passages = args.passages?.trim();
  const byTeammate = String(owner) !== String(viewer) ? `${(await ctx.db.get(viewer))?.name?.trim() || "a teammate"} created it for them, so it is theirs to take on or set aside.` : undefined;
  // A teammate's typed line stays in their own session: the owner's brief says only who created it.
  const origin = passages ? `the listener started it from a call. The passages it started from:\n\n${passages}` : byTeammate ?? args.origin;
  await ensurePrioritySession(ctx, id, { now, ...(origin ? { origin } : {}) });
  return { short_id, title, owner_id: owner };
}

/**
 * The web's New priority (priorities.create): one of the viewer's own in a
 * workspace they hold, named by its title, made from a task of that
 * workspace (which it then holds, off every other of theirs: doTaskMove) or
 * from a call's action item (which it then takes up). `client_key` makes a
 * retried press find the row it already made, and lets the real row supersede
 * the one the web painted.
 */
export async function doWebCreate(
  ctx: Ctx,
  viewer: Id<"users">,
  args: { workspace: string; title: string; client_key: string; task?: string; from_call?: string; call_item?: string },
): Promise<Result<PriorityRow>> {
  if (!(await heldKeysFor(ctx, viewer)).has(args.workspace)) return { error: "you are not a member of that workspace" };
  const mine: Doc<"priorities">[] = await ctx.db
    .query("priorities")
    .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", viewer).eq("workspace", args.workspace))
    .order("desc")
    .take(OWN_SCAN_READ);
  const made = mine.find((p) => p.client_key === args.client_key);
  if (made) return echo(ctx, viewer, made._id);
  const name = (await ctx.db.get(viewer))?.name?.trim() || "The person";
  const origin = args.task
    ? `${name} made it from task ${args.task}.`
    : args.call_item?.trim() ? `${name} made it from a call's action item: "${args.call_item.trim()}".` : undefined;
  const res = await doCreate(ctx, viewer, { workspace: args.workspace, title: args.title, from_call: args.from_call, call_item: args.call_item, client_key: args.client_key, origin });
  if ("error" in res) return res;
  if (args.task) {
    const moved = await doTaskMove(ctx, viewer, args.task, res.short_id);
    if ("error" in moved) throw new Error(moved.error);
    return moved;
  }
  const row: Doc<"priorities"> = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", res.short_id)).first();
  return echo(ctx, viewer, row._id);
}

/**
 * Why a priority a person typed was started, in their own words: their latest
 * line typed in the session they created it from (latestLineFrom, the stamp
 * `tell` uses), for its session's brief. Undefined, so the brief says only
 * that they created it, when the call names no session of theirs that they
 * are driving, or they typed nothing there.
 */
export async function typedOrigin(ctx: Ctx, viewer: Id<"users">, conversationRef: string | undefined): Promise<string | undefined> {
  const conv: Doc<"conversations"> | null = conversationRef ? await findConversationByAnyRef(ctx, conversationRef, viewer) : null;
  if (!conv || String(conv.user_id) !== String(viewer) || String(actingPersonOf(conv, viewer)) !== String(viewer)) return undefined;
  const line = (await latestLineFrom(ctx, conv._id, viewer))?.trim();
  if (!line) return undefined;
  const me: Doc<"users"> | null = await ctx.db.get(viewer);
  return `${me?.name?.trim() || "the person"} created it from session ${conv.short_id ?? String(conv._id)}, after typing: "${line}".`;
}

/**
 * The priority `cast task create --under pri-N` files a task under, judged
 * before the task exists so a refusal files nothing: one the caller can read
 * (priorityRead readable, so a missing and an unreadable one answer alike),
 * in the task's own workspace.
 */
export async function priorityForTask(ctx: Ctx, viewer: Id<"users">, shortId: string, taskWorkspace: string): Promise<Doc<"priorities">> {
  const p = await readable(ctx, await readerFor(ctx, viewer), shortId);
  if ("error" in p) throw new Error(p.error);
  if (p.workspace !== taskWorkspace) throw new Error(`${p.short_id} is in another workspace than this task; pass --team to file the task where the priority is`);
  return p;
}

/**
 * Link the task to `p` (a known link, so the pass keeps it); a critical one
 * filed on a finished priority reopens it. Filed from the priority's own
 * session, it is that session's write: its written_at bumps.
 */
export async function linkTaskUnder(ctx: Ctx, p: Doc<"priorities">, task: { short_id: string }, from?: Doc<"conversations"> | null): Promise<void> {
  await addRefs(ctx, p._id, [{ kind: "task", id: task.short_id, by: "link" }]);
  if (from && String((await priorityOfOwnSession(ctx, from))?._id ?? "") === String(p._id)) await ctx.db.patch(p._id, { written_at: Date.now() });
  await askRerun(ctx, p.user_id, p.workspace);
}
