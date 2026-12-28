// A daemon ahead of the server reports fields it does not know yet. One of them
// inside codex_accounts (`can_switch`) made Convex refuse every beat of a live
// machine, once every 30 s for an hour (prod, 2026-12-22). The beat lands
// without the field, and a field of the wrong type is still refused.
import { expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "laptop-token";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    return user;
  });
  const beat = (fields: Record<string, unknown>) =>
    t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: TOKEN, version: "9.9.9", platform: "darwin", pid: 1, device_id: "laptop-1234", ...fields }),
    });
  const device = () => t.run((ctx) => ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", "laptop-1234")).first());
  return { beat, device };
}

const usage = { fetched_at: 1, session: { percent: 0, resets_at: 2 } };

test("a beat naming a field this server does not know lands without it, and the log says which", async () => {
  const { beat, device } = await setup();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await beat({
      codex_accounts: { active_email: "a@example.com", can_switch: true, profiles: [{ name: "work", plan: "new", usage }] },
      git_plane: [{ root: "/src/app", origin_ok: true, stale: true }],
    });
    expect(response.status).toBe(200);
    const row = await device();
    expect(row?.codex_accounts).toEqual({ active_email: "a@example.com", profiles: [{ name: "work", usage }] });
    expect(row?.git_plane).toEqual([{ root: "/src/app", origin_ok: true }]);
    const said = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[heartbeat]"));
    expect(said).toEqual(["[heartbeat] laptop-1 (cast 9.9.9) sent fields this server does not know, left out: git_plane[].stale, codex_accounts.can_switch, codex_accounts.profiles[].plan"]);
  } finally {
    warn.mockRestore();
  }
});

test("a known field of the wrong type still refuses the beat", async () => {
  const { beat, device } = await setup();
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await beat({ codex_accounts: { profiles: [{ name: 5 }] } });
    expect(response.status).toBe(500);
    expect(await device()).toBeNull();
  } finally {
    error.mockRestore();
  }
});

test("a beat that says its daemon keeps a trigger's pin is recorded over the route, and only a plain true counts", async () => {
  const { beat, device } = await setup();
  await beat({ run_pins: "yes" });
  expect((await device())?.run_pins).toBeUndefined();
  await beat({ run_pins: true });
  expect((await device())?.run_pins).toBe(true);
});
