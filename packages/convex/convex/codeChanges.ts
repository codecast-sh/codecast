// A code change as an object, chg-N (docs/architecture/changes.md CH6, CH13, CH14): its lists, its page, its public link
// and the CLI's verbs. The daily edition's `changes*` modules are another thing. Kept light: every list on screen reads it,
// so nothing here may load the run, decision or deploy modules (what a page needs of them is in lib/codeChangeDetail).
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { LANDED_AS_MAX, type CodeChangeDetail, type CodeChangeRow, type CodeChangeStanding, type ResolvedChange, type SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { changeNoteKindValidator, resolveChangeArgs } from "./codeChangesSchema";
import { mutation, query } from "./functions";
import { canAccessConversation, canAccessTask, resolveSessionConversation, workspaceGrantsAccess } from "./lib/access";
import { getUserOrToken, requireUserOrToken } from "./lib/auth";
import { changeDetail, changesStanding } from "./lib/codeChangeDetail";
import { hiddenSessions, sessionLeftOut } from "./lib/sessionStarts";
import { canReadChange, changeByRef, changeOpen, changeRefusal, changeReserved, changeRow, changesOfTask, requireChange, type CodeChange } from "./lib/codeChangeRead";
import { sharedChange } from "./lib/codeChangeShared";
import { dropByPerson, editWords, resolveChangeCore, setTask } from "./lib/codeChangeWrite";
import { normalizeRepository } from "./lib/gitRefs";
import { changesLandedAs } from "./lib/landedAs";
import { SHARE_TOKEN_SHAPE } from "./lib/shareToken";
import { requireTaskByRef, taskByRef } from "./lib/taskGraph";
import { workspaceOfArgs } from "./lib/workspaceArg";

type Ctx = { db: any; scheduler?: any };
type Reader = Id<"users">;

/** The open changes a list reads, newest first. */
const OPEN_READ = 300;
/** The rows that moved last, whatever their state: what just shipped or closed. An answer of fewer is the whole workspace (web lib/changes/listAnswer). */
const RECENT_READ = 100;
const LINKED_READ = 100;

const listArgs = { workspace: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.optional(v.string()) };
/** Not a reservation (changeReserved), as an index scan asks it, so a page is never spent on rows nobody is shown. */
const listed = (q: any) => q.or(q.neq(q.field("started_at"), undefined), q.eq(q.field("source"), "named"));
type ListArgs = { workspace?: string; team_id?: Id<"teams">; repository?: string };

/** One workspace's changes, newest activity first: every open one and the recent ended. The records alone, so a run's reports never wake a list. */
async function listedChanges(ctx: Ctx, reader: Reader, args: ListArgs): Promise<CodeChange[]> {
  const workspace = args.workspace || args.team_id ? workspaceOfArgs(args) : `user:${reader}`;
  if (!(await workspaceGrantsAccess(ctx, reader, workspace))) return [];
  const [open, recent]: CodeChange[][] = await Promise.all([
    ctx.db.query("code_changes").withIndex("by_workspace_landed", (q: any) => q.eq("workspace", workspace).eq("landed_at", undefined).eq("closed_at", undefined)).order("desc").filter(listed).take(OPEN_READ),
    ctx.db.query("code_changes").withIndex("by_workspace_updated", (q: any) => q.eq("workspace", workspace)).order("desc").filter(listed).take(RECENT_READ),
  ]);
  const repository = args.repository ? normalizeRepository(args.repository) : null;
  const rows = new Map([...open!, ...recent!].map((c) => [String(c._id), c]));
  return [...rows.values()].filter((c) => !changeReserved(c) && (!repository || c.repository === repository)).sort((a, b) => b.updated_at - a.updated_at);
}
const listCore = async (ctx: Ctx, reader: Reader, args: ListArgs): Promise<CodeChangeRow[]> => (await listedChanges(ctx, reader, args)).map(changeRow);

const readable = async (ctx: Ctx, reader: Reader, rows: CodeChange[]): Promise<CodeChangeRow[]> => {
  const out: CodeChangeRow[] = [];
  for (const c of rows) if (!changeReserved(c) && (await canReadChange(ctx, reader, c))) out.push(changeRow(c));
  return out;
};

// ── What the web and the phone read ──────────────────────────────────────────

export const list = query({
  args: listArgs,
  handler: async (ctx, args): Promise<CodeChangeRow[]> => {
    const reader = await getUserOrToken(ctx, undefined);
    return reader ? listCore(ctx, reader, args) : [];
  },
});

/** Where the listed changes stand: each open one's newest run and how far each recent landing got. Apart from `list`, which every window holds: this one is asked by the page that groups them. */
export const standing = query({
  args: listArgs,
  handler: async (ctx, args): Promise<CodeChangeStanding[]> => {
    const reader = await getUserOrToken(ctx, undefined);
    return reader ? changesStanding(ctx, reader, await listedChanges(ctx, reader, args)) : [];
  },
});

/** Past the live list: shipped by when they landed, closed by when a person dropped them. */
export const finished = query({
  args: { ...listArgs, how: v.union(v.literal("shipped"), v.literal("closed")), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const reader = await getUserOrToken(ctx, undefined);
    const workspace = args.workspace || args.team_id ? workspaceOfArgs(args) : reader ? `user:${reader}` : null;
    if (!reader || !workspace || !(await workspaceGrantsAccess(ctx, reader, workspace))) return { page: [] as CodeChangeRow[], isDone: true, continueCursor: "" };
    const repository = args.repository ? normalizeRepository(args.repository) : null;
    const found = args.how === "shipped"
      ? await ctx.db.query("code_changes").withIndex("by_workspace_landed", (q) => q.eq("workspace", workspace).gt("landed_at", 0)).order("desc")
        .filter((q) => (repository ? q.eq(q.field("repository"), repository) : true)).paginate(args.paginationOpts)
      // A landing outranks a Drop, so a change that has both is with the shipped.
      : await ctx.db.query("code_changes").withIndex("by_workspace_landed", (q) => q.eq("workspace", workspace).eq("landed_at", undefined).gt("closed_at", 0)).order("desc")
        .filter((q) => q.and(listed(q), repository ? q.eq(q.field("repository"), repository) : true)).paginate(args.paginationOpts);
    return { page: found.page.filter((c) => !changeReserved(c)).map(changeRow), isDone: found.isDone, continueCursor: found.continueCursor };
  },
});

/** One change whole, each linked row as this reader may see it. Null when it is not there or not theirs. */
export const get = query({
  args: { ref: v.string() },
  handler: async (ctx, args): Promise<CodeChangeDetail | null> => {
    const reader = await getUserOrToken(ctx, undefined);
    const change = reader ? await changeByRef(ctx, args.ref) : null;
    return reader && change && (await canReadChange(ctx, reader, change)) ? changeDetail(ctx, reader, change) : null;
  },
});

/** A task's changes, newest first. */
export const forTask = query({
  args: { task: v.string() },
  handler: async (ctx, args): Promise<CodeChangeRow[]> => {
    const reader = await getUserOrToken(ctx, undefined);
    const task = reader ? await taskByRef(ctx, args.task) : null;
    if (!reader || !task || !(await canAccessTask(ctx, reader, task))) return [];
    return readable(ctx, reader, await changesOfTask(ctx, task._id));
  },
});

/** The changes these commits on main landed as (lib/landedAs), for a deploy or a commit older than the list goes back. */
export const landedAs = query({
  args: { repository: v.string(), shas: v.array(v.string()) },
  handler: async (ctx, args): Promise<CodeChangeRow[]> => {
    const reader = await getUserOrToken(ctx, undefined);
    return reader ? readable(ctx, reader, await changesLandedAs(ctx, args.repository, args.shas.slice(0, LANDED_AS_MAX))) : [];
  },
});

/** The changes a session ships or wrote part of, newest first. */
export const forConversation = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args): Promise<CodeChangeRow[]> => {
    const reader = await getUserOrToken(ctx, undefined);
    const id = reader ? ctx.db.normalizeId("conversations", args.conversation_id) : null;
    const conv = id ? await ctx.db.get(id) : null;
    if (!reader || !conv || !(await canAccessConversation(ctx, reader, conv as any))) return [];
    const ships = await ctx.db.query("code_changes").withIndex("by_writer", (q) => q.eq("writer_conversation_id", conv._id)).order("desc").take(LINKED_READ);
    const wrote = await ctx.db.query("code_change_writers").withIndex("by_conversation", (q) => q.eq("conversation_id", conv._id)).order("desc").take(LINKED_READ);
    const rows = new Map(ships.map((c) => [String(c._id), c]));
    for (const w of wrote) if (!rows.has(String(w.change_id))) { const c = await ctx.db.get(w.change_id); if (c) rows.set(String(c._id), c); }
    return readable(ctx, reader, [...rows.values()].sort((a, b) => b.created_at - a.created_at));
  },
});

/** A change as a stranger with its link reads it (CH14). */
export const getShared = query({
  args: { share_token: v.string() },
  handler: async (ctx, args): Promise<SharedCodeChange | null> => {
    if (!SHARE_TOKEN_SHAPE.test(args.share_token)) return null;
    const change = await ctx.db.query("code_changes").withIndex("by_share_token", (q) => q.eq("share_token", args.share_token)).first();
    return change ? sharedChange(ctx, change) : null;
  },
});

// ── The CLI's verbs ──────────────────────────────────────────────────────────

const token = { api_token: v.string() };
const caller = (ctx: any, args: { api_token: string }): Promise<Id<"users">> => requireUserOrToken(ctx, args.api_token);

/** Find the change a start means, or make it (CH7). */
export const resolveFromCli = mutation({
  args: { ...token, ...resolveChangeArgs },
  handler: async (ctx, { api_token, ...args }): Promise<ResolvedChange> => resolveChangeCore(ctx, await caller(ctx, { api_token }), args),
});

export const listFromCli = query({
  args: { ...token, ...listArgs, task: v.optional(v.string()), mine: v.optional(v.boolean()), open: v.optional(v.boolean()), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<CodeChangeRow[]> => {
    const reader = await caller(ctx, args);
    const repository = args.repository ? normalizeRepository(args.repository) : null;
    const rows = args.task
      ? (await readable(ctx, reader, await changesOfTask(ctx, (await requireTaskByRef(ctx, reader, args.task))._id))).filter((c) => !repository || c.repository === repository)
      : await listCore(ctx, reader, args);
    return rows.filter((c) => (!args.mine || c.user_id === String(reader)) && (!args.open || changeOpen(c))).slice(0, Math.max(1, Math.min(args.limit ?? 50, OPEN_READ)));
  },
});

export const getFromCli = query({
  args: { ...token, change: v.string(), ...hiddenSessions },
  handler: async (ctx, args): Promise<CodeChangeDetail> => {
    const reader = await caller(ctx, args);
    return changeDetail(ctx, reader, await requireChange(ctx, reader, args.change), sessionLeftOut(args));
  },
});

/** A person's own words for it, which nothing automatic replaces. */
export const updateFromCli = mutation({
  args: { ...token, change: v.string(), title: v.optional(v.string()), summary: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CodeChangeRow> => {
    const userId = await caller(ctx, args);
    const change = await requireChange(ctx, userId, args.change);
    return changeRow(await editWords(ctx, change, args));
  },
});

/** Link a change to its task; `null` takes the task off. Its branch and pull request come from its runs and GitHub (CH6). */
export const linkFromCli = mutation({
  args: { ...token, change: v.string(), task: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<CodeChangeRow> => {
    const userId = await caller(ctx, args);
    const change = await requireChange(ctx, userId, args.change);
    return changeRow(await setTask(ctx, change, args.task ? await requireTaskByRef(ctx, userId, args.task) : null));
  },
});

/** Drop a change that has not landed (CH12). Its pull request, when it has one open, is the caller's to close. */
export const dropFromCli = mutation({
  args: { ...token, change: v.string(), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await caller(ctx, args);
    return dropByPerson(ctx, userId, await requireChange(ctx, userId, args.change), args.note);
  },
});

/** Say something on a change: a run's note, a session's or a person's. Its task gets a copy of what its followers hear (CH11), or with `to_owner` one for the run's owner alone; `on_task` says that it did. */
export const noteFromCli = mutation({
  args: { ...token, change: v.string(), kind: v.optional(changeNoteKindValidator), text: v.string(), conversation_id: v.optional(v.string()), run_id: v.optional(v.string()), to_owner: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ note_id: string; short_id: string; on_task: boolean }> => {
    const userId = await caller(ctx, args);
    const change = await requireChange(ctx, userId, args.change);
    const runId = args.run_id ? ctx.db.normalizeId("workflow_runs", args.run_id) : null;
    const run = runId ? await ctx.db.get(runId) : null;
    if (args.run_id && String(run?.change_id ?? "") !== String(change._id)) throw changeRefusal("INVALID", `That run is not one of ${change.short_id}`);
    const conv = args.conversation_id ? await resolveSessionConversation(ctx, userId, args.conversation_id) : null;
    const said: { note_id: string; on_task: boolean } = await ctx.runMutation(internal.codeChangesSweep.sayNote, {
      change_id: change._id, user_id: userId, kind: args.kind ?? "note", text: args.text, to_owner: args.to_owner, ...(run ? { run_id: run._id } : {}), ...(conv ? { conversation_id: conv._id } : {}),
    });
    return { ...said, short_id: change.short_id };
  },
});

/** The machine that landed a wider change says a smaller one's files are all on main in it, so that one landed too, with the wider one's commit (CH9). Only the person whose checkout's change the wider one is says so. */
export const replacedFromCli = mutation({
  args: { ...token, change: v.string(), by: v.string() },
  handler: async (ctx, args): Promise<{ short_id: string; landed: boolean }> => {
    const userId = await caller(ctx, args);
    const change = await requireChange(ctx, userId, args.change);
    const by = await requireChange(ctx, userId, args.by);
    if (by.source !== "checkout" || String(by.user_id) !== String(userId)) throw changeRefusal("FORBIDDEN", `${by.short_id} is not a change of your own checkout`);
    if (by.workspace !== change.workspace || by.repository !== change.repository) throw changeRefusal("INVALID", `${by.short_id} is not in the same repository and workspace as ${change.short_id}`);
    const landed: boolean = await ctx.runMutation(internal.codeChangesSweep.landedWith, { change_id: change._id, by: by._id });
    return { short_id: change.short_id, landed };
  },
});
