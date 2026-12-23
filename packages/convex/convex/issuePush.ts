// The lease a push of a Kaneo task takes (lib/pushLease, issue-sync.md S13), and
// the fields a push of any task holds back while the task is outside its issue's
// workspace (S5).
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { LEASE_MS, beginPush, endPush, lostStamp, union } from "./lib/pushLease";
import { SENT_KEPT } from "./lib/issueMapping";
import { sourceOf, taskMaySync } from "./lib/issueSyncAccess";
import { MAX_PUSH_RETRIES, pendingFields, retryDelay } from "./lib/pushRetry";
import { commentMayGo, levelIsNews, redactRestricted, sweepRestricted, wroteAfter } from "./lib/issueRestricted";

export { pushStateOf, pushesInOrder } from "./lib/pushLease";

const refs = () => (internal as any).issuePush;

/** The follow-up push the lease was handed to, and the expiry that covers it should it never run. */
export async function handOff(ctx: any, taskId: any, next: { lease: number; fields: string[] }) {
  await ctx.scheduler.runAfter(LEASE_MS, refs().expire, { task_id: taskId, lease: next.lease });
  await ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: taskId, fields: next.fields, lease: next.lease });
}

/**
 * A push found a security level before any read did (`restricted_at`: the time Jira gives the issue's last change). When that is news the task is
 * taken out at once, and nothing it was sending waits for the lift. A level older than the newest read that found none is not news: the task
 * stays as it is, and the answer is false so that the push is asked for again (issue-sync.md S14).
 */
export const levelFound = internalMutation({
  args: { task_id: v.id("tasks"), restricted_at: v.number(), fields: v.optional(v.array(v.string())), comment_id: v.optional(v.id("task_comments")), attempt: v.optional(v.number()), level_n: v.optional(v.number()) },
  handler: async (ctx, args): Promise<boolean> => {
    const task = await ctx.db.get(args.task_id);
    const ext: any = task?.external;
    if (!task || !ext || ext.provider !== "jira") return false;
    if (!ext.restricted && !levelIsNews(ext, args.restricted_at)) {
      const attempt = (args.attempt ?? 0) + 1;
      const again = args.fields?.length ? [internal.issueSync.pushTask, { task_id: task._id, fields: args.fields, since: Date.now() }] : args.comment_id ? [internal.issueSync.pushComment, { comment_id: args.comment_id }] : null;
      if (again && attempt <= MAX_PUSH_RETRIES) await ctx.scheduler.runAfter(retryDelay(undefined, attempt), again[0] as any, { ...again[1], attempt, level_n: args.level_n } as any);
      return false;
    }
    await redactRestricted(ctx, task, args.restricted_at, Date.now());
    if (args.comment_id) await ctx.db.patch(args.comment_id, { external: { provider: "jira", ours: true, not_sent: true } });
    return true;
  },
});

/** A Jira comment whose push found the task restricted, filed elsewhere, or taken out by a level since the comment was written: it stays here, and carries the mark `schedulePushComment` writes (S14). */
export const markNotSent = internalMutation({
  args: { comment_id: v.id("task_comments"), level_n: v.optional(v.number()) },
  handler: async (ctx, args): Promise<void> => {
    const comment = await ctx.db.get(args.comment_id);
    const task = comment && !comment.external ? await ctx.db.get(comment.task_id) : null;
    if (task?.external?.provider === "jira" && ((args.level_n ?? 0) !== (task.external.level_n ?? 0) || !(await commentMayGo(ctx, task)))) await ctx.db.patch(args.comment_id, { external: { provider: "jira", ours: true, not_sent: true } });
  },
});

const sweepValidator = v.object({
  stage: v.union(v.literal("comments"), v.literal("history"), v.literal("events"), v.literal("notifications")),
  cursor: v.optional(v.number()),
  strict: v.optional(v.boolean()),
  before: v.optional(v.record(v.string(), v.boolean())),
  after: v.optional(v.string()),
  page: v.optional(v.number()),
  title: v.optional(v.boolean()),
});

/** A step of the cleaning of a restricted task's copies, past the first (lib/issueRestricted `sweepRestricted`): reads a bounded number of rows and schedules the next. */
export const sweepCopies = internalMutation({
  args: { task_id: v.id("tasks"), sweep: sweepValidator },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (!task) return;
    const next = await sweepRestricted(ctx, task, args.sweep);
    if (next) await ctx.scheduler.runAfter(0, internal.issuePush.sweepCopies, { task_id: args.task_id, sweep: next });
  },
});

/** What a push is about to write, recorded before the write: a write whose answer never comes (a 502, a dropped connection, an action that died after it) is known for ours when Jira shows it. */
export const noteSent = internalMutation({
  args: { task_id: v.id("tasks"), sent: v.record(v.string(), v.string()) },
  // The digests this call added: the ones an earlier write of the same text had noted stay when this write is refused.
  handler: async (ctx, args): Promise<Record<string, string>> => {
    const task = await ctx.db.get(args.task_id);
    if (!task?.external || task.external.restricted) return {};
    const kept: Record<string, string[]> = { ...task.external.sent };
    const added: Record<string, string> = {};
    for (const [field, digest] of Object.entries(args.sent)) {
      if (!kept[field]?.includes(digest)) added[field] = digest;
      kept[field] = [...(kept[field] ?? []).filter((d) => d !== digest), digest].slice(-SENT_KEPT);
    }
    await ctx.db.patch(task._id, { external: { ...task.external, sent: kept } });
    return added;
  },
});

/** What a push wrote that Jira accepted, by digest: it survives a level, and says only that the text is ours (lib/issueRestricted `ownOf`). */
export const noteWrote = internalMutation({
  args: { task_id: v.id("tasks"), own: v.record(v.string(), v.array(v.string())) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (task?.external) await ctx.db.patch(task._id, { external: { ...task.external, wrote_ever: wroteAfter(task.external.wrote_ever, args.own) } });
  },
});

/** A write that Jira refused for good wrote nothing: what `noteSent` recorded of it goes again. */
export const forgetSent = internalMutation({
  args: { task_id: v.id("tasks"), sent: v.record(v.string(), v.string()) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (!task?.external?.sent) return;
    const kept: Record<string, string[]> = {};
    for (const [field, digests] of Object.entries(task.external.sent as Record<string, string[]>)) {
      const left = args.sent[field] === undefined ? digests : digests.filter((d) => d !== args.sent[field]);
      if (left.length) kept[field] = left;
    }
    const { sent: _s, ...external } = task.external;
    await ctx.db.patch(task._id, { external: Object.keys(kept).length ? { ...external, sent: kept } : external });
  },
});

/** Take the task's lease, or leave `fields` queued behind the push that holds it. */
export const begin = internalMutation({
  args: { task_id: v.id("tasks"), fields: v.array(v.string()), claim: v.optional(v.number()), level_n: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    // A restricted task takes no lease, and nor does a push that began before a level took the task out: nothing of it is sent or queued.
    if (!task?.external || task.external.restricted || (args.level_n !== undefined && args.level_n !== (task.external.level_n ?? 0))) return { busy: true as const };
    const began = beginPush(task.external, args.fields, Date.now(), args.claim);
    if (began.busy || !began.granted) await ctx.db.patch(args.task_id, { external: began.external });
    if (began.busy) return { busy: true as const };
    // A holder that dies never lets go: its lease expires, and what it was pushing goes out again then.
    if (!began.granted) await ctx.scheduler.runAfter(LEASE_MS, refs().expire, { task_id: args.task_id, lease: began.lease! });
    return { lease: began.lease!, fields: began.fields! };
  },
});

async function release(ctx: any, taskId: any, lease: number, expired: boolean) {
  const task = await ctx.db.get(taskId);
  const ended = task?.external ? endPush(task.external, lease, Date.now(), expired) : null;
  if (!ended) return;
  await ctx.db.patch(taskId, { external: ended.external });
  if (ended.next) await handOff(ctx, taskId, ended.next);
}

/** Let go of the lease and hand it to the push of what queued behind it. A lease taken over by a later push is left alone. */
export const end = internalMutation({
  args: { task_id: v.id("tasks"), lease: v.number() },
  handler: async (ctx, args) => await release(ctx, args.task_id, args.lease, false),
});

/** The holder is taken to be dead: let go for it, and push its fields again with what queued. */
export const expire = internalMutation({
  args: { task_id: v.id("tasks"), lease: v.number() },
  handler: async (ctx, args) => await release(ctx, args.task_id, args.lease, true),
});

/** Handle a stamp from a push that lost its lease: true when it is one, and nothing more is recorded. */
export async function stampLost(ctx: any, task: any, args: { task_id: any; fields: string[]; built?: { lease?: number; fields?: string[] } }, now: number): Promise<boolean> {
  const lost = lostStamp(task.external, args, now);
  if (!lost) return false;
  await ctx.db.patch(args.task_id, { external: lost.external });
  if (lost.next) await handOff(ctx, args.task_id, lost.next);
  return true;
}

type Run<T> = (ctx: any, args: { task_id: any; fields: string[]; attempt?: number; since?: number; level_n?: number }, info: any, lease: number) => Promise<T>;

/**
 * Run a push under the task's lease. The values are read after the lease is
 * taken, so an edit made before it is in this push and one made after it is
 * queued behind it. The lease is let go on every way out.
 */
export async function pushInOrder<T>(ctx: any, args: { task_id: any; fields: string[]; lease?: number; attempt?: number; since?: number; level_n?: number }, run: Run<T>): Promise<T | { skipped: string }> {
  const slot: { busy?: true; lease: number; fields: string[] } = await ctx.runMutation(refs().begin, { task_id: args.task_id, fields: args.fields, claim: args.lease, level_n: args.level_n });
  if (slot.busy) return { skipped: "queued" };
  try {
    const info = await ctx.runQuery(internal.issueSync.taskPushContext, { task_id: args.task_id });
    return info ? await run(ctx, { task_id: args.task_id, fields: slot.fields, attempt: args.attempt, since: args.since, level_n: args.level_n }, info, slot.lease) : { skipped: "no_external" };
  } finally {
    await ctx.runMutation(refs().end, { task_id: args.task_id, lease: slot.lease });
  }
}

const sendFields = (ctx: any, taskId: any, fields: string[]) => ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: taskId, fields });

/** Keep the names of the fields a push did not send, for when the task is back. One that came back meanwhile is pushed at once. */
export const hold = internalMutation({
  args: { task_id: v.id("tasks"), fields: v.array(v.string()) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (!task?.external || task.external.restricted || args.fields.length === 0) return;
    if (await taskMaySync(ctx, task, await sourceOf(ctx, task))) return void (await sendFields(ctx, task._id, args.fields));
    await ctx.db.patch(task._id, { external: { ...task.external, held_fields: union(task.external.held_fields, args.fields) } });
  },
});

/** These tasks changed workspace (lib/access `tasksMoved`): one that is back where it syncs sends its held fields, as they stand now. */
export const resume = internalMutation({
  args: { task_ids: v.array(v.id("tasks")) },
  handler: async (ctx, args) => {
    for (const id of args.task_ids) {
      const task = await ctx.db.get(id);
      const held = task?.external?.held_fields;
      if (held?.length && (await taskMaySync(ctx, task, await sourceOf(ctx, task)))) await sendFields(ctx, id, held);
    }
  },
});

/** The held fields left once a push of `fields` landed. A task that left again while the push ran keeps them: an edit since is not in it. */
export async function heldAfter(ctx: any, task: any, fields: string[]): Promise<{ held_fields?: string[] }> {
  const held: string[] | undefined = task.external.held_fields;
  if (!held?.length || !(await taskMaySync(ctx, task, await sourceOf(ctx, task)))) return {};
  const left = held.filter((field) => !fields.includes(field));
  return { held_fields: left.length > 0 ? left : undefined };
}

type Retry = { task_id: any; fields: string[]; attempt?: number; since?: number; level_n?: number };

/** Every push that may go carries the fields still held, so one whose resume failed goes with the next edit. */
export const withHeld = <A extends { fields: string[] }>(ext: any, args: A): A => (ext.held_fields?.length ? { ...args, fields: union(args.fields, ext.held_fields) } : args);

/** A retry's fields without the ones a later push has written since the push it repeats gave up (lib/pushRetry). */
export const withPending = <A extends Retry>(ext: any, args: A): A => (args.since === undefined ? args : { ...args, fields: pendingFields(ext, args.fields, args.since) });

/**
 * After a push failed: schedule the same fields again if the provider's adapter says this failure is worth
 * it. The retry is an ordinary push, so it takes the task's lease like any other and writes what the task holds then.
 */
export async function retryPush(ctx: any, adapter: { pushRetry?(error: unknown, retries: number): number | null }, error: unknown, args: Retry): Promise<void> {
  const wait = adapter.pushRetry?.(error, args.attempt ?? 0);
  if (wait == null || args.fields.length === 0) return;
  await ctx.runMutation(refs().noteRetry, { task_id: args.task_id, fields: args.fields });
  await ctx.scheduler.runAfter(wait, internal.issueSync.pushTask, { task_id: args.task_id, fields: args.fields, attempt: (args.attempt ?? 0) + 1, since: Date.now(), level_n: args.level_n });
}

/**
 * The fields of a refused push, pushed again in groups apart (the new ones first, then each held one alone), so that no good one is lost with the one Jira refuses. A group that
 * went through stamps no error, so the note of the one that was refused is stamped again after them.
 */
export async function pushApart(ctx: any, taskId: any, groups: string[][], built: any, run: (info: any, fields: string[]) => Promise<{ error?: string }>): Promise<void> {
  let refused: string | undefined;
  for (const fields of groups) {
    const now: any = fields.length > 0 ? await ctx.runQuery(internal.issueSync.taskPushContext, { task_id: taskId }) : null;
    if (now) refused = (await run(now, fields)).error ?? refused;
  }
  if (refused) await ctx.runMutation(internal.issueSync.stampPushed, { task_id: taskId, fields: [], built, error: refused.slice(0, 500) });
}

/** The fields that wait for a retry (`retry_fields`), by name. */
export const noteRetry = internalMutation({
  args: { task_id: v.id("tasks"), fields: v.array(v.string()) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (task?.external && !task.external.restricted) await ctx.db.patch(task._id, { external: { ...task.external, retry_fields: union(task.external.retry_fields, args.fields) } });
  },
});

/** The retry fields left once a push of `fields` was stamped: a field that was sent no longer waits. */
export const retryAfter = (ext: any, fields: string[]): { retry_fields?: string[] } => {
  const left = (ext.retry_fields ?? []).filter((f: string) => !fields.includes(f));
  return { retry_fields: left.length ? left : undefined };
};
