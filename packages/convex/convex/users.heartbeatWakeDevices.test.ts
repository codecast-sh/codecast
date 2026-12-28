// A local daemon's beat lists the sleeping cloud hosts it should wake. The list
// reads every device row the user has, so it comes from a query beside the
// heartbeat mutation: inside the mutation, each other machine's device write
// failed the beat with an OCC conflict on the devices table.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "laptop-token";

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const asleep = now - 60 * 60 * 1000;
    await ctx.db.insert("devices", { user_id: user, device_id: "box", label: "Cloud Linux", platform: "linux", last_seen: asleep, status: "offline", is_remote: true, wake_requested_at: asleep + 1000 } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "awake-box", label: "Awake", platform: "linux", last_seen: now, status: "online", is_remote: true, wake_requested_at: now - 5000 } as any);
  });
  return t;
}

const beat = (t: any, body: Record<string, unknown>) =>
  t.fetch("/cli/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, ...body }),
  }).then((r: Response) => r.json());

test("a local daemon's beat lists the sleeping cloud host to wake, and a cloud host's beat lists none", async () => {
  const t = await setup();
  expect((await beat(t, { device_id: "laptop" })).wake_devices).toEqual([{ device_id: "box", label: "Cloud Linux" }]);
  expect((await beat(t, { device_id: "other-box", is_remote_device: true })).wake_devices).toEqual([]);
});

test("the heartbeat mutation leaves the wake list to the query, so it never reads the user's other devices", async () => {
  const t = await setup();
  const result = await t.mutation(api.users.daemonHeartbeat, { api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop" });
  expect("wake_devices" in result).toBe(false);
  expect(await t.query(api.users.getWakeDevices, { api_token: TOKEN })).toEqual([{ device_id: "box", label: "Cloud Linux" }]);
  expect(await t.query(api.users.getWakeDevices, { api_token: "wrong" })).toEqual([]);
});

test("a cloud host that is switched off is left out of the beat's list", async () => {
  const t = await setup();
  await t.run(async (ctx) => {
    const box = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "box")!;
    const { _id, _creationTime, ...row } = box;
    await ctx.db.insert("devices", { ...row, device_id: "off-box", reserved_for: "off" });
    await ctx.db.insert("devices", { ...row, device_id: "kept-box", reserved_for: "records, until lifted" });
  });
  expect((await beat(t, { device_id: "laptop" })).wake_devices.map((d: any) => d.device_id).sort()).toEqual(["box", "kept-box"]);
});
