import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { noticeDownAdminDaemons } from "./teamHosts";
import { TEAM_HOST_ADMIN_DOWN_MS } from "@codecast/shared/contracts/teamHosts";

// union-team-armen (ct-112580): the admin daemon's unit failed every start for
// 8 days, joins and removals queued behind it, and nobody was told.

async function box(lastSeen: number) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const admin = await ctx.db.insert("users", { name: "Ashot" });
    const member = await ctx.db.insert("users", { name: "Samvit" });
    const team = await ctx.db.insert("teams", { name: "Union" } as any);
    await ctx.db.insert("devices", { user_id: admin, device_id: "box-ubuntu", label: "union-team-armen", platform: "linux", last_seen: lastSeen });
    const host = await ctx.db.insert("team_hosts", {
      team_id: team, name: "union-team-armen", host_key: "k".repeat(32), admin_user_id: admin, admin_device_id: "box-ubuntu",
      admin_linux_user: "ubuntu", platform: "linux", created_at: 1,
    });
    await ctx.db.insert("team_host_members", { host_id: host, user_id: member, linux_user: "samvit", status: "joining", requested_at: 1 });
    return { admin, host };
  });
  const notifications = () => t.run((ctx) => ctx.db.query("notifications").collect());
  const setLastSeen = (at: number) => t.run(async (ctx) => {
    const d = (await ctx.db.query("devices").collect())[0];
    await ctx.db.patch(d._id, { last_seen: at });
  });
  return { t, ...ids, notifications, setLastSeen };
}

test("an admin daemon silent past an hour tells the machine's admin once, naming what waits", async () => {
  const now = Date.now();
  const b = await box(now - 3 * 24 * 3_600_000);
  expect(await b.t.run((ctx) => noticeDownAdminDaemons(ctx, now))).toBe(1);
  expect(await b.t.run((ctx) => noticeDownAdminDaemons(ctx, now + 5 * 60_000))).toBe(0);
  const rows = await b.notifications();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ type: "daemon_down", recipient_user_id: b.admin, entity_type: "device" });
  expect(rows[0].message).toBe("The admin daemon on union-team-armen has been down for 3 days. 1 join or removal waits for it. Check codecast-daemon.service on the box (ubuntu's daemon).");
});

test("a daemon down for less than an hour says nothing", async () => {
  const now = Date.now();
  const b = await box(now - TEAM_HOST_ADMIN_DOWN_MS + 60_000);
  expect(await b.t.run((ctx) => noticeDownAdminDaemons(ctx, now))).toBe(0);
  expect(await b.notifications()).toHaveLength(0);
});

test("a daemon that comes back clears the outage, so the next one tells again", async () => {
  const now = Date.now();
  const b = await box(now - 2 * TEAM_HOST_ADMIN_DOWN_MS);
  await b.t.run((ctx) => noticeDownAdminDaemons(ctx, now));
  await b.setLastSeen(now + 60_000);
  await b.t.run((ctx) => noticeDownAdminDaemons(ctx, now + 120_000));
  expect((await b.t.run((ctx) => ctx.db.get(b.host)))?.admin_down_notified_at).toBeUndefined();
  const later = now + 4 * TEAM_HOST_ADMIN_DOWN_MS;
  expect(await b.t.run((ctx) => noticeDownAdminDaemons(ctx, later))).toBe(1);
  expect(await b.notifications()).toHaveLength(2);
});
