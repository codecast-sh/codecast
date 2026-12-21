// The beat carries the person's telemetry opt-out so the daemon can stop uploading logs (condition 3 of the opt-out).
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "optout-token";

async function setup(optOut?: boolean) {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U", ...(optOut === undefined ? {} : { telemetry_opt_out: optOut }) });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
  });
  return t;
}

const beat = (t: any) =>
  t.fetch("/cli/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop" }),
  }).then((r: Response) => r.json());

test("the beat says false for a person who never opted out", async () => {
  expect((await beat(await setup())).telemetry_opt_out).toBe(false);
});

test("the beat says true for a person who opted out, and false again after turning it off", async () => {
  const t = await setup(true);
  expect((await beat(t)).telemetry_opt_out).toBe(true);
  await t.run(async (ctx) => {
    const user = (await ctx.db.query("users").first())!;
    await ctx.db.patch(user._id, { telemetry_opt_out: undefined });
  });
  expect((await beat(t)).telemetry_opt_out).toBe(false);
});
