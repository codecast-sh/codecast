// The target device backfill (ct-119399): an undelivered message stamped for a
// machine its session has left is pointed at the session's own. Dry by default,
// `since` spares older rows, and a second run finds nothing.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import { DELIVERABLE_LATER } from "./lib/queueWait";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

test("only undelivered rows on a machine the session left are restamped, once", async () => {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    const conv = (owner_device_id?: string) => ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 0, status: "active", ...(owner_device_id ? { owner_device_id } : {}) } as any);
    const moved = await conv("laptop");
    const unowned = await conv();
    const row = (conversation_id: any, target_device_id: string | undefined, status: string, created_at: number) =>
      ctx.db.insert("pending_messages", { conversation_id, from_user_id: user, owner_user_id: user, content: "go", status, created_at, retry_count: 0, ...(target_device_id ? { target_device_id } : {}) } as any);
    return {
      moved,
      old: await row(moved, "old-mac", "pending", 10),
      stranded: await row(moved, "old-mac", "pending", 100),
      right: await row(moved, "laptop", "pending", 100),
      held: await row(moved, "old-mac", "held", 100),
      released: await row(unowned, "old-mac", "failed", 100),
      givenUp: await row(moved, "old-mac", "undeliverable", 100),
      delivered: await row(moved, "old-mac", "delivered", 100),
    };
  });
  const run = (args: Record<string, unknown> = {}) => t.mutation((internal as any).targetDeviceBackfill.run, args);
  const target = (id: any) => t.run(async (ctx) => ((await ctx.db.get(id)) as any).target_device_id);

  expect(await run()).toMatchObject({ dryRun: true, status: "pending", scanned: 3, stale: 2, oldest: 10, sessions: [String(ids.moved)], done: true, next: "held" });
  expect(await target(ids.stranded)).toBe("old-mac");
  expect(await run({ dryRun: false, since: 50 })).toMatchObject({ stale: 1 });
  expect([await target(ids.old), await target(ids.stranded), await target(ids.right)]).toEqual(["old-mac", "laptop", "laptop"]);
  expect(await run({ dryRun: false, since: 50 })).toMatchObject({ stale: 0 });
  for (const status of DELIVERABLE_LATER.slice(1)) await run({ dryRun: false, status });
  expect([await target(ids.held), await target(ids.released), await target(ids.givenUp), await target(ids.delivered)]).toEqual(["laptop", "none", "laptop", "old-mac"]);
});
