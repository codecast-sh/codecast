// The codecast side of the hosted assistant's tools (plan pl-840, build spec
// docs/architecture/hosted-assistant.md): tasks, docs, routines and the
// person's memory, as internal functions the turn action calls for the
// conversation's owner. Each one runs the same path the web runs for that
// person (tasks.createTaskAs / updateTaskAs, docs.createDocAs / updateDocAs,
// agentTasks.insertTask / applyCancel), so access, history and the plan's
// routine limits apply exactly as they do anywhere else.
//
// The assistant works in the person's own workspace only: it lists, reads
// and changes rows whose access key is `user:<owner>`, never a team's. A team
// row is invisible here even when the person could open it on the web, so
// nothing a teammate wrote reaches a hosted turn through these tools.
//
// No module here imports the harness; the tool definitions live beside it
// (codecast.ts) and call these through ctx.runQuery / ctx.runMutation.
import { v } from "convex/values";
import { HOSTED_AGENT_TYPE, ROUTINE_SHOWS_UP } from "@codecast/shared/contracts/assistant";
import { isActiveTask, isAssistantTask, isOnHumanBoard, isTerminalTaskStatus, TASK_PRIORITIES, TASK_STATUS_CATEGORIES } from "@codecast/shared/tasks";
import { internalMutation, internalQuery } from "../../functions";
import type { Doc, Id } from "../../_generated/dataModel";
import { scopedFetch } from "../../data";
import { resolveWorkspaceKey, workspaceKey } from "../../lib/access";
import { createTaskAs, updateTaskAs } from "../../tasks";
import { createDocAs, ownDocsBySourceFile, updateDocAs } from "../../docs";
import { docLiveState, docRevision } from "../../lib/docBody";

// The name a refused write gives for the assistant's own body writes.
const ASSISTANT_WRITER = { name: "Your assistant" };
import { applyCancel, logVerb } from "../../agentTasks";
import { insertTask } from "../../lib/triggerInsert";
import { hostedOwnerRefusal } from "../routines";
import { hostedHomeStamp } from "../../lib/agentTaskRows";
import { cadenceOf, firstCadenceRun, plainCadence } from "@platform/assistant/cadence";
import { firstRunWords } from "@platform/assistant/rules";

type Ctx = { db: any };

/** The title of the one doc per person that holds what the assistant remembers. */
export const MEMORY_DOC_TITLE = "What I know about you";
/** The most the memory doc holds; past it, remember asks the person to tidy it. */
export const MEMORY_MAX_CHARS = 20_000;
/** How much of one doc a read returns. */
export const DOC_READ_MAX_CHARS = 20_000;

const memoryKey = (userId: Id<"users">) => `assistant-memory:${userId}`;

async function inPersonalWorkspace(ctx: Ctx, userId: Id<"users">, row: any): Promise<boolean> {
  return (await resolveWorkspaceKey(ctx, row)) === workspaceKey({ type: "personal", userId });
}

type PublicCopy = { reason: string; changeIn: string };
const BY_LINK = "codecast on the web";

/** Why a change to this task or doc would reach someone other than the
 *  person, or null when only the person sees it. A task synced with a GitHub
 *  or Linear issue pushes every change to that issue (lib/taskWrite.patchTask).
 *  A row shared by link shows its latest text to anyone holding the link, and
 *  so does a parent's link: a shared plan shows its body doc and every task it
 *  lists (plans.getShared), and a shared project every task in it
 *  (publicShare.getSharedProject). The tools that change rows without asking
 *  refuse such a row, so text read from mail or the web never leaves through
 *  them. */
export async function publicCopy(ctx: Ctx, table: "tasks" | "docs", row: Doc<"tasks"> | Doc<"docs">): Promise<PublicCopy | null> {
  if (table === "tasks") {
    const external = (row as Doc<"tasks">).external;
    if (external) {
      const provider = ({ github: "GitHub", linear: "Linear", kaneo: "Kaneo" } as const)[external.provider];
      return { reason: `is linked to the ${provider} issue ${external.identifier}, so a change here would post to that issue`, changeIn: provider };
    }
  }
  if (row.share_token) return { reason: "is shared by link, so anyone with the link would see a change made here", changeIn: BY_LINK };
  const parent = await sharedParent(ctx, table, row);
  if (parent) return { reason: `is in ${parent}, which is shared by link, so anyone with that link would see a change made here`, changeIn: BY_LINK };
  return null;
}

/** The plan or project whose share link shows this row, named for the
 *  person, or null. A plan's task list (task_ids) is not always mirrored in
 *  task.plan_id, so a task is checked against the owner's shared plans too. */
async function sharedParent(ctx: Ctx, table: "tasks" | "docs", row: Doc<"tasks"> | Doc<"docs">): Promise<string | null> {
  const own: Doc<"plans"> | null = row.plan_id ? await ctx.db.get(row.plan_id) : null;
  const plans: Doc<"plans">[] = own ? [own] : [];
  if (table === "docs") {
    plans.push(...(await ctx.db.query("plans").withIndex("by_doc_id", (q: any) => q.eq("doc_id", row._id)).collect()));
  } else {
    const projectId = (row as Doc<"tasks">).project_id;
    const project: Doc<"projects"> | null = projectId ? await ctx.db.get(projectId) : null;
    if (project?.share_token) return `project ${project.short_id ?? `"${project.title}"`}`;
    const shared: Doc<"plans">[] = await ctx.db
      .query("plans")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", row.user_id))
      .filter((q: any) => q.neq(q.field("share_token"), undefined))
      .collect();
    plans.push(...shared.filter((p) => (p.task_ids ?? []).some((id) => String(id) === String(row._id))));
  }
  const plan = plans.find((p) => p.share_token);
  return plan ? `plan ${plan.short_id}` : null;
}

const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : undefined);
const clip = (text: string | undefined, max: number) =>
  !text ? undefined : text.length > max ? `${text.slice(0, max)}…` : text;

// ── Tasks ───────────────────────────────────────────────────────────────────

/** open: not finished. done: finished, done or dropped. all: both. */
export const TASK_LIST_FILTERS = ["open", "done", "all"] as const;

export const listTasks = internalQuery({
  args: {
    user_id: v.id("users"),
    filter: v.optional(v.union(...TASK_LIST_FILTERS.map((f) => v.literal(f)))),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.max(1, Math.min(args.limit ?? 50, 200));
    // The most recently changed rows, so an old open task that moved lately
    // is not cut off by newer ones, and only the rows the person's own board
    // shows: no mined suggestions, no unpromoted insights. Of those, only the
    // To-dos page's rows (isAssistantTask), so a coding agent's task never
    // reads as one of the person's to-dos.
    const { records } = await scopedFetch(ctx, "tasks", { userId: args.user_id, workspace: "personal", limit: 500, updatedSince: 0 });
    const filter = args.filter ?? "open";
    const madeIn = new Map<string, string | null>();
    for (const t of records) {
      const from = t.created_from_conversation as Id<"conversations"> | undefined;
      if (from && !madeIn.has(from)) madeIn.set(from, (await ctx.db.get(from))?.agent_type ?? null);
    }
    return records
      .filter((t) => isActiveTask(t) && isOnHumanBoard(t))
      .filter((t) => isAssistantTask({ ...t, source_agent_type: t.created_from_conversation ? madeIn.get(t.created_from_conversation as string) : null }))
      .filter((t) => filter === "all" || isTerminalTaskStatus(t.status) === (filter === "done"))
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
      .slice(0, limit)
      .map((t) => ({
        id: t.short_id as string,
        title: t.title as string,
        status: t.status as string,
        priority: t.priority as string,
        ...(t.description ? { description: clip(t.description, 400) } : {}),
        updated: iso(t.updated_at),
      }));
  },
});

const taskPriority = v.union(...TASK_PRIORITIES.map((p) => v.literal(p)));
const taskStatus = v.union(...TASK_STATUS_CATEGORIES.map((s) => v.literal(s)));

export const createTask = internalMutation({
  args: {
    user_id: v.id("users"),
    title: v.string(),
    description: v.optional(v.string()),
    priority: v.optional(taskPriority),
    /** The conversation that asked for it, so the to-do links back there. */
    conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const { user_id, conversation_id, ...fields } = args;
    const created = await createTaskAs(ctx, user_id, { ...fields, workspace: "personal" });
    if (conversation_id) await ctx.db.patch(created.id as Id<"tasks">, { created_from_conversation: conversation_id });
    return { id: created.short_id as string };
  },
});

async function personalTask(ctx: Ctx, userId: Id<"users">, shortId: string): Promise<Doc<"tasks">> {
  const task = await ctx.db
    .query("tasks")
    .withIndex("by_short_id", (q: any) => q.eq("short_id", shortId))
    .first();
  if (!task || !(await inPersonalWorkspace(ctx, userId, task))) throw new Error(`No task ${shortId} in your own list`);
  return task;
}

export const updateTask = internalMutation({
  args: {
    user_id: v.id("users"),
    id: v.string(),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(taskStatus),
    priority: v.optional(taskPriority),
  },
  handler: async (ctx, args) => {
    const { user_id, id, ...fields } = args;
    const task = await personalTask(ctx, user_id, id);
    const shown = await publicCopy(ctx, "tasks", task);
    if (shown) throw new Error(`Task ${id} ${shown.reason}. Change it in ${shown.changeIn}.`);
    await updateTaskAs(ctx, user_id, { short_id: id, ...fields });
    const after = await personalTask(ctx, user_id, id);
    return { id, title: after.title, status: after.status, priority: after.priority };
  },
});

// ── Docs ────────────────────────────────────────────────────────────────────

async function personalDoc(ctx: Ctx, userId: Id<"users">, id: string): Promise<Doc<"docs"> | null> {
  const docId = ctx.db.normalizeId("docs", id);
  const doc = docId ? await ctx.db.get(docId) : null;
  if (!doc || doc.archived_at || !(await inPersonalWorkspace(ctx, userId, doc))) return null;
  return doc;
}

/** One doc by id, or the person's docs whose titles match `query`, the best
 *  match read in full. */
export const readDoc = internalQuery({
  args: { user_id: v.id("users"), id: v.optional(v.string()), query: v.optional(v.string()) },
  handler: async (ctx, args) => {
    let doc: Doc<"docs"> | null = null;
    let others: { id: string; title: string }[] = [];
    if (args.id) {
      doc = await personalDoc(ctx, args.user_id, args.id);
      if (!doc) throw new Error("No doc with that id in your own docs");
    } else {
      const query = args.query?.trim();
      if (!query) throw new Error("Give a doc id or words from its title");
      const hits = await ctx.db
        .query("docs")
        .withSearchIndex("search_docs_v2", (q: any) => q.search("title", query).eq("user_id", args.user_id))
        .take(10);
      const mine: Doc<"docs">[] = [];
      for (const hit of hits) if (!hit.archived_at && (await inPersonalWorkspace(ctx, args.user_id, hit))) mine.push(hit);
      if (mine.length === 0) return { found: false as const };
      [doc] = mine;
      others = mine.slice(1, 6).map((d) => ({ id: String(d._id), title: d.title }));
    }
    const content = doc!.content ?? "";
    return {
      found: true as const,
      id: String(doc!._id),
      revision: docRevision(content, (await docLiveState(ctx, doc!._id)).version),
      title: doc!.title,
      updated: iso(doc!.updated_at),
      content: content.slice(0, DOC_READ_MAX_CHARS),
      truncated: content.length > DOC_READ_MAX_CHARS,
      others,
    };
  },
});

/** Create a doc in the person's own workspace, or change one there:
 *  replace its body, or append to it. */
export const writeDoc = internalMutation({
  args: {
    user_id: v.id("users"),
    id: v.optional(v.string()),
    title: v.optional(v.string()),
    content: v.string(),
    append: v.optional(v.boolean()),
    // The revision read_doc handed out for this doc in this run, when it did.
    base: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.id) {
      const title = args.title?.trim();
      if (!title) throw new Error("A new doc needs a title");
      const { id } = await createDocAs(ctx, args.user_id, { title, content: args.content, workspace: "personal" });
      return { id: String(id), created: true };
    }
    const doc = await personalDoc(ctx, args.user_id, args.id);
    if (!doc) throw new Error("No doc with that id in your own docs");
    // Appending runs without asking; replacing goes through the gate, where
    // the person sees the new text before it lands. The memory doc takes new
    // lines only through remember, whose gate asks once outside content is in
    // front of the model, so an email or page cannot add to it here.
    if (args.append && doc.source_file === memoryKey(args.user_id)) {
      throw new Error(`Add to "${MEMORY_DOC_TITLE}" with remember, one fact at a time.`);
    }
    const shown = args.append ? await publicCopy(ctx, "docs", doc) : null;
    if (shown) throw new Error(`Doc "${doc.title}" ${shown.reason}. Use replace_doc, which shows the person the new text first.`);
    // read_doc shows only the first DOC_READ_MAX_CHARS, so a whole rewrite
    // of a longer doc would drop the part it never saw.
    if (!args.append && (doc.content ?? "").length > DOC_READ_MAX_CHARS) {
      throw new Error(`Doc "${doc.title}" is longer than read_doc shows, so rewriting it whole would lose its end. Ask the person to edit it, or add to it with write_doc.`);
    }
    const content = args.append ? `${(doc.content ?? "").trimEnd()}\n\n${args.content}` : args.content;
    await updateDocAs(ctx, args.user_id, { id: doc._id, content, ...(args.title?.trim() ? { title: args.title.trim() } : {}) }, {
      writer: ASSISTANT_WRITER, base: args.append ? undefined : args.base, requireBase: !args.append, reread: "read it again with read_doc",
    });
    return { id: String(doc._id), created: false };
  },
});

// ── Memory: one doc per person ──────────────────────────────────────────────

/** The person's live memory doc: their newest one not archived. Archiving it
 *  is how the person makes the assistant forget, so an archived one is gone:
 *  recall finds nothing and the next remember starts a fresh doc. */
async function memoryDoc(ctx: Ctx, userId: Id<"users">): Promise<Doc<"docs"> | null> {
  return await ownDocsBySourceFile(ctx, userId, memoryKey(userId))
    .filter((q: any) => q.eq(q.field("archived_at"), undefined))
    .first();
}

export const recall = internalQuery({
  args: { user_id: v.id("users") },
  handler: async (ctx, args) => {
    const doc = await memoryDoc(ctx, args.user_id);
    return { doc_id: doc ? String(doc._id) : undefined, content: doc?.content ?? "" };
  },
});

/** Add one fact to the person's memory doc, creating the doc the first time.
 *  The doc is an ordinary personal doc, so the person reads and edits it
 *  like any other. */
export const remember = internalMutation({
  args: { user_id: v.id("users"), fact: v.string() },
  handler: async (ctx, args) => {
    const fact = args.fact.replace(/\s+/g, " ").trim();
    if (!fact) throw new Error("Nothing to remember");
    const line = `- ${fact}`;
    const doc = await memoryDoc(ctx, args.user_id);
    if (!doc) {
      const { id } = await createDocAs(ctx, args.user_id, { title: MEMORY_DOC_TITLE, content: line, workspace: "personal" });
      await ctx.db.patch(id, { source_file: memoryKey(args.user_id), source: "agent" });
      return { doc_id: String(id) };
    }
    const shown = await publicCopy(ctx, "docs", doc);
    if (shown) throw new Error(`"${MEMORY_DOC_TITLE}" ${shown.reason}. Ask the person to stop sharing it before adding more.`);
    const content = `${(doc.content ?? "").trimEnd()}\n${line}`;
    if (content.length > MEMORY_MAX_CHARS) {
      throw new Error(`"${MEMORY_DOC_TITLE}" is full. Ask the person to tidy it before adding more.`);
    }
    await updateDocAs(ctx, args.user_id, { id: doc._id, content }, { writer: ASSISTANT_WRITER, reread: "try again in a moment" });
    return { doc_id: String(doc._id) };
  },
});

// ── Routines: triggers bound to this conversation ───────────────────────────

/** Refuses a routine anywhere but the person's own assistant conversation,
 *  by routines.ts's one definition of a hosted home and of who may anchor a
 *  routine on it. */
async function hostedHome(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">) {
  if (!(await hostedHomeStamp(ctx, conversationId)) || (await hostedOwnerRefusal(ctx, userId, [conversationId]))) {
    throw new Error("Routines can only be set on your own assistant conversation");
  }
}

const routineView = (task: Doc<"agent_tasks">) => ({
  id: task.short_id ?? String(task._id),
  title: task.display_title ?? task.title,
  status: task.status,
  schedule: task.schedule_type,
  ...(task.cadence ? { repeats: plainCadence(task.cadence) } : task.interval_ms ? { every_hours: Math.round((task.interval_ms / 3_600_000) * 100) / 100 } : {}),
  ...(task.run_at && task.status === "scheduled" ? { next_run: iso(task.run_at) } : {}),
  ...(task.last_run_at ? { last_run: iso(task.last_run_at) } : {}),
});

export const scheduleRoutine = internalMutation({
  args: {
    user_id: v.id("users"),
    conversation_id: v.id("conversations"),
    title: v.optional(v.string()),
    prompt: v.string(),
    /** The first run, or, for a routine on weekdays, `minutes` past midnight
     *  on the person's clock and an optional date to start from: the first
     *  listed day is then found here, in their zone. */
    run_at: v.optional(v.number()),
    minutes: v.optional(v.number()),
    starts_on: v.optional(v.string()),
    interval_ms: v.optional(v.number()),
    weekdays: v.optional(v.array(v.number())),
    /** What it does, written to the person; shown as the routine's description. */
    summary: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await hostedHome(ctx, args.user_id, args.conversation_id);
    const prompt = args.prompt.trim();
    if (!prompt) throw new Error("A routine needs something to do");
    const timezone = (await ctx.db.get(args.user_id))?.timezone;
    const run_at = args.minutes !== undefined && args.weekdays?.length
      ? firstCadenceRun(cadenceOf(args.minutes, timezone, args.weekdays), Date.now(), args.starts_on)
      : args.run_at;
    if (run_at === undefined) throw new Error("A routine needs its first run, or its days and time");
    const created = await insertTask(ctx, args.user_id, {
      title: args.title?.trim() || prompt.slice(0, 60),
      prompt,
      originating_conversation_id: String(args.conversation_id),
      created_by_conversation_id: String(args.conversation_id),
      agent_type: HOSTED_AGENT_TYPE,
      // Any interval at all makes it recurring, so one too short to keep (or
      // rounded to 0) is refused by the plan rule rather than run once.
      schedule_type: args.interval_ms !== undefined ? "recurring" : "once",
      run_at,
      interval_ms: args.interval_ms,
      weekdays: args.weekdays,
      ...(args.summary?.trim() ? { display_summary: args.summary.trim() } : {}),
    });
    const row = (await ctx.db.get(created.id as Id<"agent_tasks">)) as Doc<"agent_tasks">;
    // When it first runs and where it arrives, worded here once, so the
    // reply says what the card and Routines say instead of its own paraphrase.
    return {
      ...routineView(row),
      ...(row.run_at ? { first_run: firstRunWords(row.run_at, timezone) } : {}),
      shows_up: ROUTINE_SHOWS_UP,
    };
  },
});

async function routinesOf(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">): Promise<Doc<"agent_tasks">[]> {
  const rows: Doc<"agent_tasks">[] = await ctx.db
    .query("agent_tasks")
    .withIndex("by_originating_conversation", (q: any) => q.eq("originating_conversation_id", conversationId))
    .collect();
  return rows.filter((t) => String(t.user_id) === String(userId));
}

export const listRoutines = internalQuery({
  args: { user_id: v.id("users"), conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const rows = await routinesOf(ctx, args.user_id, args.conversation_id);
    return rows
      .filter((t) => t.status === "scheduled" || t.status === "running" || t.status === "paused")
      .sort((a, b) => (a.run_at ?? Infinity) - (b.run_at ?? Infinity))
      .map(routineView);
  },
});

export const cancelRoutine = internalMutation({
  args: { user_id: v.id("users"), conversation_id: v.id("conversations"), id: v.string() },
  handler: async (ctx, args) => {
    const rows = await routinesOf(ctx, args.user_id, args.conversation_id);
    const task = rows.find((t) => t.short_id === args.id || String(t._id) === args.id);
    if (!task) throw new Error(`No routine ${args.id} on this conversation`);
    const cancelled = await logVerb(ctx, task, { userId: args.user_id, source: "web" }, applyCancel);
    return { id: args.id, cancelled };
  },
});
