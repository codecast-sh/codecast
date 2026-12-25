import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

test("browser sync routes to the manager and returns its outcome", async () => {
  const t = convexTest(schema, allModules);
  const user = await t.run(async ctx => {
    const user = await ctx.db.insert("users", { name: "Browser test" });
    for (const [device_id, is_remote, last_seen] of [["host", true, Date.now()], ["manager", false, Date.now() - 1000], ["recent", false, Date.now()]] as const) {
      await ctx.db.insert("devices", { user_id: user, device_id, label: device_id, platform: is_remote ? "linux" : "darwin", is_remote, last_seen,
        ...(is_remote ? { cloud_host: { managed_by: "manager", instance_id: "test-host", provider: "aws" as const, state: "running" as const, images: [], logins_held: [], at: Date.now() } } : {}) });
    }
    return user;
  });
  const client = t.withIdentity({ subject: user });
  const result = await client.mutation(api.cloud.requestBrowserSync, { device_id: "host", cdp_port: 37121, origin: "https://example.org" });
  expect(result.device_id).toBe("manager");
  await t.run(async ctx => {
    expect((await ctx.db.get(result.command_id))?.target_device_id).toBe("manager");
    await ctx.db.patch(result.command_id, { executed_at: Date.now(), result: JSON.stringify({ ok: true, injected: 1 }) });
  });
  const outcome = await client.query(api.cloud.commandOutcome, { command_id: result.command_id });
  expect(outcome?.result).toBe(JSON.stringify({ ok: true, injected: 1 }));
});
