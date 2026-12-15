// Mark all as read on an account with thousands of unread notifications
// (ct-112026). The bell's "Mark all as read" and /notifications both call
// notifications.markAllAsRead, which collected every unread row and patched
// each in one transaction: past Convex's 4096-read limit the whole mutation
// failed, nothing was marked read, and the person got a toast quoting the
// server's pagination advice. Run here under Convex's real per-function limits.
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
  // The click itself must go through: a refusal here is the toast the person saw.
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
