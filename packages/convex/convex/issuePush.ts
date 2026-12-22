// The lease a push of a Kaneo task takes (lib/pushLease, issue-sync.md S13), and
// the fields a push of any task holds back while the task is outside its issue's
// workspace (S5).
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { LEASE_MS, beginPush, endPush, lostStamp, union } from "./lib/pushLease";
import { sourceOf, taskMaySync } from "./lib/issueSyncAccess";
import { pendingFields } from "./lib/pushRetry";

export { pushStateOf, pushesInOrder } from "./lib/pushLease";

const refs = () => (internal as any).issuePush;

/** The follow-up push the lease was handed to, and the expiry that covers it should it never run. */
async function handOff(ctx: any, taskId: any, next: { lease: number; fields: string[] }) {
  await ctx.scheduler.runAfter(LEASE_MS, refs().expire, { task_id: taskId, lease: next.lease });
  await ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: taskId, fields: next.fields, lease: next.lease });
}

/** Take the task's lease, or leave `fields` queued behind the push that holds it. */
export const begin = internalMutation({
  args: { task_id: v.id("tasks"), fields: v.array(v.string()), claim: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task_id);
    if (!task?.external) return { busy: true as const };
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

type Run<T> = (ctx: any, args: { task_id: any; fields: string[]; attempt?: number; since?: number }, info: any, lease: number) => Promise<T>;

/**
 * Run a push under the task's lease. The values are read after the lease is
 * taken, so an edit made before it is in this push and one made after it is
 * queued behind it. The lease is let go on every way out.
 */
export async function pushInOrder<T>(ctx: any, args: { task_id: any; fields: string[]; lease?: number; attempt?: number; since?: number }, run: Run<T>): Promise<T | { skipped: string }> {
  const slot: { busy?: true; lease: number; fields: string[] } = await ctx.runMutation(refs().begin, { task_id: args.task_id, fields: args.fields, claim: args.lease });
  if (slot.busy) return { skipped: "queued" };
  try {
    const info = await ctx.runQuery(internal.issueSync.taskPushContext, { task_id: args.task_id });
    return info ? await run(ctx, { task_id: args.task_id, fields: slot.fields, attempt: args.attempt, since: args.since }, info, slot.lease) : { skipped: "no_external" };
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
    if (!task?.external || args.fields.length === 0) return;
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

type Retry = { task_id: any; fields: string[]; attempt?: number; since?: number };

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
  if (wait != null) await ctx.scheduler.runAfter(wait, internal.issueSync.pushTask, { task_id: args.task_id, fields: args.fields, attempt: (args.attempt ?? 0) + 1, since: Date.now() });
}
