// Mark all as read on an account with thousands of unread notifications
// (ct-119845). The bell's "Mark all as read" and /notifications both call
// notifications.markAllAsRead, which collected every unread row and patched
// each in one transaction: past Convex's 4096-read limit the whole mutation
// failed, nothing was marked read, and the toast quoted the server's
// pagination advice. Run here under Convex's real per-function limits.
//
// On Convex a patch reads the row it changes, and that read counts toward the
// 4096 limit, so 5000 patches fail even with one query. convex-test counts a
// patch's bytes but not its read, so below each patch, replace and delete first
// gets its row through the same syscall a ctx.db.get uses: one read per write,
// as the deployment counts it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const api = anyApi as any;
const UNREAD = 5_000;
const BATCH = 1_000;

let restore: (() => void) | null = null;
function countWritesAsReads() {
  const G: any = (globalThis as any).Convex;
  const desc = Object.getOwnPropertyDescriptor(G, "asyncSyscall")!;
  Object.defineProperty(G, "asyncSyscall", {
    configurable: true,
    get() {
      const real = desc.get!.call(G);
      return async (op: string, json: string) => {
        if (op === "1.0/shallowMerge" || op === "1.0/replace" || op === "1.0/remove") {
          const { table, id } = JSON.parse(json);
          await real("1.0/get", JSON.stringify({ table, id }));
        }
        return real(op, json);
      };
    },
  });
  restore = () => Object.defineProperty(G, "asyncSyscall", desc);
}

const worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  restore?.();
  restore = null;
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  }
});

test("mark all as read clears thousands of unread notifications", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  worlds.push(t);
  const user = await t.run((ctx) => ctx.db.insert("users", { name: "Busy" } as any));
  for (let start = 0; start < UNREAD; start += BATCH) {
    await t.run(async (ctx) => {
      for (let i = start; i < start + BATCH; i++) {
        await ctx.db.insert("notifications", {
          recipient_user_id: user, type: "session_idle", message: `Session ${i} is waiting`, read: false, created_at: i,
        } as any);
      }
    });
  }

  countWritesAsReads();
  // The click itself must go through: a refusal here becomes an error toast.
  await t.withIdentity({ subject: `${user}|session` }).mutation(api.notifications.markAllAsRead, {});
  // Whatever the mutation hands to follow-up work finishes, and then nothing is unread.
  // convex-test fires scheduled work on real timers, so wait for the queue to drain.
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 10));
    await t.finishInProgressScheduledFunctions();
    const open = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.state.kind === "pending" || j.state.kind === "inProgress").length);
    if (open === 0) break;
  }

  const unread = await t.run(async (ctx) => {
    let n = 0;
    for await (const _ of ctx.db.query("notifications").withIndex("by_recipient_read", (q) => q.eq("recipient_user_id", user).eq("read", false))) n++;
    return n;
  });
  expect(unread).toBe(0);
});

async function seedUnread(t: ReturnType<typeof convexTest>, name: string, count: number) {
  const user = await t.run((ctx) => ctx.db.insert("users", { name } as any));
  for (let start = 0; start < count; start += BATCH) {
    await t.run(async (ctx) => {
      for (let i = start; i < Math.min(count, start + BATCH); i++) {
        await ctx.db.insert("notifications", {
          recipient_user_id: user, type: "session_idle", message: `Session ${i} is waiting`, read: false, created_at: i,
        } as any);
      }
    });
  }
  return user;
}

async function drainScheduled(t: ReturnType<typeof convexTest>) {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 10));
    await t.finishInProgressScheduledFunctions();
    const open = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.state.kind === "pending" || j.state.kind === "inProgress").length);
    if (open === 0) return;
  }
}

const unreadOf = (t: ReturnType<typeof convexTest>, user: any) => t.run(async (ctx) =>
  (await ctx.db.query("notifications").withIndex("by_recipient_read", (q) => q.eq("recipient_user_id", user).eq("read", false)).collect()).length);

const pendingContinuations = (t: ReturnType<typeof convexTest>) => t.run(async (ctx) =>
  (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j) => j.state.kind === "pending" && j.name.includes("markAllAsReadContinue")).length);

test("the bell's dispatch clears a backlog, leaves another person's alone, and the badge reads 0", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  worlds.push(t);
  const busy = await seedUnread(t, "Busy", UNREAD);
  const other = await seedUnread(t, "Other", 30);

  countWritesAsReads();
  const asBusy = t.withIdentity({ subject: `${busy}|session` });
  await asBusy.mutation(api.dispatch.dispatch, { action: "markAllNotificationsRead", args: [] });
  await drainScheduled(t);

  expect(await unreadOf(t, busy)).toBe(0);
  expect(await unreadOf(t, other)).toBe(30);
  // What the bell and the phone's tab read back from the server, past the 50 the list returns.
  expect(await asBusy.query(api.notifications.getUnreadCount, {})).toBe(0);
  const listed = await asBusy.query(api.notifications.list, {});
  expect(listed.length).toBe(50);
  expect(listed.filter((n: any) => !n.read).length).toBe(0);
});

test("a small account is cleared within the one call, and a second call changes nothing", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  worlds.push(t);
  const user = await seedUnread(t, "Small", 5);
  const asUser = t.withIdentity({ subject: `${user}|session` });

  await asUser.mutation(api.notifications.markAllAsRead, {});
  expect(await unreadOf(t, user)).toBe(0);
  expect(await pendingContinuations(t)).toBe(0);

  await asUser.mutation(api.notifications.markAllAsRead, {});
  expect(await unreadOf(t, user)).toBe(0);
  expect(await pendingContinuations(t)).toBe(0);
});

const newestUnread = (t: ReturnType<typeof convexTest>, user: any, count: number) => t.run(async (ctx) =>
  (await ctx.db.query("notifications").withIndex("by_recipient_read", (q) => q.eq("recipient_user_id", user).eq("read", false)).order("desc").take(count))
    .map((n) => n._id));

test("closing the bell marks the lines it listed and leaves the backlog unread; the button then clears it", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  worlds.push(t);
  const busy = await seedUnread(t, "Busy", UNREAD);
  const seen = await newestUnread(t, busy, 20);

  countWritesAsReads();
  const asBusy = t.withIdentity({ subject: `${busy}|session` });
  await asBusy.mutation(api.dispatch.dispatch, { action: "markNotificationsRead", args: [seen] });
  await drainScheduled(t);
  expect(await unreadOf(t, busy)).toBe(UNREAD - 20);
  const listed = await asBusy.query(api.notifications.list, {});
  expect(listed.filter((n: any) => n.read).map((n: any) => n._id)).toEqual(seen);

  await asBusy.mutation(api.dispatch.dispatch, { action: "markAllNotificationsRead", args: [] });
  await drainScheduled(t);
  expect(await unreadOf(t, busy)).toBe(0);
});

test("a long list of seen lines finishes in follow-ups, and passes over a deleted row and another person's", async () => {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  worlds.push(t);
  const user = await seedUnread(t, "Reader", 1_000);
  const other = await seedUnread(t, "Other", 1);
  const [theirs] = await newestUnread(t, other, 1);
  const seen = await newestUnread(t, user, 501);
  await t.run((ctx) => ctx.db.delete(seen[0]));

  countWritesAsReads();
  await t.withIdentity({ subject: `${user}|session` }).mutation(api.notifications.markManyAsRead, { notificationIds: [theirs, ...seen] });
  await drainScheduled(t);
  expect(await unreadOf(t, user)).toBe(499);
  expect(await unreadOf(t, other)).toBe(1);
  await expect(t.mutation(api.notifications.markManyAsRead, { notificationIds: seen })).rejects.toThrow("Not authenticated");
});
