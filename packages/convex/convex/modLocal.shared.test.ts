// A team's shared mod with a local half: the half runs on the author's machines
// and serves every member of the team. A member's call lands in the author's
// queue and its answer reaches the member alone; a member reads what the half
// published; someone outside the team does neither.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "d".repeat(64);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./modLocal.ts": () => import("./modLocal"),
  "./modCalls.ts": () => import("./modCalls"),
};

const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function seed(shared: boolean) {
  const t = convexTest(schema, modules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Union", created_at: now, invite_code: "x" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben" } as any);
    const cat = await ctx.db.insert("users", { name: "Cat" } as any);
    for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const mod = await ctx.db.insert("mods", {
      user_id: ana, team_id: team, shared, name: "union", manifest: {}, code: "", local_code: "x", local_hash: "h",
      rev: 1, version: 0, enabled: true, created_at: now, updated_at: now,
    } as any);
    return { team, ana, ben, cat, mod };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  return { t, ...ids, as };
}

test("a member's call runs on the author's machine and only the member reads the answer", async () => {
  const { t, mod, ben, ana, as } = await seed(true);
  const id = await as(ben).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs", args: { refs: [] } });
  const row = await t.run(async (ctx: any) => ctx.db.get(id));
  expect(String(row.user_id)).toBe(String(ana));
  expect(String(row.caller_id)).toBe(String(ben));

  // The author's daemon is woken by the waiting call, and the wake clears once it is claimed.
  expect(await t.query(api.modLocal.cliPendingCall, { api_token: TOKEN })).toBe(String(id));
  const { calls } = await t.mutation(api.modLocal.cliClaimCalls, { api_token: TOKEN, names: ["union"], device_name: "host" });
  expect(await t.query(api.modLocal.cliPendingCall, { api_token: TOKEN })).toBeNull();
  expect(calls.map((c: any) => c.method)).toEqual(["refs"]);
  // The half runs on the author's machine, so it is told which teammate asked.
  expect(calls[0].caller).toEqual({ id: String(ben), name: "Ben", is_author: false });
  await t.mutation(api.modLocal.cliFinishCall, { api_token: TOKEN, id, result: { ok: 1 } });

  expect(await as(ben).query(api.modCalls.webGetCall, { id })).toMatchObject({ status: "done", result: { ok: 1 } });
  expect(await as(ana).query(api.modCalls.webGetCall, { id })).toBeNull();
});

test("a member reads what the shared half published; an outsider and an unshared mod give nothing", async () => {
  const { t, team, ben, cat, as } = await seed(true);
  await t.mutation(api.modLocal.cliPublish, { api_token: TOKEN, name: "union", key: "contact:1", value: { title: "Javier" } });
  const seen = await as(ben).query(api.modLocal.webState, { team_id: team });
  expect(seen.map((r: any) => r.key)).toEqual(["contact:1"]);
  expect(await as(cat).query(api.modLocal.webState, { team_id: team })).toEqual([]);

  const solo = await seed(false);
  await solo.t.mutation(api.modLocal.cliPublish, { api_token: TOKEN, name: "union", key: "contact:1", value: {} });
  expect(await solo.as(solo.ben).query(api.modLocal.webState, { team_id: solo.team })).toEqual([]);
  await expect(solo.as(solo.ben).mutation(api.modCalls.webCall, { mod_id: solo.mod, method: "refs" })).rejects.toThrow(/your own mods/);
});

test("someone outside the team cannot call into a shared mod", async () => {
  const { mod, cat, as } = await seed(true);
  await expect(as(cat).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" })).rejects.toThrow(/your own mods/);
});

test("the author's own call reaches the half as the author", async () => {
  const { t, mod, ana, as } = await seed(true);
  await as(ana).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" });
  const { calls } = await t.mutation(api.modLocal.cliClaimCalls, { api_token: TOKEN, names: ["union"], device_name: "host" });
  expect(calls[0].caller).toEqual({ id: String(ana), name: "Ana", is_author: true });
});

test("an enqueue prunes only calls past their TTL, never the recent ones still in play", async () => {
  const { t, mod, ana, as } = await seed(false);
  const now = Date.now();
  const [stale, recent] = await t.run(async (ctx: any) => {
    const row = (created_at: number, status: string) => ({ mod_id: mod, user_id: ana, caller_id: ana, method: "m", args: null, status, created_at, updated_at: created_at });
    return [await ctx.db.insert("mod_calls", row(now - 11 * 60_000, "done")), await ctx.db.insert("mod_calls", row(now - 60_000, "running"))];
  });
  const fresh = await as(ana).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" });
  const left = await t.run(async (ctx: any) => [await ctx.db.get(stale), await ctx.db.get(recent), await ctx.db.get(fresh)]);
  expect(left[0]).toBeNull();
  expect(left[1]?.status).toBe("running");
  expect(left[2]?.status).toBe("pending");
});

test("the half is told a teammate's address only when the author may read it", async () => {
  const { t, mod, ana, ben, as } = await seed(true);
  const claim = async () => (await t.mutation(api.modLocal.cliClaimCalls, { api_token: TOKEN, names: ["union"], device_name: "host" })).calls[0].caller;
  await t.run((ctx: any) => ctx.db.patch(ben, { email: "ben@example.dev", hide_email: true }));
  await as(ben).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" });
  expect(await claim()).not.toHaveProperty("email");
  await t.run((ctx: any) => ctx.db.patch(ben, { hide_email: false }));
  await as(ben).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" });
  expect((await claim()).email).toBe("ben@example.dev");
  await t.run((ctx: any) => ctx.db.patch(ana, { email: "ana@example.dev", hide_email: true }));
  await as(ana).mutation(api.modCalls.webCall, { mod_id: mod, method: "refs" });
  expect((await claim()).email).toBe("ana@example.dev"); // the author's own address is theirs to read
});

// Every claimed call leaves its "pending" index entry behind for days, so the queue is read from ten minutes back only.
test("a call long given up on neither wakes the daemon nor hides a new one", async () => {
  const { t, mod, ana, as } = await seed(false);
  const wake = () => t.query(api.modLocal.cliPendingCall, { api_token: TOKEN });
  const claim = () => t.mutation(api.modLocal.cliClaimCalls, { api_token: TOKEN, names: ["union"], device_name: "host" });
  const call = (method: string) => as(ana).mutation(api.modCalls.webCall, { mod_id: mod, method });
  const start = Date.now();
  try {
    const old = await call("old");
    expect(await wake()).toBe(String(old));
    setSystemTime(new Date(start + 3 * 60_000));
    expect(await wake()).toBe(String(old)); // past its expiry, still told so
    setSystemTime(new Date(start + 11 * 60_000));
    expect(await wake()).toBeNull();
    const fresh = await call("fresh");
    expect(await wake()).toBe(String(fresh));
    expect((await claim()).calls.map((c: any) => c.method)).toEqual(["fresh"]);
  } finally {
    setSystemTime();
  }
});
